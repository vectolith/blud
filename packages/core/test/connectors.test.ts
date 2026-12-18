import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";
import type { Completion, ModelProvider, ModelRequest } from "@blud/core/model.js";
import { FileStore } from "@blud/core/store.js";
import { ToolError, ToolRegistry, registerToolSearchTool, type ToolContext } from "@blud/core/tools.js";
import { registerGitHubTools } from "@blud/core/tools/github.js";
import {
  CONNECTOR_CATALOG,
  CONNECTOR_TOOL_PROVIDERS,
  ConnectorProblem,
  encodeConnectorCredential,
  registerConnectorTools,
  validateOpenAiBaseUrl,
  verifyConnectorCredential,
  type ConnectorFetch
} from "@blud/core/tools/connectors.js";
import { SkillRegistry } from "@blud/skills";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (call: Call) => { status: number; json: unknown } | Promise<{ status: number; json: unknown }>;

function mockFetch(handler: Handler): { fetchFn: ConnectorFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: ConnectorFetch = async (url, options) => {
    const call: Call = {
      url,
      method: options.method ?? "GET",
      headers: options.headers ?? {},
      body: options.body ? (JSON.parse(options.body) as unknown) : undefined
    };
    calls.push(call);
    const reply = await handler(call);
    return {
      url,
      status: reply.status,
      contentType: "application/json",
      text: JSON.stringify(reply.json),
      truncated: false,
      bytes: JSON.stringify(reply.json).length
    };
  };
  return { fetchFn, calls };
}

function registryWith(fetchFn: ConnectorFetch): ToolRegistry {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  registerConnectorTools(tools, fetchFn);
  registerToolSearchTool(tools);
  return tools;
}

function ctxWith(
  tokens: Record<string, string>,
  stale: string[] = []
): ToolContext {
  return {
    workspaceDir: "/tmp",
    store: undefined as never,
    config: undefined as never,
    accountId: "acct-a",
    connectionToken: async (provider) => tokens[provider],
    connectionStale: (provider) => {
      stale.push(provider);
    }
  };
}

test("catalog: every connector has real registered tools, unique ids, honest setup", () => {
  const { fetchFn } = mockFetch(() => ({ status: 200, json: {} }));
  const tools = registryWith(fetchFn);
  const ids = CONNECTOR_CATALOG.map((definition) => definition.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, [
    "github",
    "notion",
    "slack",
    "telegram",
    "discord",
    "spotify",
    "google_gmail",
    "google_calendar",
    "google_drive",
    "huggingface",
    "openai_compatible"
  ]);
  for (const definition of CONNECTOR_CATALOG) {
    assert.ok(definition.name && definition.description && definition.icon, definition.id);
    assert.ok(definition.setupSteps.length >= 1, definition.id + " setup steps");
    assert.ok(definition.tools.length >= 1, definition.id + " tools");
    for (const tool of definition.tools) {
      assert.ok(tools.get(tool), definition.id + " tool registered: " + tool);
      assert.equal(CONNECTOR_TOOL_PROVIDERS.get(tool), definition.id);
      assert.equal(tools.get(tool)?.group, definition.id === "github" ? "github" : definition.id);
    }
  }
  // OAuth-app platforms name the exact operator env they need.
  for (const id of ["spotify", "google_gmail", "google_calendar", "google_drive"]) {
    const definition = CONNECTOR_CATALOG.find((entry) => entry.id === id);
    assert.ok(definition?.operatorEnv?.length, id + " operator env");
    assert.match(definition?.setupSteps.join(" ") ?? "", /expire/i, id + " token expiry honesty");
  }
  // Google sign-in identity is not API access; steps must say so.
  const gmail = CONNECTOR_CATALOG.find((entry) => entry.id === "google_gmail");
  assert.match(gmail?.setupSteps.join(" ") ?? "", /only proves identity/);
});

