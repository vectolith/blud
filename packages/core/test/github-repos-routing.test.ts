import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";
import { ScriptedModel } from "@blud/core/model.js";
import { Agent, explicitGitHubReposRequest } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";

/* Live failure (2026-12-31): "List my repos" -> generic
 * "Something went wrong" even with GitHub Connected/Test OK.
 * "repos" missed the word-boundary "repo" keyword so the GitHub
 * tools were not offered; model choice alone then failed. */

test("explicitGitHubReposRequest matches repo-list asks only", () => {
  assert.equal(explicitGitHubReposRequest("List my repos"), true);
  assert.equal(explicitGitHubReposRequest("show my GitHub repositories"), true);
  assert.equal(explicitGitHubReposRequest("what are my repos?"), true);
  assert.equal(explicitGitHubReposRequest("fix the bug in my repo"), false);
  assert.equal(explicitGitHubReposRequest("check my github repos"), false);
  assert.equal(explicitGitHubReposRequest("hello"), false);
});

async function reposAgent(dir: string, failSynthesis = false) {
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const tools = new ToolRegistry();
  const calls: string[] = [];
  tools.register({
    name: "github_list_repos",
    description: "List repositories.",
    group: "github",
    keywords: ["github", "repo"],
    parameters: { type: "object", properties: {}, required: [] },
    async run() {
      calls.push("github_list_repos");
      return { items: [{ fullName: "vectolith/blud", private: false, description: null, defaultBranch: "main", url: "https://github.com/vectolith/blud", updatedAt: "2026-12-31T00:00:00Z" }, { fullName: "vectolith/pluco", private: true, url: "https://github.com/vectolith/pluco" }], truncated: false };
    }
  });
  const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
  const agent = new Agent({
    config,
    store,
    tools,
    provider: failSynthesis ? { name: "failing", complete: async () => { throw new Error("provider down"); } } : new ScriptedModel([{ content: "You have vectolith/blud.", toolCalls: [] }]),
    skills: new SkillRegistry([])
  });
  return { agent, calls };
}

test("list my repos invokes GitHub deterministically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-repos-"));
  try {
    const { agent, calls } = await reposAgent(dir);
    const session = await agent.createSession("api", undefined, [], "acct-1");
    const events = await agent.run(session.id, "List my repos", () => undefined, {
      connectionToken: async () => "token",
      connectedProviders: () => ["github"]
    });
    assert.deepEqual(calls, ["github_list_repos"]);
    assert.match(JSON.stringify(events), /vectolith\/blud/);
    assert.equal(events.some((e) => e.type === "error"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("list my repos without GitHub connected answers honestly, not generic", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-repos-"));
  try {
    const { agent, calls } = await reposAgent(dir);
    const session = await agent.createSession("api", undefined, [], "acct-2");
    const events = await agent.run(session.id, "List my repos", () => undefined, {
      connectionToken: async () => undefined,
      connectedProviders: () => []
    });
    assert.deepEqual(calls, []);
    const text = JSON.stringify(events);
    assert.match(text, /GitHub is not connected for this account/);
    assert.match(text, /github_not_connected/);
    assert.doesNotMatch(text, /Something went wrong/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("synthesis failure fallback renders real fullName/url shape, no empty bullets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-repos-"));
  try {
    const { agent } = await reposAgent(dir, true);
    const session = await agent.createSession("api", undefined, [], "acct-3");
    const events = await agent.run(session.id, "List my repos", () => undefined, {
      connectionToken: async () => "token",
      connectedProviders: () => ["github"]
    });
    const text = JSON.stringify(events);
    assert.match(text, /- vectolith\/blud — https:\/\/github\.com\/vectolith\/blud/);
    assert.match(text, /- vectolith\/pluco \(private\)/);
    assert.doesNotMatch(text, /"[^"]*\\n-\\n/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
