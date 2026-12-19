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

test("backup: gzip format round-trips, old format still decrypts, dedupe refs resolve", async () => {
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
  assert.ok(compressed.length < plain.length, "gzip shrinks the snapshot");
  assert.deepEqual(decryptSnapshot(compressed, key), plain);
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
