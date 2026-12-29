import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  GithubBackup,
  isSafeWorkspacePath,
  packBundle,
  parseBackupConfig,
  unpackBundle
} from "@blud/runtime/backup.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const ENV = {
  BLUD_BACKUP_GITHUB_REPO: "owner/example-backups",
  BLUD_BACKUP_GITHUB_TOKEN: "test-token",
  BLUD_BACKUP_KEY: KEY
};

function makeDb(path: string, value: string): void {
  const db = new DatabaseSync(path);
  db.exec("create table t (v text)");
  db.prepare("insert into t values (?)").run(value);
  db.close();
}

/** In-memory stand-in for the GitHub Contents API. */
function fakeGithub() {
  const state: { blob?: Buffer; sha?: string; puts: any[] } = { puts: [] };
  let version = 0;
  const fetchFn = (async (_url: string, init: any = {}) => {
    if ((init.method ?? "GET") === "PUT") {
      const body = JSON.parse(init.body);
      state.puts.push(body);
      if (state.sha && body.sha !== state.sha) return new Response("conflict", { status: 409 });
      state.blob = Buffer.from(body.content, "base64");
      state.sha = "sha-" + ++version;
      return Response.json({ content: { sha: state.sha } }, { status: 200 });
    }
    if (!state.blob) return new Response("not found", { status: 404 });
    if (String(init.headers.accept).includes("raw")) {
      return new Response(new Uint8Array(state.blob), { status: 200 });
    }
    return Response.json({ sha: state.sha, size: state.blob.length });
  }) as typeof fetch;
  return { state, fetchFn };
}

