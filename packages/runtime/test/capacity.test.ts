import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, type ToolContext } from "@blud/core";
import { Scheduler } from "@blud/core/scheduler.js";
import { SkillRegistry } from "@blud/skills";
import { buildAdapters } from "@blud/transports/adapters.js";
import {
  decryptSnapshot,
  encryptSnapshot,
  encryptSnapshotCompressed,
  packBundle,
  unpackBundle
} from "../src/backup.js";
import { ChannelRegistry } from "../src/channel-registry.js";
import { TurnGate } from "../src/rate-limit.js";
import { createRuntimeServer } from "../src/server.js";

test("TurnGate.acquireAsync queues FIFO and honors abort/timeout", async () => {
  const gate = new TurnGate(2, 1);
  const held = gate.acquire("acct");
  assert.ok(held);
  assert.equal(gate.acquire("acct"), null, "sync acquire still refuses when full");
  const queued = gate.acquireAsync("acct");
  assert.equal(gate.queuedTurns, 1);
  held();
  const release = await queued;
  assert.ok(release, "queued waiter granted on release");
  release();

  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(await gate.acquireAsync("acct", { signal: preAborted.signal }), null);
  const heldAgain = gate.acquire("acct");
  assert.ok(heldAgain);
  const controller = new AbortController();
  const aborted = gate.acquireAsync("acct", { signal: controller.signal });
  controller.abort();
  assert.equal(await aborted, null);
  assert.equal(await gate.acquireAsync("acct", { timeoutMs: 10 }), null);
  // A waiter blocked only by its own key does not block other keys.
  const other = await gate.acquireAsync("other", { timeoutMs: 1000 });
  assert.ok(other, "different account unaffected by acct's full gate");
  other();
  heldAgain();
  assert.equal(gate.queuedTurns, 0);
});

test("backup: brotli v3 round-trips, gzip v2 and raw v1 still decrypt, dedupe refs resolve", async () => {
  const key = Buffer.alloc(32, 7);
  const shared = Buffer.from("shared-content ".repeat(1000));
  const plain = packBundle(
    [{ name: "blud.db", data: Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(84)]) }],
    "2026-12-19T00:00:00.000Z",
    [
      { path: "a.txt", data: shared },
      { path: "copy/a.txt", data: Buffer.from(shared) },
      { path: "b.txt", data: Buffer.from("other") }
    ]
  );
  const { manifest, workspaceFiles } = unpackBundle(plain);
  assert.equal(manifest.version, 3, "dedupe bundle is v3");
  assert.deepEqual(workspaceFiles.get("copy/a.txt")?.data, shared);
  assert.ok(plain.length < shared.length * 2, "duplicate payload stored once");

  const compressed = await encryptSnapshotCompressed(plain, key);
  assert.ok(compressed.length < plain.length, "brotli shrinks the snapshot");
  assert.equal(compressed[8], 3, "format version 3");
  assert.deepEqual(decryptSnapshot(compressed, key), plain);
  // Version-2 (gzip) snapshots from the previous release still restore.
  const { createCipheriv, randomBytes } = await import("node:crypto");
  const { gzipSync } = await import("node:zlib");
  const iv = randomBytes(12);
  const header = Buffer.concat([Buffer.from("BLUDBK1\0", "latin1"), Buffer.from([2]), iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(gzipSync(plain)), cipher.final()]);
  const v2 = Buffer.concat([header, cipher.getAuthTag(), body]);
  assert.deepEqual(decryptSnapshot(v2, key), plain);
  // Version-1 snapshots from older releases still restore.
  assert.deepEqual(decryptSnapshot(encryptSnapshot(plain, key), key), plain);
  assert.throws(() => decryptSnapshot(compressed, Buffer.alloc(32, 9)));
});

