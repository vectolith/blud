import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  GithubBackup,
  decryptSnapshot,
  encryptSnapshot,
  packBundle,
  parseBackupConfig,
  unpackBundle
} from "@blud/runtime/backup.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const ENV = {
  BLUD_BACKUP_GITHUB_REPO: "owner/example-backups",
  BLUD_BACKUP_GITHUB_TOKEN: "github_pat_test",
  BLUD_BACKUP_KEY: KEY
};

function makeDb(path: string, value: string): void {
  const db = new DatabaseSync(path);
  db.exec("create table t (v text)");
  db.prepare("insert into t values (?)").run(value);
  db.close();
}

function readDb(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  const row = db.prepare("select v from t").get() as { v: string };
  db.close();
  return row.v;
}

/** In-memory stand-in for the GitHub Contents API. */
function fakeGithub() {
  const state: { blob?: Buffer; sha?: string; puts: any[]; gets: number } = { puts: [], gets: 0 };
  let version = 0;
  const fetchFn = (async (url: string, init: any = {}) => {
    assert.match(String(url), /api\.github\.com\/repos\/owner\/example-backups\/contents\/blud-snapshot\.enc/);
    assert.equal(init.headers.authorization, "Bearer github_pat_test");
    if ((init.method ?? "GET") === "PUT") {
      const body = JSON.parse(init.body);
      state.puts.push(body);
      if (state.sha && body.sha !== state.sha) {
        return new Response("conflict", { status: 409 });
      }
      state.blob = Buffer.from(body.content, "base64");
      state.sha = "sha-" + ++version;
      return Response.json({ content: { sha: state.sha } }, { status: state.puts.length === 1 ? 201 : 200 });
    }
    state.gets += 1;
    if (!state.blob) return new Response("not found", { status: 404 });
    if (String(init.headers.accept).includes("raw")) {
      return new Response(new Uint8Array(state.blob), { status: 200 });
    }
    return Response.json({ sha: state.sha, size: state.blob.length });
  }) as typeof fetch;
  return { state, fetchFn };
}

test("backup config: disabled, partial, invalid, valid", () => {
  assert.equal(parseBackupConfig({}).enabled, false);
  const partial = parseBackupConfig({ BLUD_BACKUP_GITHUB_REPO: "a/b" });
  assert.equal(partial.enabled, false);
  assert.match(partial.disabledReason ?? "", /BLUD_BACKUP_GITHUB_TOKEN/);
  assert.equal(parseBackupConfig({ ...ENV, BLUD_BACKUP_KEY: "aGk=" }).enabled, false);
  assert.equal(parseBackupConfig({ ...ENV, BLUD_BACKUP_GITHUB_REPO: "noslash" }).enabled, false);
  const ok = parseBackupConfig(ENV);
  assert.equal(ok.enabled, true);
  assert.equal(ok.path, "blud-snapshot.enc");
  assert.equal(ok.intervalMs, 1_800_000, "30-min bandwidth-diet default");
  assert.equal(ok.minIntervalMs, 300_000);
});

test("encrypt/decrypt roundtrip; tamper and wrong key are rejected", () => {
  const key = Buffer.alloc(32, 1);
  const plain = Buffer.from("hello snapshot");
  const blob = encryptSnapshot(plain, key);
  assert.deepEqual(decryptSnapshot(blob, key), plain);
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptSnapshot(tampered, key));
  assert.throws(() => decryptSnapshot(blob, Buffer.alloc(32, 2)));
  assert.throws(() => decryptSnapshot(Buffer.from("nope"), key));
});