test("notion: verify, search and get_page hit api.notion.com with the token", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.endsWith("/users/me")) return { status: 200, json: { name: "Blud integration" } };
    if (call.url.endsWith("/search")) {
      return {
        status: 200,
        json: {
          has_more: false,
          results: [
            {
              id: "11111111-2222-3333-4444-555555555555",
              object: "page",
              url: "https://notion.so/p",
              last_edited_time: "2026-12-18T00:00:00Z",
              properties: { Name: { type: "title", title: [{ plain_text: "Roadmap" }] } }
            }
          ]
        }
      };
    }
    return {
      status: 200,
      json: {
        id: "11111111-2222-3333-4444-555555555555",
        object: "page",
        url: "https://notion.so/p",
        properties: {
          Name: { type: "title", title: [{ plain_text: "Roadmap" }] },
          Status: { type: "select", select: { name: "Doing" } },
          Done: { type: "checkbox", checkbox: false }
        }
      }
    };
  });
  const verified = await verifyConnectorCredential("notion", "ntn_secret", { fetchFn });
  assert.equal(verified.accountLabel, "Blud integration");

  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ notion: "ntn_secret" });
  const search = (await tools.call("notion_search", { query: "road" }, ctx)) as {
    results: { title: string }[];
  };
  assert.equal(search.results[0]?.title, "Roadmap");
  const page = (await tools.call(
    "notion_get_page",
    { pageId: "11111111-2222-3333-4444-555555555555" },
    ctx
  )) as { properties: Record<string, string> };
  assert.equal(page.properties.Status, "Doing");
  assert.ok(calls.every((call) => call.url.startsWith("https://api.notion.com/v1/")));
  assert.ok(calls.every((call) => call.headers.authorization === "Bearer ntn_secret"));
  assert.ok(calls.every((call) => call.headers["notion-version"] === "2022-06-28"));
});

test("slack: auth.test label, channels, history, post; invalid_auth marks stale", async () => {
  let failAuth = false;
  const { fetchFn, calls } = mockFetch((call) => {
    if (failAuth) return { status: 200, json: { ok: false, error: "invalid_auth" } };
    if (call.url.includes("auth.test")) {
      return { status: 200, json: { ok: true, user: "bludbot", team: "Acme" } };
    }
    if (call.url.includes("conversations.list")) {
      return {
        status: 200,
        json: { ok: true, channels: [{ id: "C1", name: "general", is_private: false, is_member: true }] }
      };
    }
    if (call.url.includes("conversations.history")) {
      return { status: 200, json: { ok: true, messages: [{ user: "U1", text: "hi", ts: "1.0" }] } };
    }
    return { status: 200, json: { ok: true, channel: "C1", ts: "2.0" } };
  });
  const verified = await verifyConnectorCredential("slack", "xoxb-test", { fetchFn });
  assert.equal(verified.accountLabel, "bludbot @ Acme");

  const tools = registryWith(fetchFn);
  const stale: string[] = [];
  const ctx = ctxWith({ slack: "xoxb-test" }, stale);
  const channels = (await tools.call("slack_list_channels", {}, ctx)) as {
    channels: { name: string }[];
  };
  assert.equal(channels.channels[0]?.name, "general");
  const history = (await tools.call("slack_channel_history", { channel: "C1" }, ctx)) as {
    messages: { text: string }[];
  };
  assert.equal(history.messages[0]?.text, "hi");
  const posted = (await tools.call(
    "slack_post_message",
    { channel: "C1", text: "hello" },
    ctx
  )) as { posted: boolean };
  assert.equal(posted.posted, true);
  assert.ok(calls.every((call) => call.url.startsWith("https://slack.com/api/")));

  failAuth = true;
  await assert.rejects(tools.call("slack_list_channels", {}, ctx), (error: unknown) => {
    assert.ok(error instanceof ToolError);
    assert.equal(error.code, "slack_reconnect");
    assert.equal(error.action, "reconnect_slack");
    assert.equal(error.retryable, false);
    assert.doesNotMatch(error.message, /invalid_auth|xoxb/);
    return true;
  });
  assert.deepEqual(stale, ["slack"]);
});

