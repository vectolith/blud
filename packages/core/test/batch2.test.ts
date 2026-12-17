import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";
import { ScriptedModel } from "@blud/core/model.js";
import { Agent } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import { registerGitHubTools } from "@blud/core/tools/github.js";

test("excludeTools withholds a tool even when the model names it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-exclude-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();
    let ran = false;
    const tools = new ToolRegistry();
    tools.register({
      name: "schedule_create",
      description: "schedule",
      parameters: { type: "object", properties: {}, required: [] },
      async run() {
        ran = true;
        return { ok: true };
      }
    });
    const model = new ScriptedModel([
      { content: "", toolCalls: [{ id: "c1", name: "schedule_create", arguments: "{}" }] },
      { content: "cannot schedule here", toolCalls: [] }
    ]);
    const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
    const agent = new Agent({ config, store, tools, provider: model, skills: new SkillRegistry([]) });
    const session = await agent.createSession("slack", "C1", [], "channel:slack:U1");
    const events = await agent.run(session.id, "remind me daily", () => undefined, {
      excludeTools: ["schedule_create"]
    });
    assert.equal(ran, false);
    const result = events.find((event) => event.type === "tool_result");
    assert.ok(result && result.type === "tool_result" && !result.ok);
    assert.match(result.result, /not available/);
    await store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("github_api refuses DELETE and credential/membership writes before any fetch", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const ctx = {
    workspaceDir: "/tmp",
    store: undefined,
    config: loadConfig({}),
    connectionToken: async () => "token"
  } as unknown as ToolContext;
  await assert.rejects(
    tools.call("github_api", { method: "DELETE", path: "/repos/o/r" }, ctx),
    /refuses DELETE/
  );
  await assert.rejects(
    tools.call("github_api", { method: "PUT", path: "/orgs/acme/members/someone" }, ctx),
    /refuses writes/
  );
  await assert.rejects(
    tools.call("github_api", { method: "POST", path: "/repos/o/r/hooks" }, ctx),
    /refuses writes/
  );
  await assert.rejects(
    tools.call("github_api", { method: "POST", path: "/user/keys" }, ctx),
    /refuses writes/
  );
  // Dot-segment / encoded-slash smuggling must not bypass the denylist.
  for (const path of ["/repos/../user/keys", "/user%2fkeys", "//user/keys", "/repos/o/../../user/keys"]) {
    await assert.rejects(
      tools.call("github_api", { method: "POST", path }, ctx),
      /refuses writes|path must start/,
      path
    );
  }
});

test("operator fs tools cannot reach accounts/ tenant workspaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-operator-fs-"));
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(dir, "accounts", "abc123"), { recursive: true });
    await writeFile(join(dir, "accounts", "abc123", "secret.txt"), "tenant secret");
    await writeFile(join(dir, "own.txt"), "operator file");
    const tools = new ToolRegistry();
    registerComputerTools(tools);
    const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: dir });
    const operator = { workspaceDir: dir, store: undefined, config } as unknown as ToolContext;
    await assert.rejects(
      tools.call("fs_read", { path: "accounts/abc123/secret.txt" }, operator),
      /escapes/
    );
    await assert.rejects(tools.call("fs_list", { path: "accounts" }, operator), /escapes/);
    const listing = (await tools.call("fs_list", { path: "." }, operator)) as { path: string }[];
    assert.ok(!listing.some((entry) => entry.path.startsWith("accounts")));
    const own = (await tools.call("fs_read", { path: "own.txt" }, operator)) as { content: string };
    assert.equal(own.content, "operator file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exec model-chosen timeout is clamped to the operator ceiling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-exec-cap-"));
  try {
    const tools = new ToolRegistry();
    registerComputerTools(tools);
    const config = loadConfig({
      BLUD_DATA_DIR: dir,
      BLUD_WORKSPACE_DIR: dir,
      BLUD_EXEC_MAX_TIMEOUT_MS: "150"
    });
    const ctx = { workspaceDir: dir, store: undefined, config } as unknown as ToolContext;
    const started = Date.now();
    const result = (await tools.call(
      "exec",
      { command: "sleep 5", timeout_ms: 600000 },
      ctx
    )) as { timedOut: boolean };
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 3000, "clamped timeout fired promptly");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