test("bundle pack/unpack verifies checksums and sqlite headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-test-"));
  try {
    const path = join(dir, "blud.db");
    makeDb(path, "x");
    const data = await readFile(path);
    const { manifest, files } = unpackBundle(
      packBundle([{ name: "blud.db", data }], "2026-12-17T00:00:00.000Z")
    );
    assert.equal(manifest.files[0].name, "blud.db");
    assert.deepEqual(files.get("blud.db"), data);
    assert.throws(() =>
      unpackBundle(packBundle([{ name: "../evil.db", data }], "2026-12-17T00:00:00.000Z"))
    );
    assert.throws(() =>
      unpackBundle(packBundle([{ name: "blud.db", data: Buffer.from("not sqlite at all.....") }], "t"))
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshot uploads encrypted bundle; restore fills missing DBs on fresh boot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-test-"));
  const fresh = await mkdtemp(join(tmpdir(), "blud-backup-fresh-"));
  try {
    makeDb(join(dir, "blud.db"), "chat-state");
    makeDb(join(dir, "accounts.db"), "account-state");
    const github = fakeGithub();
    const logs: string[] = [];
    const backup = new GithubBackup({
      config: parseBackupConfig(ENV),
      files: [
        { name: "blud.db", path: join(dir, "blud.db") },
        { name: "accounts.db", path: join(dir, "accounts.db") },
        { name: "connections.db", path: join(dir, "connections.db") }
      ],
      log: (m) => logs.push(m),
      fetchFn: github.fetchFn
    });
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(github.state.puts.length, 1);
    assert.equal(github.state.puts[0].sha, undefined);
    // Uploaded bytes are encrypted, not a readable database.
    assert.ok(!github.state.blob!.includes(Buffer.from("chat-state")));
    assert.equal(backup.status().ok, true);
    assert.ok(backup.status().lastBackupAt);

    // Fresh container: empty data dir, same remote snapshot.
    const restored = new GithubBackup({
      config: parseBackupConfig(ENV),
      files: [
        { name: "blud.db", path: join(fresh, "blud.db") },
        { name: "accounts.db", path: join(fresh, "accounts.db") },
        { name: "connections.db", path: join(fresh, "connections.db") }
      ],
      log: (m) => logs.push(m),
      fetchFn: github.fetchFn
    });
    await restored.restoreIfEmpty();
    assert.equal(readDb(join(fresh, "blud.db")), "chat-state");
    assert.equal(readDb(join(fresh, "accounts.db")), "account-state");
    assert.ok(restored.status().lastRestoreAt);

    // Unchanged content: no redundant upload/commit.
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(github.state.puts.length, 1, "unchanged snapshot skipped");
    // Changed content uploads again, carrying the existing sha.
    const db = new DatabaseSync(join(dir, "blud.db"));
    db.prepare("insert into t values (?)").run("more-state");
    db.close();
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(github.state.puts[1].sha, "sha-1");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  }
});

