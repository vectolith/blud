import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Agent, type AgentEvent } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";
import { ModelChain, ScriptedModel, type ModelRequest, type StreamingModelProvider } from "@blud/core/model.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry, type Tool, type ToolContext } from "@blud/core/tools.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import { SkillRegistry } from "@blud/skills";

test("capacity defaults: steps, context, exec, fetch, browser", () => {
  const config = loadConfig({});
  assert.equal(config.agent.maxSteps, 24);
  assert.equal(config.agent.maxContextMessages, 200);
  assert.equal(config.agent.turnTimeoutMs, 1_800_000);
  assert.equal(config.model.maxTokens, 4096);
  assert.equal(config.exec.timeoutMs, 120_000);
  assert.equal(config.exec.maxTimeoutMs, 600_000);
  assert.equal(config.exec.maxBytes, 1024 * 1024);
  assert.equal(config.exec.maxConcurrent, 4);
  assert.equal(config.fetch.timeoutMs, 60_000);
  assert.equal(config.fetch.maxBytes, 4 * 1024 * 1024);
  assert.equal(config.browser.idleMs, 900_000);
  assert.equal(config.browser.maxSessions, 8);
  const tuned = loadConfig({ BLUD_EXEC_MAX_CONCURRENT: "2" });
  assert.equal(tuned.exec.maxConcurrent, 2);
});

test("scheduler catches up once after a sleep gap, bounded by window", async () => {
  const scheduler = new Scheduler({ catchUpMs: 60 * 60 * 1000 });
  let fires = 0;
  scheduler.schedule("job", "30 9 * * *", async () => {
    fires += 1;
  });
  scheduler.tick(new Date("2026-03-04T09:29:00"));
  assert.equal(fires, 0);
  // Host slept through 09:30; wake tick at 09:45 fires once.
  scheduler.tick(new Date("2026-03-04T09:45:00"));
  assert.equal(fires, 1);
  scheduler.tick(new Date("2026-03-04T09:46:00"));
  assert.equal(fires, 1, "no burst replay");
  // A miss older than the window is skipped.
  const stale = new Scheduler({ catchUpMs: 60 * 60 * 1000 });
  let staleFires = 0;
  stale.schedule("job", "30 9 * * *", async () => {
    staleFires += 1;
  });
  stale.tick(new Date("2026-03-04T09:29:00"));
  stale.tick(new Date("2026-03-04T12:00:00"));
  assert.equal(staleFires, 0);
});

test("model chain routes oversized requests to a lane whose cap fits", async () => {
  const lane = (name: string): StreamingModelProvider & { calls: number } => {
    const provider = {
      name,
      calls: 0,
      async complete(_request: ModelRequest) {
        provider.calls += 1;
        return { content: name, toolCalls: [] };
      },
      async completeStreaming(_request: ModelRequest, onDelta: (text: string) => void) {
        provider.calls += 1;
        onDelta(name);
        return { content: name, toolCalls: [] };
      }
    };
    return provider;
  };
  const small = lane("small");
  const big = lane("big");
  const chain = new ModelChain([
    { label: "small", provider: small, tokensPerMinute: 7000 },
    { label: "big", provider: big, tokensPerMinute: 200_000 }
  ]);
  // ~30k chars ≈ 7.5k+ estimated tokens: over the small lane's cap.
  const completion = await chain.complete({
    messages: [{ role: "user", content: "x".repeat(30_000) }],
    tools: []
  });
  assert.equal(completion.content, "big");
  assert.equal(small.calls, 0, "no guaranteed-413 attempt on the small lane");
  // A small request still uses the least-used lane.
  const smallCompletion = await chain.complete({
    messages: [{ role: "user", content: "hi" }],
    tools: []
  });
  assert.equal(smallCompletion.content, "small");
});