test("bundle v2: workspace files roundtrip; v1 bundles still unpack; unsafe paths rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-v2-"));
  try {
    const dbPath = join(dir, "blud.db");
    makeDb(dbPath, "x");
    const dbData = await readFile(dbPath);

    const v2 = unpackBundle(
      packBundle([{ name: "blud.db", data: dbData }], "2026-12-17T00:00:00.000Z", [
        { path: "accounts/abc/uploads/photo.txt", data: Buffer.from("photo-bytes"), mtimeMs: 1234 },
        { path: "notes.md", data: Buffer.from("# hi") }
      ])
    );
    assert.equal(v2.manifest.version, 2);
    assert.deepEqual(v2.files.get("blud.db"), dbData);
    assert.equal(v2.workspaceFiles.get("notes.md")?.data.toString(), "# hi");
    assert.equal(v2.workspaceFiles.get("accounts/abc/uploads/photo.txt")?.mtimeMs, 1234);

    // A v1 bundle (no version, no workspaceFiles) unpacks with an empty file map.
    const manifestJson = Buffer.from(
      JSON.stringify({
        createdAt: "t",
        files: [
          {
            name: "blud.db",
            size: dbData.length,
            sha256: (await import("node:crypto")).createHash("sha256").update(dbData).digest("hex")
          }
        ]
      })
    );
    const length = Buffer.alloc(4);
    length.writeUInt32BE(manifestJson.length);
    const v1 = Buffer.concat([Buffer.from("BLUDDB1\n", "latin1"), length, manifestJson, dbData]);
    const unpackedV1 = unpackBundle(v1);
    assert.equal(unpackedV1.workspaceFiles.size, 0);
    assert.deepEqual(unpackedV1.files.get("blud.db"), dbData);

    for (const evil of ["../escape.txt", "/abs.txt", "a/../../b", "node_modules/x.js", ".git/config", "data/blud.db", ""]) {
      assert.equal(isSafeWorkspacePath(evil), false, evil);
      assert.throws(
        () =>
          unpackBundle(
            packBundle([{ name: "blud.db", data: dbData }], "t", [{ path: evil, data: Buffer.from("x") }])
          ),
        /unsafe workspace path/
      );
    }
    assert.equal(isSafeWorkspacePath("accounts/abc/src/index.ts"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshot v2: workspace files included with skips and cap; restore only where missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-backup-files-"));
  const fresh = await mkdtemp(join(tmpdir(), "blud-backup-files-fresh-"));
  try {
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(join(workspaceDir, "accounts", "abc", "uploads"), { recursive: true });
    await mkdir(join(workspaceDir, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(workspaceDir, ".git"), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    makeDb(join(dataDir, "blud.db"), "chat-state");
    await writeFile(join(workspaceDir, "accounts", "abc", "uploads", "note.txt"), "upload-bytes");
    await writeFile(join(workspaceDir, "project.md"), "# project");
    await writeFile(join(workspaceDir, "node_modules", "pkg", "index.js"), "module.exports = 1");
    await writeFile(join(workspaceDir, ".git", "config"), "[core]");
    await writeFile(join(workspaceDir, "huge.bin"), Buffer.alloc(4096, 1));
    // Regenerable output is excluded at collect time (bandwidth diet).
    await mkdir(join(workspaceDir, "dist"), { recursive: true });
    await writeFile(join(workspaceDir, "dist", "bundle.js"), "built");
    await writeFile(join(workspaceDir, "server.log"), "log lines");
    await writeFile(join(workspaceDir, ".DS_Store"), "junk");

    const github = fakeGithub();
    const config = parseBackupConfig({ ...ENV, BLUD_BACKUP_FILE_MAX_BYTES: "1024" });
    assert.equal(config.filesMaxBytes, 48 * 1024 * 1024);
    const backup = new GithubBackup({
      config,
      files: [{ name: "blud.db", path: join(dataDir, "blud.db") }],
      workspaceDir,
      env: {},
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    assert.equal(await backup.snapshotNow(true), true);
    const status = backup.status();
    assert.equal(status.workspaceFiles, 2, status.detail);
    assert.equal(status.workspaceBytes, "upload-bytes".length + "# project".length);
    assert.match(status.detail, /workspace files 2/);
    // Encrypted at rest: file contents are not readable in the blob.
    assert.ok(!github.state.blob?.includes(Buffer.from("upload-bytes")));

    // Fresh container: empty data + workspace. DB and files restore;
    // skipped dirs and the oversized file do not come back.
    const freshData = join(fresh, "data");
    const freshWorkspace = join(fresh, "workspace");
    await mkdir(freshData, { recursive: true });
    await mkdir(join(freshWorkspace, "accounts", "abc", "uploads"), { recursive: true });
    // A pre-existing local file must NOT be overwritten.
    await writeFile(join(freshWorkspace, "project.md"), "# local edit");
    const restored = new GithubBackup({
      config,
      files: [{ name: "blud.db", path: join(freshData, "blud.db") }],
      workspaceDir: freshWorkspace,
      env: {},
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    await restored.restoreIfEmpty();
    assert.equal(
      await readFile(join(freshWorkspace, "accounts", "abc", "uploads", "note.txt"), "utf8"),
      "upload-bytes"
    );
    assert.equal(await readFile(join(freshWorkspace, "project.md"), "utf8"), "# local edit");
    await assert.rejects(readFile(join(freshWorkspace, "node_modules", "pkg", "index.js")));
    await assert.rejects(readFile(join(freshWorkspace, "huge.bin")));
    const db = new DatabaseSync(join(freshData, "blud.db"), { readOnly: true });
    assert.equal((db.prepare("select v from t").get() as { v: string }).v, "chat-state");
    db.close();
    assert.equal(restored.status().workspaceFiles, 2);

    // Second boot with DBs present: a newly-missing file still restores,
    // and a fetch failure in this mode does not block snapshots.
    await rm(join(freshWorkspace, "accounts", "abc", "uploads", "note.txt"));
    const again = new GithubBackup({
      config,
      files: [{ name: "blud.db", path: join(freshData, "blud.db") }],
      workspaceDir: freshWorkspace,
      env: {},
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    await again.restoreIfEmpty();
    assert.equal(
      await readFile(join(freshWorkspace, "accounts", "abc", "uploads", "note.txt"), "utf8"),
      "upload-bytes"
    );
    assert.equal(again.status().blocked, false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  }
});

test("snapshot v2: total cap keeps newest files first", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-backup-cap-"));
  try {
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    makeDb(join(dataDir, "blud.db"), "x");
    await writeFile(join(workspaceDir, "old.txt"), Buffer.alloc(100, 97));
    await writeFile(join(workspaceDir, "new.txt"), Buffer.alloc(100, 98));
    const old = new Date(Date.now() - 60_000);
    await utimes(join(workspaceDir, "old.txt"), old, old);

    const github = fakeGithub();
    const backup = new GithubBackup({
      config: parseBackupConfig({ ...ENV, BLUD_BACKUP_FILES_MAX_BYTES: "150" }),
      files: [{ name: "blud.db", path: join(dataDir, "blud.db") }],
      workspaceDir,
      env: {},
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(backup.status().workspaceFiles, 1);
    assert.equal(backup.status().workspaceBytes, 100);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restore seeds skip-unchanged: redeploy with identical state uploads nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-backup-seed-"));
  const fresh = await mkdtemp(join(tmpdir(), "blud-backup-seed-fresh-"));
  try {
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    makeDb(join(dataDir, "blud.db"), "seeded");
    await writeFile(join(workspaceDir, "note.txt"), "same-bytes");
    const github = fakeGithub();
    const config = parseBackupConfig(ENV);
    const first = new GithubBackup({
      config,
      files: [{ name: "blud.db", path: join(dataDir, "blud.db") }],
      workspaceDir,
      env: {},
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    assert.equal(await first.snapshotNow(true), true);
    assert.equal(github.state.puts.length, 1);

    const freshData = join(fresh, "data");
    const freshWorkspace = join(fresh, "workspace");
    await mkdir(freshData, { recursive: true });
    await mkdir(freshWorkspace, { recursive: true });
    const restored = new GithubBackup({
      config,
      files: [{ name: "blud.db", path: join(freshData, "blud.db") }],
      workspaceDir: freshWorkspace,
      env: {},
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    await restored.restoreIfEmpty();
    // Nothing changed since restore: the boot snapshot must skip.
    assert.equal(await restored.snapshotNow(true), true);
    assert.equal(github.state.puts.length, 1, "identical state not re-uploaded");
    // A real change uploads again.
    await writeFile(join(freshWorkspace, "note.txt"), "changed-bytes");
    assert.equal(await restored.snapshotNow(true), true);
    assert.equal(github.state.puts.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  }
});
