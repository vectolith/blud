import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";
import { ScriptedModel } from "@blud/core/model.js";
import { Agent, directToolRoute } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";

/* Ganiyu 2027-01-02: "Explore the site fully" died generic — the
 * model never chose the browser. All tools now route directly,
 * deterministically, before the model loop. */

const known = new Set([
  "browser_open", "browser_snapshot", "weather", "web_search", "gmail_search",
  "gitlab_projects", "linear_issues", "trello_search", "supabase_projects",
  "notion_search", "todo_list", "calculate", "github_list_repos", "fs_list"
]);

test("explore/summarize current page routes to direct browser", () => {
  assert.equal(directToolRoute("Explore the site fully", known)?.calls[0]?.name, "browser_snapshot");
  assert.equal(directToolRoute("Open this page and summarize it", known)?.calls[0]?.name, "browser_snapshot");
  assert.equal(directToolRoute("summarize this page", known)?.calls[0]?.name, "browser_snapshot");
  const open = directToolRoute("explore example.com fully", known);
  assert.deepEqual(open?.calls.map((c) => c.name), ["browser_open", "browser_snapshot"]);
});

test("all tool families route deterministically", () => {
  assert.equal(directToolRoute("weather in Lagos", known)?.calls[0]?.name, "weather");
  assert.deepEqual(directToolRoute("weather in Lagos", known)?.calls[0]?.args, { place: "Lagos" });
  assert.equal(directToolRoute("search the web for cats", known)?.calls[0]?.name, "web_search");
  assert.equal(directToolRoute("search my email for invoice", known)?.calls[0]?.name, "gmail_search");
  assert.equal(directToolRoute("list my gitlab projects", known)?.calls[0]?.name, "gitlab_projects");
  assert.equal(directToolRoute("show linear issues", known)?.calls[0]?.name, "linear_issues");
  assert.equal(directToolRoute("search trello for roadmap", known)?.calls[0]?.name, "trello_search");
  assert.equal(directToolRoute("my supabase projects", known)?.calls[0]?.name, "supabase_projects");
  assert.equal(directToolRoute("search notion for plan", known)?.calls[0]?.name, "notion_search");
  assert.equal(directToolRoute("list my tasks", known)?.calls[0]?.name, "todo_list");
  assert.equal(directToolRoute("calculate 12*8", known)?.calls[0]?.name, "calculate");
  assert.equal(directToolRoute("hello there", known), null);
  assert.equal(directToolRoute("what do you think about Lagos?", known), null);
});

test("generic named route reaches any tool", () => {
  const r = directToolRoute('use weather {"place":"Berlin"}', known);
  assert.equal(r?.calls[0]?.name, "weather");
  assert.deepEqual(r?.calls[0]?.args, { place: "Berlin" });
  assert.equal(directToolRoute("run gmail_search for invoice", known)?.calls[0]?.name, "gmail_search");
});

test("explore site invokes browser_snapshot before model, no generic error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-direct-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();
    const tools = new ToolRegistry();
    const calls: string[] = [];
    tools.register({
      name: "browser_snapshot", description: "Snapshot.", group: "browser", keywords: ["browse"],
      parameters: { type: "object", properties: {} },
      async run() {
        calls.push("browser_snapshot");
        return { url: "https://example.com/", title: "Example", text: "Example page body." };
      }
    });
    tools.register({
      name: "weather", description: "Weather.", group: "weather", keywords: ["weather"],
      parameters: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
      async run(args) { calls.push("weather:" + String(args.place)); return { summary: "Sunny in Lagos" }; }
    });
    const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws"), BLUD_CHROMIUM_PATH: "/bin/true" });
    const agent = new Agent({
      config, store, tools,
      // Model that would have failed generic live.
      provider: new ScriptedModel([
        { content: "That request couldn't be processed — try rephrasing it.", toolCalls: [] },
        { content: "Sunny.", toolCalls: [] }
      ]),
      skills: new SkillRegistry([])
    });
    const session = await agent.createSession("api");
    const events = await agent.run(session.id, "Explore the site fully", () => undefined);
    assert.deepEqual(calls, ["browser_snapshot"]);
    assert.ok(!events.some((e) => e.type === "error"));
    const reply = events.filter((e) => e.type === "message").at(-1);
    assert.ok(reply && reply.type === "message");
    assert.match(reply.message.content, /Example page body/);
    assert.doesNotMatch(reply.message.content, /couldn't be processed/);

    const events2 = await agent.run(session.id, "weather in Lagos", () => undefined);
    assert.deepEqual(calls, ["browser_snapshot", "weather:Lagos"]);
    assert.ok(!events2.some((e) => e.type === "error"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