test("telegram: getMe label, updates, send; token never leaks into errors", async () => {
  let unauthorized = false;
  const { fetchFn, calls } = mockFetch((call) => {
    if (unauthorized) {
      return { status: 401, json: { ok: false, error_code: 401, description: "Unauthorized" } };
    }
    if (call.url.endsWith("/getMe")) {
      return { status: 200, json: { ok: true, result: { id: 42, username: "blud_bot", first_name: "Blud", can_join_groups: true } } };
    }
    if (call.url.endsWith("/getUpdates")) {
      return {
        status: 200,
        json: {
          ok: true,
          result: [
            {
              update_id: 7,
              message: {
                chat: { id: 123, type: "private", username: "ganiyu" },
                from: { username: "ganiyu" },
                text: "yo"
              }
            }
          ]
        }
      };
    }
    return {
      status: 200,
      json: { ok: true, result: { message_id: 9, chat: { id: 123 } } }
    };
  });
  const verified = await verifyConnectorCredential("telegram", "123:AA-secret", { fetchFn });
  assert.equal(verified.accountLabel, "@blud_bot");

  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ telegram: "123:AA-secret" });
  const updates = (await tools.call("telegram_get_updates", {}, ctx)) as {
    updates: { chatId: number }[];
  };
  assert.equal(updates.updates[0]?.chatId, 123);
  const sent = (await tools.call(
    "telegram_send_message",
    { chatId: "123", text: "hello" },
    ctx
  )) as { sent: boolean; messageId: number };
  assert.equal(sent.messageId, 9);
  assert.ok(calls.every((call) => call.url.startsWith("https://api.telegram.org/bot")));

  unauthorized = true;
  await assert.rejects(tools.call("telegram_bot_info", {}, ctx), (error: unknown) => {
    assert.ok(error instanceof ToolError);
    assert.equal(error.code, "telegram_reconnect");
    assert.doesNotMatch(error.message + (error.detail ?? ""), /AA-secret/);
    return true;
  });
});

test("discord: guilds, channels (text only), send with Bot auth", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.endsWith("/users/@me")) return { status: 200, json: { username: "bludbot" } };
    if (call.url.endsWith("/users/@me/guilds")) {
      return { status: 200, json: [{ id: "111", name: "Acme" }] };
    }
    if (call.url.includes("/channels") && call.method === "GET") {
      return {
        status: 200,
        json: [
          { id: "222", name: "general", type: 0, topic: "chat" },
          { id: "333", name: "voice", type: 2 }
        ]
      };
    }
    return { status: 200, json: { id: "999" } };
  });
  const verified = await verifyConnectorCredential("discord", "bot-token", { fetchFn });
  assert.equal(verified.accountLabel, "bludbot");

  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ discord: "bot-token" });
  const guilds = (await tools.call("discord_list_guilds", {}, ctx)) as { guilds: { name: string }[] };
  assert.equal(guilds.guilds[0]?.name, "Acme");
  const channels = (await tools.call("discord_list_channels", { guildId: "11111" }, ctx)) as {
    channels: { name: string }[];
  };
  assert.deepEqual(channels.channels.map((channel) => channel.name), ["general"]);
  const sent = (await tools.call(
    "discord_send_message",
    { channelId: "22222", text: "hi" },
    ctx
  )) as { sent: boolean };
  assert.equal(sent.sent, true);
  assert.ok(calls.every((call) => call.url.startsWith("https://discord.com/api/v10/")));
  assert.ok(calls.every((call) => call.headers.authorization === "Bot bot-token"));
});