test("independent read-only tool calls in one step run in parallel, in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-capacity-agent-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();
    let active = 0;
    let maxActive = 0;
    const tools = new ToolRegistry();
    const readTool = (name: string): Tool => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      async run() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 60));
        active -= 1;
        return { name };
      }
    });
    tools.register(readTool("fs_read"));
    tools.register(readTool("fs_list"));
    tools.register(readTool("web_search"));
    const provider = new ScriptedModel([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "fs_read", arguments: "{}" },
          { id: "c2", name: "fs_list", arguments: "{}" },
          { id: "c3", name: "web_search", arguments: "{}" }
        ]
      },
      { content: "done", toolCalls: [] }
    ]);
    const agent = new Agent({
      config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") }),
      store,
      tools,
      provider,
      skills: new SkillRegistry([])
    });
    const session = await agent.createSession("api");
    const events: AgentEvent[] = await agent.run(session.id, "go", () => undefined);
    assert.ok(maxActive >= 3, "reads overlapped, maxActive=" + maxActive);
    const results = events.filter((event) => event.type === "tool_result");
    assert.deepEqual(
      results.map((event) => (event.type === "tool_result" ? event.name : "")),
      ["fs_read", "fs_list", "web_search"],
      "results recorded in call order"
    );
    await store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exec tool: cwd, env and stdin; fs_read paging", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-capacity-exec-"));
  try {
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "note.txt"), "a".repeat(100) + "b".repeat(100));
    const tools = new ToolRegistry();
    registerComputerTools(tools);
    const ctx: ToolContext = {
      workspaceDir: dir,
      store: {} as ToolContext["store"],
      config: loadConfig({ BLUD_WORKSPACE_DIR: dir })
    };
    const out = (await tools.call(
      "exec",
      { command: "pwd; echo $GREETING; cat", cwd: "sub", env: { GREETING: "hi" }, input: "stdin-data" },
      ctx
    )) as { stdout: string; code: number };
    assert.equal(out.code, 0);
    assert.match(out.stdout, /sub/);
    assert.match(out.stdout, /hi/);
    assert.match(out.stdout, /stdin-data/);
    await assert.rejects(
      () => tools.call("exec", { command: "true", cwd: "missing" }, ctx),
      /cwd must be a directory/
    );
    await assert.rejects(
      () => tools.call("exec", { command: "true", cwd: "../escape" }, ctx),
      /cwd/
    );
    await assert.rejects(
      () => tools.call("exec", { command: "true", env: { "BAD-NAME": "x" } }, ctx),
      /valid name/
    );
    await assert.rejects(
      () => tools.call("exec", { command: "true", env: "nope" }, ctx),
      /env must be an object/
    );
    await assert.rejects(
      () => tools.call("exec", { command: "true", input: 42 }, ctx),
      /input must be a string/
    );
    const page = (await tools.call(
      "fs_read",
      { path: "sub/note.txt", offset_bytes: 150, max_bytes: 50 },
      ctx
    )) as { content: string; offsetBytes: number; truncated: boolean };
    assert.equal(page.content, "b".repeat(50));
    assert.equal(page.offsetBytes, 150);
    assert.equal(page.truncated, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("browser scope: delegate/cron sessions get their own browser session", async () => {
  const { registerBrowserTools } = await import("@blud/core/tools/browser.js");
  const scopes: string[] = [];
  const stub = {
    configure: () => undefined,
    snapshot: async (scope: string) => {
      scopes.push(scope);
      return { url: "https://example.com/", title: "T", text: "", elements: [] };
    }
  };
  const tools = new ToolRegistry();
  registerBrowserTools(tools, stub as never);
  const base: ToolContext = {
    workspaceDir: "/tmp",
    store: {} as ToolContext["store"],
    config: loadConfig({}),
    accountId: "acct-1"
  };
  await tools.call("browser_snapshot", {}, base);
  await tools.call("browser_snapshot", {}, { ...base, channel: "delegate", sessionId: "sess-9" });
  await tools.call("browser_snapshot", {}, { ...base, channel: "cron", sessionId: "sess-10" });
  assert.deepEqual(scopes, ["acct-1", "acct-1:delegate:sess-9", "acct-1:cron:sess-10"]);
});
