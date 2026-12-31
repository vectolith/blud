import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry, ToolError } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";
import { ScriptedModel } from "@blud/core/model.js";
import { Agent, explicitBrowseUrl } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";

/* Live failure (2026-12-31): "browse example.com" got a text-only
 * reply with no Browser card, and explicit retries errored. The
 * model alone chose whether to call browser_open, and the card only
 * rendered while zero text had streamed. Explicit browse requests
 * now invoke the lane deterministically before the model loop. */

test("explicitBrowseUrl matches browse requests, not ordinary opens", () => {
  assert.equal(explicitBrowseUrl("browse example.com"), "https://example.com");
  assert.equal(explicitBrowseUrl("Browse https://example.com/path please"), "https://example.com/path");
  assert.equal(explicitBrowseUrl("open example.com in the browser"), "https://example.com");
  assert.equal(explicitBrowseUrl("visit news.example.co.uk"), "https://news.example.co.uk");
  assert.equal(explicitBrowseUrl("open the report"), null);
  assert.equal(explicitBrowseUrl("what is example.com?"), null);
  assert.equal(explicitBrowseUrl("search the web for cats"), null);
});

async function browseAgent(
  dir: string,
  open: (args: Record<string, unknown>) => Promise<unknown>,
  script: { content: string; toolCalls: [] }[]
) {
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const tools = new ToolRegistry();
  const calls: Record<string, unknown>[] = [];
  tools.register({
    name: "browser_open",
    description: "Open a URL in a real headless browser.",
    group: "browser",
    keywords: ["browse"],
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"]
    },
    async run(args) {
      calls.push(args);
      return open(args);
    }
  });
  const config = loadConfig({
    BLUD_DATA_DIR: dir,
    BLUD_WORKSPACE_DIR: join(dir, "ws"),
    BLUD_CHROMIUM_PATH: "/bin/true"
  });
  const agent = new Agent({
    config,
    store,
    tools,
    provider: new ScriptedModel(script),
    skills: new SkillRegistry([])
  });
  return { agent, calls };
}

test("browse request invokes browser_open before the model reply (card event fires)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-browse-"));
  try {
    const { agent, calls } = await browseAgent(
      dir,
      async () => ({
        url: "https://example.com/",
        title: "Example Domain",
        snapshot: {
          url: "https://example.com/",
          title: "Example Domain",
          text: "Example Domain. This domain is for use in illustrative examples."
        }
      }),
      // Text-only model: without deterministic routing this turn
      // never touches the browser (the live bug).
      [{ content: "Example Domain is a reserved domain.", toolCalls: [] }]
    );
    const session = await agent.createSession("api");
    const seen: string[] = [];
    const events = await agent.run(session.id, "browse example.com", (event) => {
      seen.push(event.type + ("name" in event ? ":" + event.name : ""));
    });
    assert.deepEqual(calls, [{ url: "https://example.com" }]);
    const callAt = seen.indexOf("tool_call:browser_open");
    const resultAt = seen.indexOf("tool_result:browser_open");
    assert.ok(callAt >= 0 && resultAt > callAt, "tool_call then tool_result: " + seen.join(","));
    const reply = events.filter((e) => e.type === "message").at(-1);
    assert.ok(reply && reply.type === "message");
    assert.match(reply.message.content, /reserved domain/);
    const stored = await agent.getSession(session.id);
    assert.ok(stored?.messages.some((m) => m.role === "tool" && m.name === "browser_open"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("browser lane failure answers honestly without a model step", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-browse-fail-"));
  try {
    const { agent } = await browseAgent(
      dir,
      async () => {
        throw new ToolError("browser_open: navigation failed: net::ERR_NAME_NOT_RESOLVED");
      },
      [{ content: "should not be used", toolCalls: [] }]
    );
    const session = await agent.createSession("api");
    const events = await agent.run(session.id, "browse example.com", () => undefined);
    assert.ok(!events.some((e) => e.type === "error"), "no generic error event");
    const reply = events.filter((e) => e.type === "message").at(-1);
    assert.ok(reply && reply.type === "message");
    assert.match(reply.message.content, /couldn't open https:\/\/example\.com in the browser/);
    assert.match(reply.message.content, /ERR_NAME_NOT_RESOLVED/);
    assert.match(reply.message.content, /Try again/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("synthesis failure after a successful open answers from the snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-browse-synth-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();
    const tools = new ToolRegistry();
    tools.register({
      name: "browser_open",
      description: "Open a URL in a real headless browser.",
      group: "browser",
      keywords: ["browse"],
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      async run() {
        return {
          snapshot: {
            url: "https://example.com/",
            title: "Example Domain",
            text: "Example Domain body text."
          }
        };
      }
    });
    const config = loadConfig({
      BLUD_DATA_DIR: dir,
      BLUD_WORKSPACE_DIR: join(dir, "ws"),
      BLUD_CHROMIUM_PATH: "/bin/true"
    });
    const agent = new Agent({
      config,
      store,
      tools,
      provider: {
        name: "failing",
        async complete() {
          throw new Error("provider exploded");
        }
      },
      skills: new SkillRegistry([])
    });
    const session = await agent.createSession("api");
    const events = await agent.run(session.id, "browse example.com", () => undefined);
    assert.ok(!events.some((e) => e.type === "error"));
    const reply = events.filter((e) => e.type === "message").at(-1);
    assert.ok(reply && reply.type === "message");
    assert.match(reply.message.content, /Opened https:\/\/example\.com\/ in the browser/);
    assert.match(reply.message.content, /Example Domain body text/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("browse with no lane configured says so honestly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-browse-nolane-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();
    const tools = new ToolRegistry();
    tools.register({
      name: "browser_open",
      description: "Open a URL in a real headless browser.",
      group: "browser",
      keywords: ["browse"],
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      async run() {
        throw new Error("must not run without a lane");
      }
    });
    const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
    const agent = new Agent({
      config,
      store,
      tools,
      provider: new ScriptedModel([{ content: "unused", toolCalls: [] }]),
      skills: new SkillRegistry([])
    });
    const session = await agent.createSession("api");
    const events = await agent.run(session.id, "browse example.com", () => undefined);
    const reply = events.filter((e) => e.type === "message").at(-1);
    assert.ok(reply && reply.type === "message");
    assert.match(reply.message.content, /no browser lane is configured/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
