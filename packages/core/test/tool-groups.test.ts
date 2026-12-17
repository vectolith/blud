import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry, registerToolSearchTool } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";
import type { Completion, ModelProvider, ModelRequest } from "@blud/core/model.js";
import { Agent } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";

class CapturingModel implements ModelProvider {
  readonly name = "capturing";
  readonly offered: string[][] = [];
  readonly systems: string[] = [];
  private readonly script: Completion[];
  constructor(script: Completion[]) {
    this.script = [...script];
  }
  async complete(request: ModelRequest): Promise<Completion> {
    this.offered.push((request.tools ?? []).map((tool) => tool.name).sort());
    this.systems.push(request.messages.find((m) => m.role === "system")?.content ?? "");
    return this.script.shift() ?? { content: "done", toolCalls: [] };
  }
}

function registry(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    name: "exec",
    description: "Run a shell command.",
    parameters: { type: "object", properties: {}, required: [] },
    async run() {
      return { ok: true };
    }
  });
  tools.register({
    name: "weather",
    description: "Current weather and forecast for a place.",
    parameters: { type: "object", properties: {}, required: [] },
    group: "weather",
    keywords: ["weather", "forecast", "rain"],
    async run() {
      return { tempC: 20 };
    }
  });
  for (const [name, group] of [
    ["repo_map", "code"],
    ["test_run", "code"],
    ["git_status", "code"],
    ["repo_clone", "github"]
  ] as const) {
    tools.register({
      name,
      description: name,
      parameters: { type: "object", properties: {}, required: [] },
      group,
      keywords: ["zzz-no-match"],
      async run() {
        return { ok: true };
      }
    });
  }
  registerToolSearchTool(tools);
  return tools;
}

async function setup(script: Completion[]) {
  const dir = await mkdtemp(join(tmpdir(), "blud-toolgroups-"));
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const model = new CapturingModel(script);
  const agent = new Agent({
    config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") }),
    store,
    tools: registry(),
    provider: model,
    skills: new SkillRegistry([])
  });
  return {
    model,
    agent,
    async cleanup() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

test("registry search ranks name/group/keyword matches", () => {
  const tools = registry();
  assert.equal(tools.search("weather forecast")[0]?.name, "weather");
  assert.equal(tools.search("shell command")[0]?.name, "exec");
  assert.deepEqual(tools.search("zzzznothing"), []);
});

test("grouped tools stay hidden until keywords match; core always offered", async () => {
  const ctx = await setup([{ content: "hi", toolCalls: [] }]);
  try {
    const session = await ctx.agent.createSession("api");
    await ctx.agent.run(session.id, "hello there", () => undefined);
    assert.ok(ctx.model.offered[0]?.includes("exec"));
    assert.ok(ctx.model.offered[0]?.includes("tool_search"));
    assert.ok(!ctx.model.offered[0]?.includes("weather"));

    await ctx.agent.run(session.id, "what is the weather like?", () => undefined);
    assert.ok(ctx.model.offered[1]?.includes("weather"));
  } finally {
    await ctx.cleanup();
  }
});

test("tool_search activates grouped tools for the next step", async () => {
  const ctx = await setup([
    {
      content: "",
      toolCalls: [
        { id: "c1", name: "tool_search", arguments: JSON.stringify({ query: "forecast" }) }
      ]
    },
    { content: "", toolCalls: [{ id: "c2", name: "weather", arguments: "{}" }] },
    { content: "sunny", toolCalls: [] }
  ]);
  try {
    const session = await ctx.agent.createSession("api");
    const events = await ctx.agent.run(session.id, "check conditions outside", () => undefined);
    assert.ok(!ctx.model.offered[0]?.includes("weather"));
    assert.ok(ctx.model.offered[1]?.includes("weather"), "activated after tool_search");
    const weatherResult = events.find(
      (event) => event.type === "tool_result" && event.name === "weather"
    );
    assert.ok(weatherResult && weatherResult.type === "tool_result" && weatherResult.ok);
  } finally {
    await ctx.cleanup();
  }
});

test("coding/repository intent auto-loads code+git groups; prompt carries capability manifest", async () => {
  const ctx = await setup([{ content: "on it", toolCalls: [] }, { content: "hi", toolCalls: [] }]);
  try {
    const session = await ctx.agent.createSession("api");
    await ctx.agent.run(
      session.id,
      "pull https://github.com/vectolith/velnor and run a full check: npm install, lint, tsc, tests",
      () => undefined
    );
    const offered = ctx.model.offered[0] ?? [];
    for (const name of ["exec", "repo_map", "test_run", "git_status", "repo_clone", "tool_search"]) {
      assert.ok(offered.includes(name), name + " offered for coding ask");
    }
    const system = ctx.model.systems[0] ?? "";
    assert.match(system, /real shell/i);
    assert.match(system, /git clone/);
    assert.match(system, /Never claim you cannot/i);
    assert.match(system, /tool_search/);
    // A plain greeting does not drag the code group in.
    await ctx.agent.run(session.id, "hello there", () => undefined);
    assert.ok(!(ctx.model.offered[1] ?? []).includes("repo_map"));
  } finally {
    await ctx.cleanup();
  }
});