test("devserver agent tool: status/logs/start/stop through WorkspaceApi", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-capacity-devserver-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "test-operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace")
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: buildAdapters({}),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined
  });
  try {
    assert.ok(tools.get("devserver"), "devserver tool registered by the server");
    const ctx: ToolContext = {
      workspaceDir: join(root, "workspace"),
      store,
      config
    };
    const status = (await tools.call("devserver", { action: "status" }, ctx)) as {
      running: boolean;
      previewPath: string;
    };
    assert.equal(status.running, false);
    assert.equal(status.previewPath, "/v1/workspace/preview/");
    const logs = (await tools.call("devserver", { action: "logs" }, ctx)) as { logs: unknown[] };
    assert.deepEqual(logs.logs, []);
    await assert.rejects(() => tools.call("devserver", { action: "bogus" }, ctx), /action must be/);
    const started = (await tools.call(
      "devserver",
      { action: "start", command: "sleep 30" },
      ctx
    )) as { running: boolean; port: number };
    assert.equal(started.running, true);
    assert.ok(started.port > 0);
    const stopped = (await tools.call("devserver", { action: "stop" }, ctx)) as { running: boolean };
    assert.equal(stopped.running, false);
  } finally {
    server.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("background_task: exec + delegate lifecycle, cancel, isolation, boot sweep", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-capacity-bg-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = loadConfig({ BLUD_DATA_DIR: root, BLUD_WORKSPACE_DIR: root });
  const tools = new ToolRegistry();
  const delivered: string[] = [];
  const { registerBackgroundTaskTool } = await import("../src/background.js");
  // A task left running by a previous process is marked failed at boot.
  await store.put("background_tasks", {
    id: "task_stale",
    kind: "exec",
    title: "old",
    status: "running",
    createdAt: new Date().toISOString(),
    progress: { toolCalls: 0, lastActivity: "started" }
  });
  registerBackgroundTaskTool({
    tools,
    store,
    env: {},
    exec: config.exec,
    log: () => undefined,
    workspaceDirFor: () => root,
    assertCanDelegate: async () => undefined,
    runDelegate: async (_task, _context, _ctx, _cap, options) => {
      options.onEvent({ type: "tool_call", name: "web_search" });
      options.onEvent({ type: "message" });
      return { result: "child answer", sessionId: "sess_child" };
    },
    deliverResult: async (_job, text) => {
      delivered.push(text);
    }
  });
  const ctx: ToolContext = { workspaceDir: root, store, config };
  const waitFor = async (id: string, status: string): Promise<Record<string, unknown>> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = (await tools.call("background_task", { action: "status", id }, ctx)) as Record<string, unknown>;
      if (row.status === status) return row;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("task " + id + " never reached " + status);
  };
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stale = (await tools.call("background_task", { action: "status", id: "task_stale" }, ctx)) as {
      status: string;
      error: string;
    };
    assert.equal(stale.status, "failed");
    assert.match(stale.error, /interrupted by a server restart/);

    const execTask = (await tools.call(
      "background_task",
      { action: "start", command: "echo bg-hello" },
      ctx
    )) as { id: string; status: string };
    const execDone = await waitFor(execTask.id, "done");
    assert.match(String(execDone.result), /bg-hello/);

    const delegateTask = (await tools.call(
      "background_task",
      { action: "start", task: "research this" },
      ctx
    )) as { id: string };
    const delegateDone = await waitFor(delegateTask.id, "done");
    assert.equal(delegateDone.result, "child answer");
    assert.equal(delegateDone.sessionId, "sess_child");
    assert.ok(delivered.some((text) => text.includes("child answer")), "completion delivered");

    const slow = (await tools.call(
      "background_task",
      { action: "start", command: "sleep 30" },
      ctx
    )) as { id: string };
    const cancelled = (await tools.call(
      "background_task",
      { action: "cancel", id: slow.id },
      ctx
    )) as { status: string };
    assert.equal(cancelled.status, "cancelled");

    const list = (await tools.call("background_task", { action: "list" }, ctx)) as {
      tasks: unknown[];
    };
    assert.ok(list.tasks.length >= 3);
    // Another account cannot see or cancel these tasks.
    const otherCtx: ToolContext = { ...ctx, accountId: "acct-other" };
    await assert.rejects(
      () => tools.call("background_task", { action: "status", id: execTask.id }, otherCtx),
      /no such background task/
    );
    await assert.rejects(
      () => tools.call("background_task", { action: "start" }, ctx),
      /exactly one of task/
    );
    await assert.rejects(
      () => tools.call("background_task", { action: "start", task: "x", command: "true" }, ctx),
      /exactly one of task/
    );
    await assert.rejects(
      () => tools.call("background_task", { action: "bogus" }, ctx),
      /action must be/
    );
    await assert.rejects(
      () =>
        tools.call(
          "background_task",
          { action: "start", task: "x" },
          { ...ctx, channel: "delegate" }
        ),
      /not available inside a delegate/
    );
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("background_task: validation, running cap, delegate failure paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-capacity-bg2-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = loadConfig({ BLUD_DATA_DIR: root, BLUD_WORKSPACE_DIR: root });
  const tools = new ToolRegistry();
  const { registerBackgroundTaskTool } = await import("../src/background.js");
  let delegateMode: "error" | "throw" = "error";
  registerBackgroundTaskTool({
    tools,
    store,
    env: { BLUD_BACKGROUND_TASKS_PER_ACCOUNT: "1" },
    exec: config.exec,
    log: () => undefined,
    workspaceDirFor: () => root,
    assertCanDelegate: async () => undefined,
    runDelegate: async () => {
      if (delegateMode === "throw") throw new Error("child exploded");
      return { error: "child could not finish", sessionId: "sess_err" };
    }
  });
  const ctx: ToolContext = { workspaceDir: root, store, config };
  const waitStatus = async (id: string): Promise<Record<string, unknown>> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = (await tools.call("background_task", { action: "status", id }, ctx)) as Record<string, unknown>;
      if (row.status === "done" || row.status === "failed" || row.status === "cancelled") return row;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("task never finished");
  };
  try {
    await assert.rejects(
      () => tools.call("background_task", { action: "start", command: "x".repeat(32769) }, ctx),
      /command too long/
    );
    await assert.rejects(
      () => tools.call("background_task", { action: "start", task: "x".repeat(16001) }, ctx),
      /task too long/
    );
    await assert.rejects(
      () =>
        tools.call(
          "background_task",
          { action: "start", task: "ok", context: "x".repeat(32001) },
          ctx
        ),
      /context too long/
    );
    const failed = (await tools.call(
      "background_task",
      { action: "start", task: "will fail" },
      ctx
    )) as { id: string };
    const failedRow = await waitStatus(failed.id);
    assert.equal(failedRow.status, "failed");
    assert.equal(failedRow.error, "child could not finish");

    delegateMode = "throw";
    const thrown = (await tools.call(
      "background_task",
      { action: "start", task: "will throw" },
      ctx
    )) as { id: string };
    const thrownRow = await waitStatus(thrown.id);
    assert.equal(thrownRow.status, "failed");
    assert.match(String(thrownRow.error), /didn't finish/);

    const slow = (await tools.call(
      "background_task",
      { action: "start", command: "sleep 30" },
      ctx
    )) as { id: string };
    await assert.rejects(
      () => tools.call("background_task", { action: "start", command: "true" }, ctx),
      /already 1 background tasks running/
    );
    await tools.call("background_task", { action: "cancel", id: slow.id }, ctx);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("backup memory guard: databases-only snapshot past the RSS soft limit", async () => {
  const { GithubBackup, parseBackupConfig } = await import("../src/backup.js");
  const { DatabaseSync } = await import("node:sqlite");
  const { writeFile } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "blud-capacity-backup-"));
  try {
    const db = new DatabaseSync(join(root, "blud.db"));
    db.exec("create table t (v text)");
    db.prepare("insert into t values (?)").run("state");
    db.close();
    await writeFile(join(root, "note.txt"), "workspace file");
    const logs: string[] = [];
    let puts = 0;
    const backup = new GithubBackup({
      config: {
        ...parseBackupConfig({
          BLUD_BACKUP_GITHUB_REPO: "owner/backups",
          BLUD_BACKUP_GITHUB_TOKEN: "token",
          BLUD_BACKUP_KEY: Buffer.alloc(32, 3).toString("base64")
        }),
        memorySoftLimitMb: 1
      },
      files: [{ name: "blud.db", path: join(root, "blud.db") }],
      workspaceDir: root,
      log: (message) => logs.push(message),
      fetchFn: async (_url, init) => {
        if (init?.method === "PUT") {
          puts += 1;
          return new Response(JSON.stringify({ content: { sha: "sha-1" } }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }
    });
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(puts, 1);
    assert.ok(logs.some((line) => line.includes("databases only")), logs.join("\n"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bandwidth: static shell brotli-first + long icon cache; large JSON gzipped", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-bandwidth-"));
  const { mkdir, writeFile } = await import("node:fs/promises");
  const consoleDir = join(root, "console");
  await mkdir(consoleDir, { recursive: true });
  await writeFile(join(consoleDir, "index.html"), "<html>" + "shell ".repeat(2000) + "</html>");
  await writeFile(join(consoleDir, "icon-512.png"), Buffer.alloc(2048, 3));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "test-operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace")
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const sentCodes: string[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: buildAdapters({}),
    scheduler: new Scheduler(),
    consoleDir,
    log: () => undefined,
    sendVerificationCode: async (_email: string, code: string) => {
      sentCodes.push(code);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  try {
    const br = await fetch(base + "/", { headers: { "accept-encoding": "gzip, deflate, br" } });
    assert.equal(br.headers.get("content-encoding"), "br");
    assert.match(await br.text(), /shell/);
    const gz = await fetch(base + "/", { headers: { "accept-encoding": "gzip" } });
    assert.equal(gz.headers.get("content-encoding"), "gzip");
    const plain = await fetch(base + "/", { headers: { "accept-encoding": "identity" } });
    assert.equal(plain.headers.get("content-encoding"), null);
    const icon = await fetch(base + "/icon-512.png");
    assert.match(icon.headers.get("cache-control") ?? "", /max-age=2592000/);
    const etag = icon.headers.get("etag") ?? "";
    const cached = await fetch(base + "/icon-512.png", { headers: { "if-none-match": etag } });
    assert.equal(cached.status, 304);
    // Large JSON API response gzips when accepted, plain otherwise.
    await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "bw@example.com", password: "correct horse battery" })
    });
    const verify = await fetch(base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "bw@example.com", code: sentCodes.at(-1) ?? "" })
    });
    const { token } = (await verify.json()) as { token: string };
    for (let i = 0; i < 50; i++) {
      await store.put("memories", { id: "bw-" + i, text: "bandwidth memory ".repeat(20) } as never);
    }
    // Raw http: fetch transparently decompresses gzip and strips
    // the header, hiding the wire encoding this test verifies.
    const { get } = await import("node:http");
    const { gunzipSync } = await import("node:zlib");
    const raw = await new Promise<{ status: number; encoding?: string; body: Buffer }>((resolve, reject) => {
      get(
        base + "/v1/data/export",
        { headers: { authorization: "Bearer test-operator-key", "accept-encoding": "gzip" } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, encoding: res.headers["content-encoding"], body: Buffer.concat(chunks) })
          );
        }
      ).on("error", reject);
    });
    assert.equal(raw.status, 200);
    assert.equal(raw.encoding, "gzip");
    const parsed = JSON.parse(gunzipSync(raw.body).toString("utf8")) as Record<string, unknown>;
    assert.ok(Object.keys(parsed).length > 0);
    const catalogPlain = await fetch(base + "/v1/connections", {
      headers: { authorization: "Bearer " + token, "accept-encoding": "identity" }
    });
    assert.equal(catalogPlain.headers.get("content-encoding"), null);
    await catalogPlain.text();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
