import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

test("tool call: auth required, weather allowlisted, others 403", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-toolcall-"));
  const store = new FileStore(join(root, "store")); await store.init();
  const config = { ...loadConfig({ BLUD_API_KEY: "op-key", BLUD_DATA_DIR: root, BLUD_WORKSPACE_DIR: join(root, "workspace") }), dataDir: root, workspaceDir: join(root, "workspace") };
  const tools = new ToolRegistry();
  tools.register({ name: "weather", description: "w", parameters: { type: "object", properties: { place: { type: "string" } } },
    async run(args) { return { place: args.place, temp: 30 }; } });
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const server = createRuntimeServer({ config, store, agent, tools, skills,
    channels: new ChannelRegistry(store), adapters: new Map(), scheduler: new Scheduler(), consoleDir: root, log: () => undefined });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const post = (body: unknown, auth = true) => fetch(base + "/v1/tools/call", {
    method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: "Bearer op-key" } : {}) },
    body: JSON.stringify(body) });
  try {
    assert.equal((await post({ name: "weather", arguments: { place: "Lagos" } }, false)).status, 401);
    assert.equal((await post({ name: "exec", arguments: {} })).status, 403);
    const ok = await post({ name: "weather", arguments: { place: "Lagos" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { name: "weather", result: { place: "Lagos", temp: 30 } });
  } finally { server.close(); await rm(root, { recursive: true, force: true }); }
});
