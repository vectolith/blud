import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Agent } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";
import { ScriptedModel } from "@blud/core/model.js";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import { registerMemoryTools } from "@blud/core/tools/memory.js";
import { SkillRegistry } from "@blud/skills";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "blud-core-tenancy-"));
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
  return {
    dir,
    store,
    config,
    async cleanup() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

test("sessionFor never reuses a session across owners", async () => {
  const f = await fixture();
  try {
    const agent = new Agent({
      config: f.config,
      store: f.store,
      tools: new ToolRegistry(),
      provider: new ScriptedModel([]),
      skills: new SkillRegistry([])
    });
    const operator = await agent.sessionFor("slack", "thread-1", ["computer"]);
    const owned = await agent.sessionFor("slack", "thread-1", ["computer"], "acct-a");
    const other = await agent.sessionFor("slack", "thread-1", ["computer"], "acct-b");
    assert.notEqual(operator.id, owned.id);
    assert.notEqual(owned.id, other.id);
    assert.equal((await agent.sessionFor("slack", "thread-1", ["computer"], "acct-a")).id, owned.id);
    assert.equal((await agent.sessionFor("slack", "thread-1", ["computer"])).id, operator.id);
    assert.equal(operator.accountId, undefined);
    assert.equal(owned.accountId, "acct-a");
  } finally {
    await f.cleanup();
  }
});

test("agent turns run in the owner's workspace with the owner in tool context", async () => {
  const f = await fixture();
  try {
    const seen: { accountId?: string; workspaceDir: string }[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: "whereami",
      description: "report context",
      parameters: { type: "object", properties: {} },
      async run(_args, ctx) {
        seen.push({ accountId: ctx.accountId, workspaceDir: ctx.workspaceDir });
        return { ok: true };
      }
    });
    const model = new ScriptedModel([
      { content: "", toolCalls: [{ id: "c1", name: "whereami", arguments: "{}" }] },
      { content: "done", toolCalls: [] },
      { content: "", toolCalls: [{ id: "c2", name: "whereami", arguments: "{}" }] },
      { content: "done", toolCalls: [] }
    ]);
    const agent = new Agent({ config: f.config, store: f.store, tools, provider: model, skills: new SkillRegistry([]) });

    const owned = await agent.createSession("api", undefined, [], "acct-a");
    await agent.run(owned.id, "hi", () => undefined);
    const operator = await agent.createSession("api");
    await agent.run(operator.id, "hi", () => undefined);

    assert.deepEqual(seen[0], {
      accountId: "acct-a",
      workspaceDir: join(f.config.workspaceDir, "accounts", "acct-a")
    });
    assert.deepEqual(seen[1], { accountId: undefined, workspaceDir: f.config.workspaceDir });
    // The account workspace is created before tools run.
    assert.ok((await stat(join(f.config.workspaceDir, "accounts", "acct-a"))).isDirectory());
    // A hostile account id cannot traverse out of accounts/.
    const weird = agent.workspaceDirFor("../../etc");
    assert.ok(weird.startsWith(join(f.config.workspaceDir, "accounts") + "/"));
    assert.ok(!weird.includes(".."));
  } finally {
    await f.cleanup();
  }
});

test("memories are scoped to the saving account; legacy memories are operator-only", async () => {
  const f = await fixture();
  try {
    const tools = new ToolRegistry();
    registerMemoryTools(tools);
    const ctx = (accountId?: string): ToolContext => ({
      config: f.config,
      store: f.store,
      workspaceDir: f.config.workspaceDir,
      sessionId: "s",
      ...(accountId ? { accountId } : {})
    });
    await tools.call("memory_save", { text: "alpha prefers tea" }, ctx("acct-a"));
    await tools.call("memory_save", { text: "operator prefers coffee" }, ctx());

    const search = async (accountId?: string) =>
      (await tools.call("memory_search", { query: "prefers" }, ctx(accountId))) as { text: string }[];
    assert.deepEqual((await search("acct-a")).map((m) => m.text), ["alpha prefers tea"]);
    assert.deepEqual(await search("acct-b"), []);
    assert.deepEqual((await search()).map((m) => m.text), ["operator prefers coffee"]);
  } finally {
    await f.cleanup();
  }
});

test("builtin tools reject mistyped arguments instead of coercing them", async () => {
  const f = await fixture();
  try {
    const tools = new ToolRegistry();
    registerComputerTools(tools);
    const ctx: ToolContext = {
      config: f.config,
      store: f.store,
      workspaceDir: join(f.dir, "ws"),
      sessionId: "s",
      accountId: "acct-a"
    };
    const { mkdir } = await import("node:fs/promises");
    await mkdir(ctx.workspaceDir, { recursive: true });
    await writeFile(join(ctx.workspaceDir, "keep.txt"), "original");

    // Non-string content must throw and leave the file untouched.
    await assert.rejects(tools.call("fs_write", { path: "keep.txt", content: 42 }, ctx), /must be a string/);
    assert.equal(await readFile(join(ctx.workspaceDir, "keep.txt"), "utf8"), "original");
    await assert.rejects(tools.call("fs_write", { path: "keep.txt" }, ctx), /missing required argument/);
    await assert.rejects(tools.call("fs_list", { path: 42 }, ctx), /must be a string/);

    await assert.rejects(
      tools.call("http_fetch", { url: "https://example.com", method: "FETCH" }, ctx),
      /method must be one of/
    );
    await assert.rejects(
      tools.call("http_fetch", { url: "https://example.com", headers: { "x-count": 3 } }, ctx),
      /must be a string/
    );
    await assert.rejects(
      tools.call("http_fetch", { url: "https://example.com", body: { a: 1 } }, ctx),
      /body must be a string/
    );
  } finally {
    await f.cleanup();
  }
});