test("spotify: me, top tracks, search; expired token is a reconnect error", async () => {
  let expired = false;
  const { fetchFn } = mockFetch((call) => {
    if (expired) return { status: 401, json: { error: { status: 401, message: "The access token expired" } } };
    if (call.url.endsWith("/me")) {
      return { status: 200, json: { id: "u1", display_name: "Ganiyu", product: "free", followers: { total: 3 } } };
    }
    if (call.url.includes("/me/top/tracks")) {
      return {
        status: 200,
        json: {
          items: [
            {
              id: "t1",
              name: "Song",
              artists: [{ name: "Artist" }],
              album: { name: "Album" },
              external_urls: { spotify: "https://open.spotify.com/track/t1" }
            }
          ]
        }
      };
    }
    return {
      status: 200,
      json: {
        tracks: { items: [{ id: "t2", name: "Found", artists: [{ name: "A" }] }] },
        artists: { items: [{ id: "a1", name: "A", genres: ["afrobeats"] }] }
      }
    };
  });
  const verified = await verifyConnectorCredential("spotify", "access-token", { fetchFn });
  assert.equal(verified.accountLabel, "Ganiyu");

  const tools = registryWith(fetchFn);
  const stale: string[] = [];
  const ctx = ctxWith({ spotify: "access-token" }, stale);
  const top = (await tools.call("spotify_top_tracks", {}, ctx)) as { tracks: { name: string }[] };
  assert.equal(top.tracks[0]?.name, "Song");
  const found = (await tools.call("spotify_search", { query: "song" }, ctx)) as {
    artists: { name: string }[];
  };
  assert.equal(found.artists[0]?.name, "A");

  expired = true;
  await assert.rejects(tools.call("spotify_me", {}, ctx), (error: unknown) => {
    assert.ok(error instanceof ToolError);
    assert.equal(error.code, "spotify_reconnect");
    assert.doesNotMatch(error.message, /401/);
    return true;
  });
  assert.deepEqual(stale, ["spotify"]);
});

test("google: gmail search/send, calendar list/create, drive search", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.endsWith("/profile")) return { status: 200, json: { emailAddress: "a@example.com" } };
    if (call.url.includes("/messages?")) return { status: 200, json: { messages: [{ id: "m1" }] } };
    if (call.url.includes("/messages/m1")) {
      return {
        status: 200,
        json: {
          snippet: "hello there",
          payload: {
            headers: [
              { name: "From", value: "b@example.com" },
              { name: "Subject", value: "Hi" },
              { name: "Date", value: "Fri, 18 Dec 2026" }
            ]
          }
        }
      };
    }
    if (call.url.endsWith("/messages/send")) return { status: 200, json: { id: "sent1" } };
    if (call.url.includes("calendarList/primary")) return { status: 200, json: { id: "a@example.com" } };
    if (call.url.includes("/calendars/primary/events") && call.method === "GET") {
      return {
        status: 200,
        json: {
          items: [
            {
              id: "e1",
              summary: "Standup",
              start: { dateTime: "2026-12-19T09:00:00Z" },
              end: { dateTime: "2026-12-19T09:30:00Z" }
            }
          ]
        }
      };
    }
    if (call.url.includes("/calendars/primary/events")) {
      return { status: 200, json: { id: "e2", htmlLink: "https://calendar.google.com/e2" } };
    }
    if (call.url.includes("/about")) {
      return { status: 200, json: { user: { emailAddress: "a@example.com", displayName: "A" } } };
    }
    return {
      status: 200,
      json: { files: [{ id: "f1", name: "notes.txt", mimeType: "text/plain" }] }
    };
  });
  assert.equal(
    (await verifyConnectorCredential("google_gmail", "ya29.token", { fetchFn })).accountLabel,
    "a@example.com"
  );
  assert.equal(
    (await verifyConnectorCredential("google_calendar", "ya29.token", { fetchFn })).accountLabel,
    "a@example.com"
  );
  assert.equal(
    (await verifyConnectorCredential("google_drive", "ya29.token", { fetchFn })).accountLabel,
    "a@example.com"
  );

  const tools = registryWith(fetchFn);
  const ctx = ctxWith({
    google_gmail: "ya29.token",
    google_calendar: "ya29.token",
    google_drive: "ya29.token"
  });
  const mail = (await tools.call("gmail_search", { query: "from:b" }, ctx)) as {
    messages: { subject: string }[];
  };
  assert.equal(mail.messages[0]?.subject, "Hi");
  const sent = (await tools.call(
    "gmail_send",
    { to: "b@example.com", subject: "Re: Hi", body: "hello" },
    ctx
  )) as { sent: boolean };
  assert.equal(sent.sent, true);
  const sendCall = calls.find((call) => call.url.endsWith("/messages/send"));
  const raw = Buffer.from(
    (sendCall?.body as { raw: string }).raw,
    "base64url"
  ).toString("utf8");
  assert.match(raw, /To: b@example\.com/);

  const events = (await tools.call("google_calendar_list_events", {}, ctx)) as {
    events: { summary: string }[];
  };
  assert.equal(events.events[0]?.summary, "Standup");
  const created = (await tools.call(
    "google_calendar_create_event",
    { summary: "Call", start: "2026-12-20T10:00:00Z", end: "2026-12-20T11:00:00Z" },
    ctx
  )) as { created: boolean };
  assert.equal(created.created, true);

  const files = (await tools.call("google_drive_search", { query: "notes" }, ctx)) as {
    files: { name: string }[];
  };
  assert.equal(files.files[0]?.name, "notes.txt");
  assert.ok(
    calls.every((call) =>
      /^https:\/\/(gmail|www)\.googleapis\.com\//.test(call.url)
    )
  );
});

