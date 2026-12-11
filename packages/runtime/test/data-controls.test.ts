import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, registerMemoryTools } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer, JOBS, type JobRecord } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

test("operator data export and deletion are authenticated and complete", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-data-controls-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({ BLUD_API_KEY: "test-key", BLUD_DATA_DIR: root, BLUD_WORKSPACE_DIR: join(root, "workspace") }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const scheduler = new Scheduler();
  const job: JobRecord = {
    id: "job_1",
    name: "nightly",
    expression: "* * * * *",
    prompt: "ping",
    enabled: true,
    createdAt: new Date().toISOString()
  };
  scheduler.schedule(job.id, job.expression, async () => undefined);
  await store.put(JOBS, job);
  const session = await agent.createSession("api");
  await store.put("memories", {
    id: "mem_1",
    text: "Keep exports available",
    tags: ["release"],
    source: "test",
    sessionId: session.id,
    createdAt: new Date().toISOString()
  });
  await store.put("session_state", {
    id: session.id + ":key",
    sessionId: session.id,
    key: "key",
    value: "value",
    updatedAt: new Date().toISOString()
  });

  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler,
    consoleDir: join(root, "console"),
    log: () => undefined
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = "http://127.0.0.1:" + address.port;
  const headers = { authorization: "Bearer test-key" };

  try {
    const unauthorized = await fetch(base + "/v1/data/export");
    assert.equal(unauthorized.status, 401);

    const exported = await fetch(base + "/v1/data/export", { headers });
    assert.equal(exported.status, 200);
    const exportBody = (await exported.json()) as {
      schemaVersion: number;
      workspaceExcluded: boolean;
      tables: Record<string, unknown[]>;
    };
    assert.equal(exportBody.schemaVersion, 1);
    assert.equal(exportBody.workspaceExcluded, true);
    assert.equal(exportBody.tables.sessions.length, 1);
    assert.equal(exportBody.tables.memories.length, 1);
    assert.equal(exportBody.tables[JOBS].length, 1);

    const removedSession = await fetch(base + "/v1/sessions/" + session.id, { method: "DELETE", headers });
    assert.equal(removedSession.status, 200);
    assert.equal(await store.get("sessions", session.id), undefined);
    assert.equal((await store.list("session_state")).length, 0);

    const rejected = await fetch(base + "/v1/data", {
      method: "DELETE",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "no" })
    });
    assert.equal(rejected.status, 400);
    assert.equal((await store.list<JobRecord>(JOBS)).length, 1);

    const deleted = await fetch(base + "/v1/data", {
      method: "DELETE",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ confirmation: "DELETE ALL DATA" })
    });
    assert.equal(deleted.status, 200);
    assert.equal((await store.list<JobRecord>(JOBS)).length, 0);
    assert.equal((await store.list("memories")).length, 0);
    assert.deepEqual(scheduler.list(), []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