test("restore failure blocks snapshots so the remote copy survives", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-test-"));
  try {
    const github = fakeGithub();
    // Seed a remote snapshot encrypted under a different key.
    github.state.blob = encryptSnapshot(
      packBundle([{ name: "blud.db", data: Buffer.alloc(100) }], "t"),
      Buffer.alloc(32, 9)
    );
    github.state.sha = "sha-x";
    const backup = new GithubBackup({
      config: parseBackupConfig(ENV),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    await backup.restoreIfEmpty();
    assert.equal(backup.status().blocked, true);
    assert.equal(backup.status().ok, false);
    makeDb(join(dir, "blud.db"), "fresh-empty-state");
    assert.equal(await backup.snapshotNow(true), false);
    assert.equal(github.state.puts.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("disabled backup is a no-op; existing local DBs skip restore; throttle holds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-test-"));
  try {
    makeDb(join(dir, "blud.db"), "here");
    const github = fakeGithub();
    const disabled = new GithubBackup({
      config: parseBackupConfig({}),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    await disabled.restoreIfEmpty();
    assert.equal(await disabled.snapshotNow(true), false);
    assert.equal(github.state.gets, 0);
    assert.equal(disabled.status().ok, true);

    let clock = 1_000_000;
    const backup = new GithubBackup({
      config: parseBackupConfig(ENV),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: () => undefined,
      fetchFn: github.fetchFn,
      now: () => clock
    });
    await backup.restoreIfEmpty(); // local DB present: no fetch
    assert.equal(github.state.gets, 0);
    assert.equal(await backup.snapshotNow(), true);
    assert.equal(await backup.snapshotNow(), false); // min-interval throttle
    clock += 301_000;
    // Past throttle but content unchanged: succeeds without uploading.
    assert.equal(await backup.snapshotNow(), true);
    assert.equal(github.state.puts.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no remote snapshot yet: restore is a clean fresh start, not blocked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-test-"));
  try {
    const github = fakeGithub();
    const backup = new GithubBackup({
      config: parseBackupConfig(ENV),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: () => undefined,
      fetchFn: github.fetchFn
    });
    await backup.restoreIfEmpty();
    assert.equal(backup.status().blocked, false);
    await writeFile(join(dir, "blud.db"), "");
    makeDb(join(dir, "blud2.db"), "y");
    assert.equal(backup.status().ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup health: stale/failing after a success is not ok; skip-unchanged refreshes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-test-"));
  try {
    makeDb(join(dir, "blud.db"), "state");
    const github = fakeGithub();
    let clock = 1_000_000;
    let failPuts = false;
    const fetchFn = (async (url: string, init: any = {}) => {
      if ((init.method ?? "GET") === "PUT" && failPuts) return new Response("boom", { status: 500 });
      return github.fetchFn(url as any, init);
    }) as typeof fetch;
    const backup = new GithubBackup({
      config: parseBackupConfig({ ...ENV, BLUD_BACKUP_INTERVAL_MS: "300000" }),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: () => undefined,
      fetchFn,
      now: () => clock
    });
    // Pending within the grace window, not ok once it lapses with
    // no success at all.
    assert.equal(backup.status().ok, true);
    assert.match(backup.status().detail, /first snapshot pending/);
    clock += 600_001;
    assert.equal(backup.status().ok, false);
    assert.match(backup.status().detail, /no successful snapshot within 600s of start/);

    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(backup.status().ok, true);
    const firstAt = backup.status().lastBackupAt;

    // One success does not stay green forever: past 2x the interval
    // with no newer snapshot, health flips stale.
    clock += 600_001;
    assert.equal(backup.status().ok, false);
    assert.match(backup.status().detail, /is stale/);

    // Skip-unchanged is a success: refreshes lastBackupAt and health
    // without another upload.
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(github.state.puts.length, 1);
    assert.notEqual(backup.status().lastBackupAt, firstAt);
    assert.equal(backup.status().ok, true);

    // A failure newer than the last success is not ok, even though a
    // recent snapshot exists; the detail names both.
    const db = new DatabaseSync(join(dir, "blud.db"));
    db.prepare("insert into t values (?)").run("changed");
    db.close();
    failPuts = true;
    clock += 1_000;
    assert.equal(await backup.snapshotNow(true), false);
    assert.equal(backup.status().ok, false);
    assert.match(backup.status().detail, /latest snapshot failed: GitHub contents PUT answered 500/);
    // Recovery clears the standing error.
    failPuts = false;
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(backup.status().ok, true);
    assert.equal(backup.status().lastError, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup health: unconfigured is ok, partially configured is not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-backup-test-"));
  try {
    const files = [{ name: "blud.db", path: join(dir, "blud.db") }];
    const unconfigured = new GithubBackup({
      config: parseBackupConfig({}),
      files,
      log: () => undefined
    });
    assert.equal(unconfigured.status().ok, true);
    assert.match(unconfigured.status().detail, /disabled \(not configured\)/);

    const partial = new GithubBackup({
      config: parseBackupConfig({ BLUD_BACKUP_GITHUB_REPO: "owner/example-backups" }),
      files,
      log: () => undefined
    });
    assert.equal(partial.status().ok, false);
    assert.match(partial.status().detail, /disabled \(partially configured/);

    const fileStore = new GithubBackup({
      config: { ...parseBackupConfig({}), disabledReason: "BLUD_STORE=file (backup covers SQLite only)" },
      files,
      log: () => undefined
    });
    assert.equal(fileStore.status().ok, true);
    assert.match(fileStore.status().detail, /BLUD_STORE=file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