test("openai-compatible: models + chat against the user's endpoint", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.endsWith("/models")) {
      return { status: 200, json: { data: [{ id: "model-a" }, { id: "model-b" }] } };
    }
    return {
      status: 200,
      json: {
        model: "model-a",
        choices: [{ message: { content: "answer" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 2 }
      }
    };
  });
  const stored = encodeConnectorCredential("openai_compatible", {
    baseUrl: "https://api.example.com/v1/",
    apiKey: "sk-test"
  });
  const verified = await verifyConnectorCredential("openai_compatible", stored, { fetchFn });
  assert.equal(verified.accountLabel, "api.example.com (2 models)");

  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ openai_compatible: stored });
  const models = (await tools.call("openai_list_models", {}, ctx)) as { models: string[] };
  assert.deepEqual(models.models, ["model-a", "model-b"]);
  const chat = (await tools.call(
    "openai_chat",
    { model: "model-a", prompt: "hi" },
    ctx
  )) as { reply: string };
  assert.equal(chat.reply, "answer");
  assert.ok(calls.every((call) => call.url.startsWith("https://api.example.com/v1/")));
  assert.ok(calls.every((call) => call.headers.authorization === "Bearer sk-test"));
});

test("openai-compatible SSRF: private/loopback/http/credential URLs refused before any fetch", async () => {
  const blocked = [
    "http://api.example.com/v1",
    "https://127.0.0.1/v1",
    "https://10.0.0.5/v1",
    "https://172.16.0.9/v1",
    "https://192.168.1.1/v1",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/v1",
    "https://[fd00::1]/v1",
    "https://localhost/v1",
    "https://service.internal/v1",
    "https://printer.local/v1",
    "https://user:pass@api.example.com/v1",
    "https://api.example.com:22/v1",
    "https://api.example.com/v1?key=secret",
    "not a url",
    ""
  ];
  for (const baseUrl of blocked) {
    assert.throws(
      () => validateOpenAiBaseUrl(baseUrl),
      (error: unknown) =>
        error instanceof ConnectorProblem && error.code === "connector_endpoint_blocked",
      baseUrl
    );
    assert.throws(
      () => encodeConnectorCredential("openai_compatible", { baseUrl, apiKey: "k" }),
      ConnectorProblem,
      baseUrl
    );
  }
  assert.equal(validateOpenAiBaseUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.equal(
    validateOpenAiBaseUrl("https://llm.example.com:8443/openai/v1"),
    "https://llm.example.com:8443/openai/v1"
  );

  // A public name resolving to a private address is refused by the
  // pinned fetch; the refusal surfaces as endpoint_blocked, not a 502.
  const rebindingFetch: ConnectorFetch = async () => {
    throw new Error("refusing to fetch a non-public address: evil.example.com");
  };
  const stored = encodeConnectorCredential("openai_compatible", {
    baseUrl: "https://evil.example.com/v1",
    apiKey: "k"
  });
  await assert.rejects(
    verifyConnectorCredential("openai_compatible", stored, { fetchFn: rebindingFetch }),
    (error: unknown) =>
      error instanceof ConnectorProblem && error.code === "connector_endpoint_blocked"
  );
});

test("tools refuse when the platform is not connected for this account", async () => {
  const { fetchFn, calls } = mockFetch(() => ({ status: 200, json: {} }));
  const tools = registryWith(fetchFn);
  await assert.rejects(
    tools.call("notion_search", {}, ctxWith({})),
    (error: unknown) => {
      assert.ok(error instanceof ToolError);
      assert.equal(error.code, "notion_not_connected");
      assert.equal(error.action, "connect_notion");
      assert.equal(error.retryable, false);
      return true;
    }
  );
  assert.equal(calls.length, 0, "no provider call without a credential");
});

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

test("agent: connector tools offered only when connected; manifest names the real set", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-connectors-agent-"));
  const store = new FileStore(join(dir, "store"));
  await store.init();
  try {
    const { fetchFn } = mockFetch(() => ({ status: 200, json: { results: [] } }));
    const model = new CapturingModel([{ content: "ok", toolCalls: [] }]);
    const agent = new Agent({
      config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") }),
      store,
      tools: registryWith(fetchFn),
      provider: model,
      skills: new SkillRegistry([])
    });
    const session = await agent.createSession("web", undefined, [], "acct-a");
    const events: unknown[] = [];
    await agent.run(session.id, "search my notion pages and post to slack", (event) => events.push(event), {
      connectionToken: async (provider) => (provider === "notion" ? "ntn_secret" : undefined)
    });
    const offered = model.offered[0] ?? [];
    assert.ok(offered.includes("notion_search"), "connected notion tool offered on keyword");
    assert.ok(!offered.some((name) => name.startsWith("slack_")), "unconnected slack withheld");
    assert.ok(!offered.some((name) => name.startsWith("github_")), "unconnected github withheld");
    assert.ok(!offered.some((name) => name.startsWith("spotify_")), "unconnected spotify withheld");
    const system = model.systems[0] ?? "";
    assert.match(system, /Connected platforms for this account: Notion\./);
    assert.match(system, /NOT connected: GitHub, Slack, Telegram, Discord, Spotify/);
    assert.doesNotMatch(system, /More tools exist than are shown \(code\/git, browser/);

    // Nothing connected: manifest says so plainly, no connector tools.
    const model2 = new CapturingModel([{ content: "ok", toolCalls: [] }]);
    const agent2 = new Agent({
      config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") }),
      store,
      tools: registryWith(fetchFn),
      provider: model2,
      skills: new SkillRegistry([])
    });
    const session2 = await agent2.createSession("web", undefined, [], "acct-b");
    await agent2.run(session2.id, "search my notion pages", () => undefined, {
      connectionToken: async () => undefined
    });
    assert.ok(!(model2.offered[0] ?? []).includes("notion_search"));
    assert.match(model2.systems[0] ?? "", /No external platforms are connected for this account/);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent reality: browser tools withheld when no browser lane is configured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-browser-gate-"));
  const store = new FileStore(join(dir, "store"));
  await store.init();
  try {
    const { registerBrowserTools } = await import("@blud/core/tools/browser.js");
    const run = async (env: Record<string, string>): Promise<string[]> => {
      const tools = new ToolRegistry();
      registerBrowserTools(tools);
      registerToolSearchTool(tools);
      const model = new CapturingModel([{ content: "ok", toolCalls: [] }]);
      const agent = new Agent({
        config: loadConfig({
          BLUD_DATA_DIR: dir,
          BLUD_WORKSPACE_DIR: join(dir, "ws"),
          ...env
        }),
        store,
        tools,
        provider: model,
        skills: new SkillRegistry([])
      });
      const session = await agent.createSession("web");
      await agent.run(session.id, "open this website in the browser", () => undefined);
      return model.offered[0] ?? [];
    };
    assert.ok(!(await run({})).includes("browser_open"), "no lane configured, no browser claim");
    const configured = await run({
      BLUD_BROWSER_CHAIN: "lane|wss://browser.example.com|BROWSER_TOKEN",
      BROWSER_TOKEN: "secret"
    });
    assert.ok(configured.includes("browser_open"), "configured lane offers browser tools");
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("huggingface: whoami verify, hub search/info, chat, honest credit/auth errors", async () => {
  let mode: "ok" | "unauthorized" | "no-credits" | "rate-limited" = "ok";
  const { fetchFn, calls } = mockFetch((call) => {
    if (mode === "unauthorized") return { status: 401, json: { error: "Invalid username or password." } };
    if (mode === "rate-limited") return { status: 429, json: { error: "Too Many Requests" } };
    if (call.url === "https://huggingface.co/api/whoami-v2") {
      return {
        status: 200,
        json: {
          name: "vectolith",
          fullname: "Vectolith",
          type: "user",
          isPro: false,
          auth: { accessToken: { displayName: "blud", role: "fineGrained" } }
        }
      };
    }
    if (call.url.startsWith("https://huggingface.co/api/models?")) {
      return {
        status: 200,
        json: [
          {
            id: "meta-llama/Llama-3.1-8B-Instruct",
            author: "meta-llama",
            pipeline_tag: "text-generation",
            downloads: 123456,
            likes: 789,
            gated: "manual",
            private: false,
            lastModified: "2026-12-01T00:00:00Z",
            tags: ["license:llama3.1", "text-generation"],
            cardData: { license: "llama3.1" }
          }
        ]
      };
    }
    if (call.url.startsWith("https://huggingface.co/api/models/meta-llama/")) {
      return {
        status: 200,
        json: {
          id: "meta-llama/Llama-3.1-8B-Instruct",
          author: "meta-llama",
          pipeline_tag: "text-generation",
          downloads: 123456,
          likes: 789,
          tags: ["license:llama3.1"],
          cardData: { license: "llama3.1", language: ["en"] },
          siblings: [
            { rfilename: "config.json", size: 100 },
            { rfilename: "model.safetensors", size: 1000 }
          ],
          inferenceProviderMapping: [{ provider: "groq", status: "live", task: "conversational" }]
        }
      };
    }
    if (call.url.startsWith("https://huggingface.co/api/datasets?")) {
      return {
        status: 200,
        json: [{ id: "squad", author: "rajpurkar", downloads: 5000, likes: 100, tags: ["license:cc-by-4.0"] }]
      };
    }
    if (call.url.startsWith("https://huggingface.co/api/datasets/squad")) {
      return {
        status: 200,
        json: {
          id: "squad",
          downloads: 5000,
          likes: 100,
          cardData: { license: "cc-by-4.0", task_categories: ["question-answering"] },
          siblings: [{ rfilename: "README.md", size: 42 }]
        }
      };
    }
    if (call.url.startsWith("https://huggingface.co/api/spaces?")) {
      return {
        status: 200,
        json: [
          {
            id: "victor/whisper",
            author: "victor",
            sdk: "gradio",
            likes: 55,
            cardData: { title: "Whisper" },
            runtime: { stage: "RUNNING" }
          }
        ]
      };
    }
    if (call.url === "https://router.huggingface.co/v1/chat/completions") {
      if (mode === "no-credits") {
        return { status: 402, json: { error: { message: "You have exhausted your monthly included credits" } } };
      }
      const body = call.body as { model?: string };
      if (body.model === "nobody/not-served") {
        return { status: 404, json: { error: { message: "model not found" } } };
      }
      return {
        status: 200,
        json: {
          model: "meta-llama/Llama-3.1-8B-Instruct",
          choices: [{ message: { content: "hello from hf" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 4 }
        }
      };
    }
    return { status: 404, json: { error: "unexpected url in test: " + call.url } };
  });

  // Token shape is checked before any network call.
  assert.throws(
    () => encodeConnectorCredential("huggingface", { token: "not-a-hf-token" }),
    (error: unknown) => error instanceof ConnectorProblem && /hf_/.test(error.message)
  );
  assert.equal(encodeConnectorCredential("huggingface", { token: " hf_secret " }), "hf_secret");

  const verified = await verifyConnectorCredential("huggingface", "hf_secret", { fetchFn });
  assert.equal(verified.accountLabel, "vectolith (user)");
  assert.deepEqual(verified.scopes, ["fineGrained"]);

  const tools = registryWith(fetchFn);
  const stale: string[] = [];
  const ctx = ctxWith({ huggingface: "hf_secret" }, stale);

  const models = (await tools.call(
    "hf_search_models",
    { query: "llama", task: "text-generation", sort: "likes", limit: 5 },
    ctx
  )) as { models: Record<string, unknown>[] };
  assert.equal(models.models[0]?.id, "meta-llama/Llama-3.1-8B-Instruct");
  assert.equal(models.models[0]?.license, "llama3.1");
  assert.equal(models.models[0]?.gated, true);
  const searchCall = calls.find((call) => call.url.includes("/api/models?"));
  assert.match(searchCall?.url ?? "", /pipeline_tag=text-generation/);
  assert.match(searchCall?.url ?? "", /sort=likes/);

  const info = (await tools.call(
    "hf_model_info",
    { model: "meta-llama/Llama-3.1-8B-Instruct" },
    ctx
  )) as {
    files: { fileCount: number; totalBytes: number };
    inference: { available?: boolean; providers: { provider: string }[] };
  };
  assert.equal(info.files.fileCount, 2);
  assert.equal(info.files.totalBytes, 1100);
  assert.equal(info.inference.available, true);
  assert.equal(info.inference.providers[0]?.provider, "groq");

  const datasets = (await tools.call("hf_search_datasets", { query: "squad" }, ctx)) as {
    datasets: Record<string, unknown>[];
  };
  assert.equal(datasets.datasets[0]?.license, "cc-by-4.0");
  const dataset = (await tools.call("hf_dataset_info", { dataset: "squad" }, ctx)) as {
    card: { taskCategories: string[] };
  };
  assert.deepEqual(dataset.card.taskCategories, ["question-answering"]);

  const spaces = (await tools.call("hf_search_spaces", { query: "whisper" }, ctx)) as {
    spaces: Record<string, unknown>[];
  };
  assert.equal(spaces.spaces[0]?.title, "Whisper");
  assert.equal(spaces.spaces[0]?.stage, "RUNNING");

  const chat = (await tools.call(
    "hf_chat",
    { model: "meta-llama/Llama-3.1-8B-Instruct", prompt: "hi" },
    ctx
  )) as { reply: string; usage: { completionTokens: number } };
  assert.equal(chat.reply, "hello from hf");
  assert.equal(chat.usage.completionTokens, 4);

  // Unserved model and empty balance are distinct, honest errors.
  await assert.rejects(
    tools.call("hf_chat", { model: "nobody/not-served", prompt: "hi" }, ctx),
    (error: unknown) =>
      error instanceof ToolError && error.code === "huggingface_model_unavailable"
  );
  mode = "no-credits";
  await assert.rejects(
    tools.call("hf_chat", { model: "meta-llama/Llama-3.1-8B-Instruct", prompt: "hi" }, ctx),
    (error: unknown) => {
      assert.ok(error instanceof ToolError);
      assert.equal(error.code, "huggingface_no_credits");
      assert.match(error.message, /no monthly inference credits/);
      assert.doesNotMatch(error.message, /hf_secret/);
      return true;
    }
  );
  mode = "rate-limited";
  await assert.rejects(
    tools.call("hf_search_models", {}, ctx),
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "huggingface_rate_limited" &&
      error.retryable === true
  );

  // Auth rejection: reconnect copy, stale marking, no token leak.
  mode = "unauthorized";
  await assert.rejects(
    verifyConnectorCredential("huggingface", "hf_secret", { fetchFn }),
    (error: unknown) =>
      error instanceof ConnectorProblem &&
      error.code === "huggingface_reconnect" &&
      error.authFailure === true &&
      !/hf_secret|Invalid username/.test(error.message)
  );
  await assert.rejects(
    tools.call("hf_search_models", {}, ctx),
    (error: unknown) => error instanceof ToolError && error.code === "huggingface_reconnect"
  );
  assert.deepEqual(stale, ["huggingface"]);

  // Every request went to a fixed HF host with the bearer token.
  assert.ok(
    calls.every(
      (call) =>
        call.url.startsWith("https://huggingface.co/api/") ||
        call.url.startsWith("https://router.huggingface.co/v1/")
    )
  );
  assert.ok(calls.every((call) => call.headers.authorization === "Bearer hf_secret"));

  // Not connected: tools refuse before any request.
  const before = calls.length;
  await assert.rejects(
    tools.call("hf_search_models", {}, ctxWith({})),
    (error: unknown) =>
      error instanceof ToolError && error.code === "huggingface_not_connected"
  );
  assert.equal(calls.length, before);
});
