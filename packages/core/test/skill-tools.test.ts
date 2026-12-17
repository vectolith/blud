import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry } from "@blud/core/tools.js";
import { SkillRegistry, type SkillDefinition } from "@blud/skills";
import type { Completion, ModelProvider, ModelRequest } from "@blud/core/model.js";
import { Agent, ALWAYS_ALLOWED_TOOLS } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";

/** Provider that records the offered tool names per step and replays a script. */
class CapturingModel implements ModelProvider {
  readonly name = "capturing";
  readonly offered: string[][] = [];
  private readonly script: Completion[];

  constructor(script: Completion[]) {
    this.script = [...script];
  }

  async complete(request: ModelRequest): Promise<Completion> {
    this.offered.push((request.tools ?? []).map((tool) => tool.name).sort());
    return this.script.shift() ?? { content: "done", toolCalls: [] };
  }
}

function skill(name: string, tools: string[], loadWhen = "on-request"): SkillDefinition {
  return { name, description: name, instructions: "Use " + name, functions: [], loadWhen, tools };
}

function registryWithTools(ran: string[]): ToolRegistry {
  const tools = new ToolRegistry();
  for (const name of [
    "exec",
    "fs_read",
    "fs_write",
    "fs_list",
    "http_fetch",
    "schedule_create",
    "github_whoami",
    ...ALWAYS_ALLOWED_TOOLS
  ]) {
    tools.register({
      name,
      description: name,
      parameters: { type: "object", properties: {}, required: [] },
      async run() {
        ran.push(name);
        return { ok: true, tool: name };
      }
    });
  }
  return tools;
}

