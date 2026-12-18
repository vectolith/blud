import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import type { Store } from "@blud/core/store.js";
import { WorkspaceApi, devServerMemoryProblem } from "@blud/runtime/workspace.js";
import { Accounts } from "@blud/runtime/accounts.js";
import { Connections } from "@blud/runtime/connections.js";
import { decryptSnapshot, encryptSnapshot, packBundle, unpackBundle } from "@blud/runtime/backup.js";

const MB = 1024 * 1024;

test("devServerMemoryProblem: default 420, 0 disables, garbage falls back", () => {
  assert.equal(devServerMemoryProblem({}, 100 * MB), null);
  // Refusal copy is plain and tenant-facing: no RAM numbers, limit
  // internals or env-var names, whatever the configured limit is.
  for (const problem of [
    devServerMemoryProblem({}, 500 * MB),
    devServerMemoryProblem({ BLUD_MEMORY_SOFT_LIMIT_MB: "banana" }, 500 * MB),
    devServerMemoryProblem({ BLUD_MEMORY_SOFT_LIMIT_MB: "1" }, 50 * MB)
  ]) {
    assert.match(problem ?? "", /server is low on memory/);
    assert.doesNotMatch(problem ?? "", /BLUD_|\bMB\b|soft limit|RSS/i);
  }
  assert.equal(devServerMemoryProblem({ BLUD_MEMORY_SOFT_LIMIT_MB: "0" }, 5000 * MB), null);
  assert.equal(devServerMemoryProblem({ BLUD_MEMORY_SOFT_LIMIT_MB: "6144" }, 500 * MB), null);
});

test("dev server start is refused with 503 when RSS is past the soft limit; status still answers", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-mem-ws-"));
  const wsRoot = join(root, "workspace");
  await mkdir(wsRoot, { recursive: true });
  const api = new WorkspaceApi({
    store: {} as Store,
    workspaceDirFor: () => wsRoot,
    env: { BLUD_MEMORY_SOFT_LIMIT_MB: "1" },
    log: () => undefined
  });
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    void api
      .handle(req, res, url, path, { kind: "operator" })
      .then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unhandled" }));
        }
      })
      .catch((error: unknown) => {
        if (!res.writableEnded) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String(error) }));
        }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    const start = await fetch(base + "/v1/workspace/devserver", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "start", command: "node -e \"setInterval(()=>{},1000)\"" })
    });
    assert.equal(start.status, 503);
    const body = (await start.json()) as { error?: string };
    // Plain tenant-facing copy: no RAM numbers or env-var jargon.
    assert.match(body.error ?? "", /server is low on memory/);
    assert.doesNotMatch(body.error ?? "", /BLUD_|\bMB\b|soft limit|RSS/i);

    const status = await fetch(base + "/v1/workspace/devserver");
    assert.equal(status.status, 200, "status is never memory-gated");
  } finally {
    api.shutdown();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("accounts and connections databases open in WAL mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-mem-db-"));
  try {
    const accountsPath = join(root, "accounts.db");
    const connectionsPath = join(root, "connections.db");
    new Accounts(accountsPath);
    new Connections(connectionsPath);
    for (const path of [accountsPath, connectionsPath]) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const row = db.prepare("pragma journal_mode").get() as { journal_mode: string };
        assert.equal(row.journal_mode, "wal", path);
      } finally {
        db.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("snapshot encrypt/decrypt round-trips multi-MB bundles in chunks; tamper fails", () => {
  const key = randomBytes(32);
  // >2 MiB so the 1 MiB chunk loops iterate more than once.
  const plain = randomBytes(2 * MB + 12345);
  const blob = encryptSnapshot(plain, key);
  assert.equal(blob.length, plain.length + 37, "header+tag overhead only");
  assert.deepEqual(decryptSnapshot(blob, key), plain);
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 0xff;
  assert.throws(() => decryptSnapshot(tampered, key));
});

test("unpackBundle returns views that verify against the manifest", () => {
  const dbBytes = Buffer.concat([
    Buffer.from("SQLite format 3\0", "latin1"),
    randomBytes(4096)
  ]);
  const bundle = packBundle(
    [{ name: "blud.db", data: dbBytes }],
    new Date().toISOString(),
    [{ path: "notes/a.txt", data: Buffer.from("hello") }]
  );
  const { files, workspaceFiles } = unpackBundle(bundle);
  assert.deepEqual(files.get("blud.db"), dbBytes);
  assert.equal(workspaceFiles.get("notes/a.txt")?.data.toString("utf8"), "hello");
});