async function setup(script: Completion[], skills: SkillDefinition[]) {
  const dir = await mkdtemp(join(tmpdir(), "blud-skilltools-"));
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const ran: string[] = [];
  const model = new CapturingModel(script);
  const agent = new Agent({
    config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") }),
    store,
    tools: registryWithTools(ran),
    provider: model,
    skills: new SkillRegistry(skills)
  });
  return {
    dir,
    store,
    ran,
    model,
    agent,
    async cleanup() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

const computer = () => skill("computer", ["exec", "fs_read", "fs_write", "fs_list", "http_fetch"]);
const scheduling = () => skill("scheduling", ["schedule_create"]);

test("active skill restricts offered tools to declared + always-allowed core", async () => {
  const ctx = await setup([{ content: "hi", toolCalls: [] }], [computer(), scheduling()]);
  try {
    const session = await ctx.agent.createSession("slack", "C1", ["computer"], "channel:slack:U1");
    await ctx.agent.run(session.id, "hello", () => undefined, {
      excludeTools: ["schedule_create"]
    });
    assert.deepEqual(ctx.model.offered[0], [
      "call_skill_function",
      "exec",
      "fs_list",
      "fs_read",
      "fs_write",
      "http_fetch",
      "memory_save",
      "memory_search",
      "recall",
      "run_code",
      "stash",
      // tool_search is always-allowed so skill-scoped sessions can still
      // discover (but not invoke beyond scope) other capabilities.
      "tool_search"
    ]);
  } finally {
    await ctx.cleanup();
  }
});

test("no active skills means the full toolset (console chat unchanged)", async () => {
  const ctx = await setup([{ content: "hi", toolCalls: [] }], [computer(), scheduling()]);
  try {
    const session = await ctx.agent.createSession("api");
    await ctx.agent.run(session.id, "hello", () => undefined);
    const offered = ctx.model.offered[0] as string[];
    for (const name of ["exec", "http_fetch", "schedule_create", "memory_save", "run_code"]) {
      assert.ok(offered.includes(name), name + " should be offered");
    }
    // GitHub stays gated on a connection, skill scope or not.
    assert.ok(!offered.includes("github_whoami"));
  } finally {
    await ctx.cleanup();
  }
});

test("unknown skill names activate nothing and do not restrict", async () => {
  const ctx = await setup([{ content: "hi", toolCalls: [] }], [computer()]);
  try {
    const session = await ctx.agent.createSession("api", undefined, ["no-such-skill"]);
    await ctx.agent.run(session.id, "hello", () => undefined);
    assert.ok((ctx.model.offered[0] as string[]).includes("schedule_create"));
  } finally {
    await ctx.cleanup();
  }
});

test("cron skill set [computer, scheduling] keeps exec/fs/http + schedule_create", async () => {
  const ctx = await setup(
    [
      { content: "", toolCalls: [{ id: "c1", name: "schedule_create", arguments: "{}" }] },
      { content: "scheduled", toolCalls: [] }
    ],
    [computer(), scheduling()]
  );
  try {
    const session = await ctx.agent.createSession("cron", "job:1", ["computer", "scheduling"]);
    const events = await ctx.agent.run(session.id, "do the thing", () => undefined);
    const offered = ctx.model.offered[0] as string[];
    for (const name of ["exec", "fs_read", "fs_write", "fs_list", "http_fetch", "schedule_create"]) {
      assert.ok(offered.includes(name), name + " should be offered to cron");
    }
    assert.ok(!offered.includes("github_whoami"), "github is not in the cron skill set");
    assert.deepEqual(ctx.ran, ["schedule_create"]);
    const result = events.find((event) => event.type === "tool_result");
    assert.ok(result && result.type === "tool_result" && result.ok);
  } finally {
    await ctx.cleanup();
  }
});

test("invoke-time block: naming a non-offered tool is refused, not run", async () => {
  const ctx = await setup(
    [
      { content: "", toolCalls: [{ id: "c1", name: "schedule_create", arguments: "{}" }] },
      { content: "", toolCalls: [{ id: "c2", name: "github_whoami", arguments: "{}" }] },
      { content: "", toolCalls: [{ id: "c3", name: "exec", arguments: "{}" }] },
      { content: "done", toolCalls: [] }
    ],
    [computer(), scheduling()]
  );
  try {
    // Channel-shaped session: computer skill + schedule_create excluded.
    const session = await ctx.agent.createSession("slack", "C1", ["computer"], "channel:slack:U1");
    const events = await ctx.agent.run(session.id, "remind me", () => undefined, {
      excludeTools: ["schedule_create"]
    });
    assert.deepEqual(ctx.ran, ["exec"], "only the offered tool may run");
    const results = events.filter((event) => event.type === "tool_result");
    assert.equal(results.length, 3);
    for (const result of results.slice(0, 2)) {
      assert.ok(result.type === "tool_result" && !result.ok);
      assert.match(result.type === "tool_result" ? result.result : "", /not available/);
    }
  } finally {
    await ctx.cleanup();
  }
});

test("a skill declaring no tools restricts its sessions to the core set", async () => {
  const ctx = await setup([{ content: "hi", toolCalls: [] }], [skill("quiet", [])]);
  try {
    const session = await ctx.agent.createSession("api", undefined, ["quiet"]);
    await ctx.agent.run(session.id, "hello", () => undefined);
    assert.deepEqual(ctx.model.offered[0], [...ALWAYS_ALLOWED_TOOLS].sort());
  } finally {
    await ctx.cleanup();
  }
});

test("SkillRegistry.toolsForSkills unions declared tools, ignoring unknown skills", () => {
  const registry = new SkillRegistry([computer(), scheduling()]);
  assert.deepEqual(registry.toolsForSkills(["computer", "scheduling", "nope"]), [
    "exec",
    "fs_list",
    "fs_read",
    "fs_write",
    "http_fetch",
    "schedule_create"
  ]);
  assert.equal(registry.has("computer"), true);
  assert.equal(registry.has("nope"), false);
});

test("http_fetch tool cannot be talked into allowPrivate/lookup via arguments", async () => {
  const { registerComputerTools } = await import("@blud/core/tools/builtin.js");
  const tools = new ToolRegistry();
  registerComputerTools(tools);
  const ctx = {
    workspaceDir: "/tmp",
    store: undefined,
    config: loadConfig({})
  } as unknown as Parameters<ToolRegistry["call"]>[2];
  await assert.rejects(
    tools.call(
      "http_fetch",
      { url: "http://127.0.0.1:9/", allowPrivate: true, lookup: "x" },
      ctx
    ),
    /non-public/
  );
});
