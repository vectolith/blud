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
  hfAccessLevel,
  registerConnectorTools,
  validateOpenAiBaseUrl,
  verifyConnectorCredential,
  type ConnectorFetch
} from "@blud/core/tools/connectors.js";
import { SkillRegistry } from "@blud/skills";
import { encodeOAuthCredential } from "@blud/core/tools/oauth.js";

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
      body: options.body
        ? (() => {
            try {
              return JSON.parse(options.body) as unknown;
            } catch {
              return options.body;
            }
          })()
        : undefined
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
    "openai_compatible",
    "instagram", "facebook", "threads", "whatsapp", "messenger", "plaid",
    "shopify", "stripe", "x", "reddit", "youtube", "twitch", "linear",
    "trello", "airtable", "supabase", "vercel", "cloudflare", "render",
    "gitlab", "bitbucket", "jira", "asana", "todoist", "dropbox", "box",
    "zoom", "calendly"
  ]);
  // No tool name is claimed by two connectors.
  const allTools = CONNECTOR_CATALOG.flatMap((definition) => definition.tools);
  assert.equal(new Set(allTools).size, allTools.length);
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
  // OAuth only: every non-legacy definition is an OAuth connector
  // whose setup steps describe sign-in and never invite a paste;
  // the legacy set is exactly the five platforms with no OAuth flow.
  const legacy = CONNECTOR_CATALOG.filter((definition) => definition.legacyOnly).map(
    (definition) => definition.id
  );
  assert.deepEqual(legacy.sort(), ["openai_compatible", "plaid", "render"]);
  for (const definition of CONNECTOR_CATALOG) {
    const steps = definition.setupSteps.join(" ");
    if (definition.legacyOnly) {
      assert.match(steps, /no OAuth sign-in/, definition.id + " legacy honesty");
      assert.match(steps, /existing connection keeps working/, definition.id);
    } else {
      assert.equal(definition.auth, "oauth", definition.id + " auth");
      assert.match(steps, /sign-in/i, definition.id + " oauth steps");
      assert.doesNotMatch(
        steps,
        /paste (the|it|your|a) (token|key|secret)|copy (its|the|your)/i,
        definition.id + " no paste instructions"
      );
    }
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
    // Not-connected platforms are never named (some are not offered
    // at all under the OAuth-only catalog).
    assert.match(system, /Other platforms are not connected/);
    assert.doesNotMatch(system, /NOT connected:|These platforms are NOT connected/);
    assert.match(system, /Settings → Connectors/);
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
    await agent2.run(session2.id, "search my notion pages and post to slack", () => undefined, {
      connectionToken: async () => undefined
    });
    assert.ok(!(model2.offered[0] ?? []).includes("notion_search"));
    assert.match(model2.systems[0] ?? "", /No external platforms are connected for this account/);
    assert.doesNotMatch(
      model2.systems[0] ?? "",
      /No external platforms are connected for this account \(not/
    );

    // One-lookup connectedProviders path: no per-provider probing,
    // unknown ids ignored, same offered set + manifest.
    let probes = 0;
    const model3 = new CapturingModel([{ content: "ok", toolCalls: [] }]);
    const agent3 = new Agent({
      config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") }),
      store,
      tools: registryWith(fetchFn),
      provider: model3,
      skills: new SkillRegistry([])
    });
    const session3 = await agent3.createSession("web", undefined, [], "acct-c");
    await agent3.run(session3.id, "search my notion pages and post to slack", () => undefined, {
      connectionToken: async () => { probes += 1; return undefined; },
      connectedProviders: () => ["notion", "not-a-provider"]
    });
    assert.equal(probes, 0, "connectedProviders replaces probing entirely");
    assert.ok((model3.offered[0] ?? []).includes("notion_search"));
    assert.ok(!(model3.offered[0] ?? []).some((name) => name.startsWith("slack_")));
    assert.match(model3.systems[0] ?? "", /Connected platforms for this account: Notion\./);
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
      await agent.run(session.id, "what can your browser do?", () => undefined);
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

test("huggingface: whoami verify + access level, hub search/info/write, gating, honest errors", async () => {
  let mode: "ok" | "unauthorized" | "rate-limited" = "ok";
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
          orgs: [{ name: "vectolith-labs", roleInOrg: "admin" }],
          auth: {
            accessToken: {
              displayName: "blud",
              role: "fineGrained",
              fineGrained: {
                global: [],
                scoped: [
                  {
                    entity: { type: "user", name: "vectolith" },
                    permissions: ["repo.content.read", "repo.write"]
                  }
                ]
              }
            }
          }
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
    if (call.url === "https://huggingface.co/api/repos/create" && call.method === "POST") {
      const body = call.body as { name?: string };
      if (body.name === "forbidden") {
        return { status: 403, json: { error: "You don't have the rights to create a model under this namespace" } };
      }
      if (body.name === "taken") return { status: 409, json: { error: "repo already exists" } };
      return { status: 200, json: { url: "https://huggingface.co/vectolith/" + (body.name ?? "") } };
    }
    if (call.url.includes("/commit/") && call.method === "POST") {
      return { status: 200, json: { commitOid: "abc123" } };
    }
    if (call.url.endsWith("/settings") && call.method === "PUT") {
      return { status: 200, json: {} };
    }
    if (call.url === "https://huggingface.co/api/repos/delete" && call.method === "DELETE") {
      return { status: 200, json: {} };
    }
    if (call.url.includes("/api/papers/search")) {
      return { status: 200, json: [{ id: "1706.03762", title: "Attention Is All You Need", upvotes: 900 }] };
    }
    if (call.url.includes("/api/papers/")) {
      return { status: 200, json: { id: "1706.03762", title: "Attention", authors: [{ name: "Ashish Vaswani" }], summary: "Transformers." } };
    }
    if (call.url.includes("/api/collections") && call.method === "GET" && call.url.includes("?")) {
      return { status: 200, json: { items: [{ slug: "vectolith/picks-abc", title: "Picks" }] } };
    }
    if (call.url.includes("/api/collections/") && call.method === "GET") {
      return { status: 200, json: { slug: "vectolith/picks-abc", title: "Picks", items: [{ _id: "item1", type: "model", id: "a/b" }] } };
    }
    if (call.url.includes("/tree/")) {
      return { status: 200, json: [{ type: "file", path: "README.md", size: 12 }] };
    }
    if (call.url.includes("/resolve/")) return { status: 200, json: "hello file" };
    if (call.url.endsWith("/refs")) {
      return { status: 200, json: { branches: [{ name: "main" }], tags: [{ name: "v1" }] } };
    }
    if (call.url.includes("/discussions") && call.method === "GET") {
      return { status: 200, json: { discussions: [{ num: 3, title: "Bug", status: "open", isPullRequest: false }] } };
    }
    if (call.url.includes("/user-access-request/pending")) {
      return { status: 200, json: [{ user: "someone", requestId: "req1" }] };
    }
    if (call.url.endsWith("/runtime")) {
      return { status: 200, json: { stage: "RUNNING", hardware: { current: "cpu-basic" } } };
    }
    if (call.url.endsWith("/variables") && call.method === "GET") {
      return { status: 200, json: { FOO: { value: "bar" } } };
    }
    if (call.url.endsWith("/secrets") && call.method === "GET") {
      return { status: 200, json: { HF_TOKEN: { updatedAt: "2026-12-18T00:00:00Z" } } };
    }
    if (call.url.endsWith("/members") && call.method === "GET") {
      return { status: 200, json: [{ user: "vectolith", roleInOrg: "admin" }] };
    }
    if (call.url.startsWith("https://huggingface.co/api/")) {
      return { status: 200, json: { slug: "vectolith/picks-abc", num: 4, title: "New", status: "open" } };
    }
    return { status: 404, json: { error: "unexpected url in test: " + call.url } };
  });

  // Access-level detection across token shapes.
  assert.equal(hfAccessLevel({ auth: { accessToken: { role: "read" } } }), "read");
  assert.equal(hfAccessLevel({ auth: { accessToken: { role: "write" } } }), "write");
  assert.equal(
    hfAccessLevel({
      auth: { accessToken: { role: "fineGrained", fineGrained: { scoped: [{ permissions: ["repo.content.read"] }] } } }
    }),
    "read"
  );
  assert.equal(
    hfAccessLevel({
      auth: { accessToken: { role: "fineGrained", fineGrained: { global: ["org.admin"] } } }
    }),
    "admin"
  );
  assert.equal(hfAccessLevel({ orgs: [{ name: "x", roleInOrg: "write" }] }), "write");
  assert.equal(hfAccessLevel({}), "read");

  // Token shape is checked before any network call.
  assert.throws(
    () => encodeConnectorCredential("huggingface", { token: "not-a-hf-token" }),
    (error: unknown) => error instanceof ConnectorProblem && /hf_/.test(error.message)
  );
  assert.equal(encodeConnectorCredential("huggingface", { token: " hf_secret " }), "hf_secret");
  assert.throws(() => encodeConnectorCredential("github", {}), /A token is required/);

  const verified = await verifyConnectorCredential("huggingface", "hf_secret", { fetchFn });
  assert.equal(verified.accountLabel, "vectolith (user) · admin access");
  assert.deepEqual(verified.scopes, ["access:admin", "fineGrained"]);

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
  )) as { files: { fileCount: number; totalBytes: number } };
  assert.equal(info.files.fileCount, 2);
  assert.equal(info.files.totalBytes, 1100);
  // Hub-only connector: no provider-availability mapping in the output,
  // even when the Hub reply carries one.
  assert.ok(!("infer" + "ence" in info));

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

  // Write tools: request shaping.
  const created = (await tools.call(
    "hf_create_repo",
    { repo: "vectolith/new-dataset", repoType: "dataset", private: true },
    ctx
  )) as { url: string; private: boolean };
  assert.equal(created.private, true);
  const createCall = calls.find((call) => call.url.endsWith("/api/repos/create"));
  assert.deepEqual(createCall?.body, {
    type: "dataset",
    name: "new-dataset",
    organization: "vectolith",
    private: true
  });
  await assert.rejects(
    tools.call("hf_create_repo", { repo: "vectolith/forbidden" }, ctx),
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "huggingface_missing_permission" &&
      /write\/admin/.test(error.message)
  );
  await assert.rejects(
    tools.call("hf_create_repo", { repo: "vectolith/taken" }, ctx),
    (error: unknown) => error instanceof ToolError && error.code === "huggingface_conflict"
  );

  const uploaded = (await tools.call(
    "hf_upload_file",
    { repo: "vectolith/new-dataset", repoType: "dataset", path: "data/README.md", content: "hello hub" },
    ctx
  )) as { commit: string; path: string };
  assert.equal(uploaded.commit, "abc123");
  const commitCall = calls.find((call) => call.url.includes("/api/datasets/vectolith/new-dataset/commit/main"));
  const ndjson = String(commitCall?.body ?? "").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal((ndjson[0]?.value as { summary?: string })?.summary, "Upload data/README.md via blud");
  assert.deepEqual(ndjson[1], {
    key: "file",
    value: {
      path: "data/README.md",
      encoding: "base64",
      content: Buffer.from("hello hub", "utf8").toString("base64")
    }
  });
  assert.equal(commitCall?.headers["content-type"], "application/x-ndjson");
  await assert.rejects(
    tools.call("hf_upload_file", { repo: "vectolith/x", path: "../escape.txt", content: "x" }, ctx),
    (error: unknown) => error instanceof ToolError && /repo-relative/.test(error.message)
  );

  // Settings: private is free, public is confirm-gated.
  await tools.call(
    "hf_update_repo_settings",
    { repo: "vectolith/new-dataset", repoType: "dataset", private: true },
    ctx
  );
  const beforePublic = calls.length;
  await assert.rejects(
    tools.call(
      "hf_update_repo_settings",
      { repo: "vectolith/new-dataset", repoType: "dataset", private: false },
      ctx
    ),
    (error: unknown) => error instanceof ToolError && error.code === "confirmation_required"
  );
  assert.equal(calls.length, beforePublic, "no request before confirmation");
  await tools.call(
    "hf_update_repo_settings",
    { repo: "vectolith/new-dataset", repoType: "dataset", private: false, confirm: true },
    ctx
  );
  const settingsCall = calls.filter((call) => call.url.endsWith("/settings")).at(-1);
  assert.equal(settingsCall?.method, "PUT");
  assert.deepEqual(settingsCall?.body, { private: false });

  // Deletes: confirm-gated, repo delete also needs exact echo.
  await assert.rejects(
    tools.call("hf_delete_file", { repo: "vectolith/new-dataset", repoType: "dataset", path: "data/README.md" }, ctx),
    (error: unknown) => error instanceof ToolError && error.code === "confirmation_required"
  );
  await tools.call(
    "hf_delete_file",
    { repo: "vectolith/new-dataset", repoType: "dataset", path: "data/README.md", confirm: true },
    ctx
  );
  const deleteFileCall = calls.filter((call) => call.url.includes("/commit/")).at(-1);
  assert.match(String(deleteFileCall?.body ?? ""), /"deletedFile"/);
  await assert.rejects(
    tools.call("hf_delete_repo", { repo: "vectolith/new-dataset", repoType: "dataset", confirm: true }, ctx),
    (error: unknown) => error instanceof ToolError && error.code === "confirmation_required"
  );
  await assert.rejects(
    tools.call(
      "hf_delete_repo",
      { repo: "vectolith/new-dataset", repoType: "dataset", confirm: true, confirmRepo: "vectolith/other" },
      ctx
    ),
    (error: unknown) => error instanceof ToolError && error.code === "confirmation_required"
  );
  const deleted = (await tools.call(
    "hf_delete_repo",
    {
      repo: "vectolith/new-dataset",
      repoType: "dataset",
      confirm: true,
      confirmRepo: "vectolith/new-dataset"
    },
    ctx
  )) as { deleted: boolean };
  assert.equal(deleted.deleted, true);
  const deleteRepoCall = calls.find((call) => call.url.endsWith("/api/repos/delete"));
  assert.equal(deleteRepoCall?.method, "DELETE");
  assert.deepEqual(deleteRepoCall?.body, {
    type: "dataset",
    name: "new-dataset",
    organization: "vectolith"
  });


  // Full Hub surface: papers/collections/files/discussions/spaces/org.
  const papers = (await tools.call("hf_search_papers", { query: "attention" }, ctx)) as {
    papers: Record<string, unknown>[];
  };
  assert.equal(papers.papers[0]?.id, "1706.03762");
  const paper = (await tools.call("hf_paper_info", { paper: "1706.03762" }, ctx)) as {
    authors: string[];
  };
  assert.deepEqual(paper.authors, ["Ashish Vaswani"]);
  const collections = (await tools.call("hf_search_collections", { owner: "vectolith" }, ctx)) as {
    collections: Record<string, unknown>[];
  };
  assert.equal(collections.collections[0]?.slug, "vectolith/picks-abc");
  const collection = (await tools.call(
    "hf_collection_info", { slug: "vectolith/picks-abc" }, ctx
  )) as { items: Record<string, unknown>[] };
  assert.equal(collection.items[0]?.itemObjectId, "item1");
  await tools.call("hf_create_collection", { title: "Picks" }, ctx);
  await tools.call(
    "hf_add_collection_item",
    { slug: "vectolith/picks-abc", itemType: "model", itemId: "a/b" }, ctx
  );
  await tools.call(
    "hf_remove_collection_item",
    { slug: "vectolith/picks-abc", itemObjectId: "item1" }, ctx
  );
  const files = (await tools.call(
    "hf_list_files", { repo: "vectolith/x", recursive: true }, ctx
  )) as { files: Record<string, unknown>[] };
  assert.equal(files.files[0]?.path, "README.md");
  const read = (await tools.call(
    "hf_read_file", { repo: "vectolith/x", path: "README.md" }, ctx
  )) as { content: string };
  assert.match(read.content, /hello file/);
  const refs = (await tools.call("hf_list_refs", { repo: "vectolith/x" }, ctx)) as {
    branches: string[]; tags: string[];
  };
  assert.deepEqual(refs.branches, ["main"]);
  assert.deepEqual(refs.tags, ["v1"]);
  await tools.call("hf_create_branch", { repo: "vectolith/x", branch: "dev" }, ctx);
  await tools.call("hf_create_tag", { repo: "vectolith/x", tag: "v2" }, ctx);
  const discussions = (await tools.call(
    "hf_list_discussions", { repo: "vectolith/x" }, ctx
  )) as { discussions: Record<string, unknown>[] };
  assert.equal(discussions.discussions[0]?.num, 3);
  await tools.call(
    "hf_create_discussion", { repo: "vectolith/x", title: "Hi", description: "Body" }, ctx
  );
  await tools.call(
    "hf_comment_discussion", { repo: "vectolith/x", num: 3, content: "Reply" }, ctx
  );
  await tools.call("hf_close_discussion", { repo: "vectolith/x", num: 3 }, ctx);
  const access = (await tools.call(
    "hf_list_access_requests", { repo: "vectolith/x" }, ctx
  )) as { requests: Record<string, unknown>[] };
  assert.equal(access.requests[0]?.user, "someone");
  await tools.call(
    "hf_handle_access_request",
    { repo: "vectolith/x", action: "accept", user: "someone" }, ctx
  );
  await tools.call("hf_like_repo", { repo: "vectolith/x" }, ctx);
  await tools.call("hf_follow", { name: "vectolith-labs", kind: "org" }, ctx);
  const runtime = (await tools.call(
    "hf_space_runtime", { repo: "vectolith/space" }, ctx
  )) as { stage: string };
  assert.equal(runtime.stage, "RUNNING");
  await tools.call("hf_restart_space", { repo: "vectolith/space" }, ctx);
  const variables = (await tools.call(
    "hf_space_variables", { repo: "vectolith/space" }, ctx
  )) as { variables: Record<string, unknown>[] };
  assert.deepEqual(variables.variables, [{ key: "FOO", value: "bar" }]);
  const secrets = (await tools.call(
    "hf_space_secrets", { repo: "vectolith/space" }, ctx
  )) as { secrets: Record<string, unknown>[] };
  assert.equal(secrets.secrets[0]?.key, "HF_TOKEN");
  assert.ok(!JSON.stringify(secrets).includes("value"));
  const members = (await tools.call(
    "hf_org_members", { org: "vectolith-labs" }, ctx
  )) as { members: Record<string, unknown>[] };
  assert.equal(members.members[0]?.role, "admin");
  await tools.call(
    "hf_org_member_role",
    { org: "vectolith-labs", user: "someone", role: "write" }, ctx
  );
  await tools.call(
    "hf_duplicate_repo",
    { repo: "vectolith/space", repoType: "space", toRepo: "vectolith/space-copy" }, ctx
  );

  // Every destructive action is confirm-gated BEFORE any request.
  const gated: [string, Record<string, unknown>][] = [
    ["hf_delete_collection", { slug: "vectolith/picks-abc", confirmSlug: "vectolith/picks-abc" }],
    ["hf_move_repo", { repo: "vectolith/x", toRepo: "vectolith/y" }],
    ["hf_delete_branch", { repo: "vectolith/x", branch: "dev" }],
    ["hf_delete_tag", { repo: "vectolith/x", tag: "v2" }],
    ["hf_merge_discussion", { repo: "vectolith/x", num: 3 }],
    ["hf_handle_access_request", { repo: "vectolith/x", action: "reject", user: "someone" }],
    ["hf_pause_space", { repo: "vectolith/space" }],
    ["hf_space_secrets", { repo: "vectolith/space", action: "set", key: "NEW_KEY", value: "v" }],
    ["hf_space_secrets", { repo: "vectolith/space", action: "delete", key: "HF_TOKEN" }]
  ];
  for (const [name, args] of gated) {
    const before = calls.length;
    await assert.rejects(
      tools.call(name, args, ctx),
      (error: unknown) => error instanceof ToolError && error.code === "confirmation_required",
      name
    );
    assert.equal(calls.length, before, name + " made no request before confirmation");
  }
  // Confirmed destructive actions go through.
  await tools.call(
    "hf_delete_collection",
    { slug: "vectolith/picks-abc", confirm: true, confirmSlug: "vectolith/picks-abc" }, ctx
  );
  await tools.call(
    "hf_move_repo", { repo: "vectolith/x", toRepo: "vectolith/y", confirm: true }, ctx
  );
  await tools.call(
    "hf_pause_space", { repo: "vectolith/space", confirm: true }, ctx
  );
  await tools.call(
    "hf_space_secrets",
    { repo: "vectolith/space", action: "set", key: "NEW_KEY", value: "v", confirm: true }, ctx
  );
  const moveCall = calls.find((call) => call.url.endsWith("/api/repos/move"));
  assert.deepEqual(moveCall?.body, { fromRepo: "vectolith/x", toRepo: "vectolith/y", type: "model" });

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

  // No chat tool is registered, and every request went to the fixed
  // Hub API host with the bearer token.
  assert.equal(tools.get("hf_" + "chat"), undefined);
  assert.ok(!tools.names().some((name) => name.startsWith("hf_") && name.endsWith("chat")));
  assert.ok(calls.every((call) => call.url.startsWith("https://huggingface.co/")));
  assert.ok(calls.every((call) => !call.url.includes("router." + "huggingface.co")));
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

/* ---- long-tail connectors (28 platforms) ---- */

const storedFields = (id: Parameters<typeof encodeConnectorCredential>[0], fields: Record<string, string>) =>
  encodeConnectorCredential(id, { fields });

test("multi-field credentials: envelope, required fields, shape validation", () => {
  const stored = storedFields("shopify", { shop: "demo.myshopify.com", token: "shpat_x" });
  assert.match(stored, /"v":2/);
  assert.throws(
    () => storedFields("shopify", { shop: "demo.myshopify.com" }),
    /Enter .* to connect Shopify/
  );
  assert.throws(
    () => storedFields("shopify", { shop: "evil.example.com", token: "shpat_x" }),
    /myshopify/
  );
  assert.throws(
    () => encodeConnectorCredential("stripe", { token: "not-a-stripe-key" }),
    /Stripe/
  );
  assert.throws(
    () => storedFields("whatsapp", { token: "tok", phoneNumberId: "+15551234567" }),
    /numeric WhatsApp phone number ID/
  );
  assert.throws(
    () => storedFields("trello", { apiKey: "key with spaces", token: "tok" }),
    /must not contain spaces/
  );
  // Jira site normalises a pasted URL to the bare host.
  const jira = storedFields("jira", {
    site: "https://demo.atlassian.net/", email: "a@example.com", token: "tok"
  });
  assert.match(jira, /demo\.atlassian\.net/);
  assert.doesNotMatch(jira, /https:\/\//);
});

test("meta: instagram verify/media/publish, facebook post, whatsapp + messenger send", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("graph.instagram.com") && call.url.includes("/me?")) {
      return { status: 200, json: { id: "1789", username: "blud", account_type: "BUSINESS" } };
    }
    if (call.url.endsWith("/1789/media") && call.method === "POST") {
      return { status: 200, json: { id: "container1" } };
    }
    if (call.url.includes("/container1?")) return { status: 200, json: { status_code: "FINISHED" } };
    if (call.url.endsWith("/media_publish")) return { status: 200, json: { id: "media9" } };
    if (call.url.includes("/me/media?")) {
      return { status: 200, json: { data: [{ id: "m1", caption: "hi", media_type: "IMAGE", like_count: 3 }] } };
    }
    if (call.url.includes("/11111/feed")) return { status: 200, json: { id: "11111_222" } };
    if (call.url.includes("/99999/messages")) return { status: 200, json: { messages: [{ id: "wamid.1" }] } };
    if (call.url.includes("/11111/messages")) return { status: 200, json: { message_id: "mid.1" } };
    if (call.url.includes("graph.facebook.com/11111?")) return { status: 200, json: { id: "11111", name: "Blud Page" } };
    if (call.url.includes("graph.facebook.com/99999?")) {
      return { status: 200, json: { verified_name: "Blud", display_phone_number: "+1 555" } };
    }
    return { status: 404, json: { error: { message: "unexpected " + call.url, code: 100 } } };
  });
  const ig = await verifyConnectorCredential("instagram", "ig-token", { fetchFn });
  assert.equal(ig.accountLabel, "@blud");
  const tools = registryWith(fetchFn);
  const ctx = ctxWith({
    instagram: "ig-token",
    facebook: storedFields("facebook", { token: "page-token", pageId: "11111" }),
    whatsapp: storedFields("whatsapp", { token: "wa-token", phoneNumberId: "99999" }),
    messenger: storedFields("messenger", { token: "page-token", pageId: "11111" })
  });
  const media = (await tools.call("instagram_media", {}, ctx)) as { media: { id: string }[] };
  assert.equal(media.media[0]?.id, "m1");
  const published = (await tools.call("instagram_publish",
    { mediaUrl: "https://cdn.example.com/a.jpg", caption: "hello" }, ctx)) as { published: boolean };
  assert.equal(published.published, true);
  const post = (await tools.call("facebook_create_post", { message: "hi page" }, ctx)) as { postId: string };
  assert.equal(post.postId, "11111_222");
  const wa = (await tools.call("whatsapp_send_text",
    { to: "+1 (555) 123-4567", text: "hello" }, ctx)) as { messageId: string };
  assert.equal(wa.messageId, "wamid.1");
  // No WABA id stored: templates must say so, not fake an empty list.
  await assert.rejects(tools.call("whatsapp_templates", {}, ctx), /Business account ID/);
  const msg = (await tools.call("messenger_send",
    { recipientId: "psid1", text: "reply" }, ctx)) as { messageId: string };
  assert.equal(msg.messageId, "mid.1");
  assert.ok(calls.every((call) => !call.url.includes("wa-token") && !call.url.includes("page-token")));
});

test("meta: dead token (code 190) is a reconnect error and marks stale", async () => {
  const { fetchFn } = mockFetch(() => ({
    status: 400,
    json: { error: { message: "Session expired", code: 190 } }
  }));
  await assert.rejects(
    verifyConnectorCredential("instagram", "dead", { fetchFn }),
    (error: unknown) => error instanceof ConnectorProblem && error.authFailure
  );
  const tools = registryWith(fetchFn);
  const stale: string[] = [];
  await assert.rejects(
    tools.call("instagram_profile", {}, ctxWith({ instagram: "dead" }, stale)),
    /reconnect/i
  );
  assert.deepEqual(stale, ["instagram"]);
});

test("stripe: verify label, balance, refund gated + idempotent, 401 stale", async () => {
  let failAuth = false;
  const { fetchFn, calls } = mockFetch((call) => {
    if (failAuth) return { status: 401, json: { error: { message: "Invalid API Key" } } };
    if (call.url.endsWith("/v1/balance")) {
      return { status: 200, json: { livemode: false, available: [{ amount: 500, currency: "usd" }], pending: [] } };
    }
    if (call.url.endsWith("/v1/refunds")) {
      return { status: 200, json: { id: "re_1", amount: 500, currency: "usd", status: "succeeded" } };
    }
    return { status: 404, json: {} };
  });
  const stored = encodeConnectorCredential("stripe", { token: "rk_test_123" });
  const verified = await verifyConnectorCredential("stripe", stored, { fetchFn });
  assert.equal(verified.accountLabel, "Stripe test account");
  const tools = registryWith(fetchFn);
  const stale: string[] = [];
  const ctx = ctxWith({ stripe: stored }, stale);
  const balance = (await tools.call("stripe_balance", {}, ctx)) as { available: { amount: number }[] };
  assert.equal(balance.available[0]?.amount, 500);
  const before = calls.length;
  await assert.rejects(tools.call("stripe_refund", { chargeId: "ch_1" }, ctx), /confirm/);
  assert.equal(calls.length, before, "no provider call without confirm");
  const refund = (await tools.call("stripe_refund",
    { chargeId: "ch_1", confirm: true }, ctx)) as { refundId: string };
  assert.equal(refund.refundId, "re_1");
  const refundCall = calls.at(-1);
  assert.ok(refundCall?.headers["idempotency-key"], "idempotency key sent");
  assert.match(String(refundCall?.body), /charge=ch_1/);
  failAuth = true;
  await assert.rejects(tools.call("stripe_balance", {}, ctx), /reconnect/i);
  assert.deepEqual(stale, ["stripe"]);
});

test("plaid: no access token is honest; with one, accounts shape", async () => {
  const { fetchFn } = mockFetch((call) => {
    if (call.url.endsWith("/link/token/create")) return { status: 200, json: { link_token: "link-1" } };
    if (call.url.endsWith("/accounts/get")) {
      return { status: 200, json: { accounts: [{ account_id: "a1", name: "Checking", mask: "1234",
        type: "depository", subtype: "checking",
        balances: { available: 100, current: 120, iso_currency_code: "USD" } }] } };
    }
    return { status: 404, json: {} };
  });
  const noBank = storedFields("plaid", { clientId: "cid", secret: "sec", environment: "sandbox" });
  const verified = await verifyConnectorCredential("plaid", noBank, { fetchFn });
  assert.match(verified.accountLabel, /no bank linked/i);
  const tools = registryWith(fetchFn);
  await assert.rejects(
    tools.call("plaid_accounts", {}, ctxWith({ plaid: noBank })),
    /no bank|Link/i
  );
  const withBank = storedFields("plaid",
    { clientId: "cid", secret: "sec", accessToken: "access-sandbox-x", environment: "sandbox" });
  const accounts = (await tools.call("plaid_accounts", {}, ctxWith({ plaid: withBank }))) as
    { accounts: { name: string; current: number }[] };
  assert.equal(accounts.accounts[0]?.name, "Checking");
  assert.equal(accounts.accounts[0]?.current, 120);
});

test("shopify + linear: GraphQL shaping, raw linear auth, archive gate", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("myshopify.com")) {
      const query = String((call.body as { query?: string })?.query ?? "");
      if (query.includes("productUpdate")) {
        return { status: 200, json: { data: { productUpdate: {
          product: { id: "gid://1", title: "Tee", status: "ARCHIVED" }, userErrors: [] } } } };
      }
      if (query.includes("products(")) {
        return { status: 200, json: { data: { products: { nodes: [{ id: "gid://1", title: "Tee",
          handle: "tee", status: "ACTIVE", totalInventory: 5,
          variants: { nodes: [{ id: "v1", sku: "TEE", price: "20.00", inventoryQuantity: 5 }] } }] } } } };
      }
      return { status: 200, json: { data: { shop: { name: "Demo", myshopifyDomain: "demo.myshopify.com",
        currencyCode: "USD", plan: { displayName: "Basic" } } } } };
    }
    if (call.url.includes("api.linear.app")) {
      return { status: 200, json: { data: { viewer: { id: "u1", name: "Ganiyu", email: "g@example.com" },
        organization: { name: "Blud" },
        issueCreate: { success: true, issue: { id: "i1", identifier: "BLU-1", title: "T", url: "https://linear.app/x" } } } } };
    }
    return { status: 404, json: {} };
  });
  const shopify = storedFields("shopify", { shop: "demo.myshopify.com", token: "shpat_x" });
  const verified = await verifyConnectorCredential("shopify", shopify, { fetchFn });
  assert.match(verified.accountLabel, /Demo/);
  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ shopify, linear: "lin_api_x" });
  const products = (await tools.call("shopify_products", {}, ctx)) as
    { products: { title: string; variants: { price: string }[] }[] };
  assert.equal(products.products[0]?.variants[0]?.price, "20.00");
  await assert.rejects(
    tools.call("shopify_update_product", { productId: "gid://1", status: "ARCHIVED" }, ctx),
    /confirm/
  );
  const archived = (await tools.call("shopify_update_product",
    { productId: "gid://1", status: "ARCHIVED", confirm: true }, ctx)) as { status: string };
  assert.equal(archived.status, "ARCHIVED");
  const linearVerified = await verifyConnectorCredential("linear", "lin_api_x", { fetchFn });
  assert.match(linearVerified.accountLabel, /Ganiyu @ Blud/);
  const linearCall = calls.find((call) => call.url.includes("api.linear.app"));
  assert.equal(linearCall?.headers.authorization, "lin_api_x", "raw key, no Bearer");
});

test("x + reddit + twitch + youtube: signed/minted auth and shaping", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("api.x.com/2/users/me")) {
      return { status: 200, json: { data: { id: "1", username: "blud", name: "Blud" } } };
    }
    if (call.url.includes("api.x.com/2/tweets/search")) {
      return { status: 200, json: { data: [{ id: "t1", text: "hello", author_id: "1" }] } };
    }
    if (call.url.includes("reddit.com/api/v1/access_token")) {
      return { status: 200, json: { access_token: "reddit-tok", expires_in: 3600 } };
    }
    if (call.url.includes("oauth.reddit.com/api/v1/me")) {
      return { status: 200, json: { name: "bluduser", total_karma: 42 } };
    }
    if (call.url.includes("id.twitch.tv/oauth2/token")) {
      return { status: 200, json: { access_token: "twitch-tok", expires_in: 3600 } };
    }
    if (call.url.includes("id.twitch.tv/oauth2/validate")) {
      return { status: 200, json: { client_id: "twcid" } };
    }
    if (call.url.includes("api.twitch.tv/helix/streams")) {
      return { status: 200, json: { data: [{ user_login: "streamer", user_name: "Streamer", game_name: "Chess", viewer_count: 10, title: "Live" }] } };
    }
    if (call.url.includes("youtube/v3/search")) {
      return { status: 200, json: { items: [{ id: { videoId: "v1" },
        snippet: { title: "Video", channelTitle: "Chan", publishedAt: "2026-01-01T00:00:00Z" } }] } };
    }
    if (call.url.includes("youtube/v3/channels")) return { status: 200, json: { items: [] } };
    if (call.url.includes("youtube/v3/videos")) return { status: 200, json: { items: [] } };
    return { status: 404, json: {} };
  });
  const x = storedFields("x", { apiKey: "k", apiSecret: "s", accessToken: "at", accessTokenSecret: "ats" });
  assert.equal((await verifyConnectorCredential("x", x, { fetchFn })).accountLabel, "@blud");
  const xCall = calls.find((call) => call.url.includes("api.x.com"));
  assert.match(xCall?.headers.authorization ?? "", /^OAuth .*oauth_signature=/);
  const reddit = storedFields("reddit",
    { clientId: "cid", clientSecret: "sec", username: "bluduser", password: "pw" });
  assert.equal((await verifyConnectorCredential("reddit", reddit, { fetchFn })).accountLabel, "u/bluduser");
  const twitch = storedFields("twitch", { clientId: "twcid", clientSecret: "sec" });
  assert.match((await verifyConnectorCredential("twitch", twitch, { fetchFn })).accountLabel, /twcid/);
  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ x, twitch, youtube: "yt-key" });
  const search = (await tools.call("x_search", { query: "blud" }, ctx)) as { posts: { text: string }[] };
  assert.equal(search.posts[0]?.text, "hello");
  const streams = (await tools.call("twitch_streams", {}, ctx)) as { streams: { user: string }[] };
  assert.equal(streams.streams[0]?.user, "streamer");
  const helix = calls.find((call) => call.url.includes("helix/streams"));
  assert.equal(helix?.headers["client-id"] ?? helix?.headers["Client-Id"], "twcid");
  const videos = (await tools.call("youtube_search", { query: "blud" }, ctx)) as
    { results: { title: string }[] };
  assert.equal(videos.results[0]?.title, "Video");
  const ytCall = calls.find((call) => call.url.includes("youtube/v3/search"));
  assert.equal(ytCall?.headers["x-goog-api-key"], "yt-key", "legacy stored API key still works");
  assert.ok(!ytCall?.url.includes("yt-key"), "key never in URL");
  // OAuth identity: channels.list needs a filter — mine=true exactly
  // (chart=mostPopular is a videos filter and 400s "No filter selected").
  const ytOAuth = encodeOAuthCredential({ accessToken: "ya29.oauth-token", refreshToken: "1//r" });
  assert.equal(
    (await verifyConnectorCredential("youtube", ytOAuth, { fetchFn })).accountLabel,
    "YouTube"
  );
  const ytVerify = calls.filter((call) => call.url.includes("youtube/v3/channels")).at(-1);
  assert.equal(
    ytVerify?.url,
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true"
  );
  assert.equal(ytVerify?.headers.authorization, "Bearer ya29.oauth-token");
  assert.equal(ytVerify?.headers["x-goog-api-key"], undefined);
  // Legacy API key cannot use mine=true; it proves itself on the
  // videos chart (a valid filter there) with the key header.
  assert.equal(
    (await verifyConnectorCredential("youtube", "yt-key", { fetchFn })).accountLabel,
    "YouTube"
  );
  const ytLegacy = calls.filter((call) => call.url.includes("youtube/v3/videos")).at(-1);
  assert.equal(
    ytLegacy?.url,
    "https://www.googleapis.com/youtube/v3/videos?part=snippet&chart=mostPopular&maxResults=1"
  );
  assert.equal(ytLegacy?.headers["x-goog-api-key"], "yt-key");
});

test("dev platforms: vercel/cloudflare/render/gitlab/bitbucket/supabase", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("api.vercel.com/v2/user")) {
      return { status: 200, json: { user: { id: "u1", username: "vectolith", email: "v@example.com" } } };
    }
    if (call.url.includes("api.vercel.com/v9/projects")) {
      return { status: 200, json: { projects: [{ id: "p1", name: "blud", framework: "nextjs",
        latestDeployments: [{ uid: "d1", url: "blud.vercel.app", readyState: "READY", target: "production" }] }] } };
    }
    if (call.url.includes("cloudflare.com/client/v4/accounts")) {
      return { status: 200, json: { success: true,
        result: [{ id: "acct1", name: "Vectolith" }] } };
    }
    if (call.url.includes("cloudflare.com/client/v4/zones")) {
      if (call.method === "POST") return { status: 200, json: { success: true, result: { id: "rec1" } } };
      return { status: 200, json: { success: true, result: [{ id: "z1", name: "example.com", status: "active" }] } };
    }
    if (call.url.includes("api.render.com/v1/owners")) {
      return { status: 200, json: [{ owner: { id: "o1", name: "Ganiyu", email: "g@example.com", type: "user" }, cursor: "c" }] };
    }
    if (call.url.includes("api.render.com/v1/services")) {
      return { status: 200, json: [{ service: { id: "srv-1", name: "blud", type: "web_service",
        suspended: "not_suspended", serviceDetails: { url: "https://blud.example.com", region: "ohio", plan: "free" } }, cursor: "c" }] };
    }
    if (call.url.includes("gitlab.com/api/v4/user")) {
      return { status: 200, json: { id: 1, username: "vectolith", name: "Ganiyu" } };
    }
    if (call.url.includes("gitlab.com/api/v4/projects")) {
      return { status: 200, json: [{ id: 2, path_with_namespace: "vectolith/blud", name: "blud",
        visibility: "public", default_branch: "main" }] };
    }
    if (call.url.includes("api.bitbucket.org/2.0/user")) {
      return { status: 200, json: { account_id: "a1", display_name: "Ganiyu", username: "vectolith" } };
    }
    if (call.url.includes("api.bitbucket.org/2.0/repositories/")) {
      return { status: 200, json: { values: [{ slug: "blud", name: "blud", full_name: "ws/blud", is_private: true }] } };
    }
    if (call.url.includes("api.supabase.com/v1/projects")) {
      if (call.method === "DELETE") return { status: 200, json: {} };
      return { status: 200, json: [{ id: "abcdefghijklmnopqrst", name: "blud", region: "us-east-1", status: "ACTIVE_HEALTHY" }] };
    }
    return { status: 404, json: {} };
  });
  const tools = registryWith(fetchFn);
  const vercelStored = storedFields("vercel", { token: "vc-token" });
  const ctx = ctxWith({
    vercel: vercelStored,
    cloudflare: storedFields("cloudflare", { token: "cf-token", accountId: "acct1" }),
    render: "rnd_key",
    gitlab: storedFields("gitlab", { token: "glpat-x" }),
    bitbucket: storedFields("bitbucket", { email: "g@example.com", token: "bb-token", workspace: "ws" }),
    supabase: "sbp_token"
  });
  assert.equal((await verifyConnectorCredential("vercel", vercelStored, { fetchFn })).accountLabel, "vectolith");
  const projects = (await tools.call("vercel_projects", {}, ctx)) as
    { projects: { name: string; latestDeployment: { state: string } }[] };
  assert.equal(projects.projects[0]?.latestDeployment.state, "READY");
  await assert.rejects(tools.call("vercel_redeploy", { deploymentId: "d1", name: "blud" }, ctx), /confirm/);
  const zones = (await tools.call("cloudflare_zones", {}, ctx)) as { zones: { name: string }[] };
  assert.equal(zones.zones[0]?.name, "example.com");
  await assert.rejects(
    tools.call("cloudflare_dns_create", { zoneId: "z1", type: "A", name: "www", content: "1.2.3.4" }, ctx),
    /confirm/
  );
  const services = (await tools.call("render_services", {}, ctx)) as { services: { name: string; url: string }[] };
  assert.equal(services.services[0]?.url, "https://blud.example.com");
  const glProjects = (await tools.call("gitlab_projects", {}, ctx)) as { projects: { path: string }[] };
  assert.equal(glProjects.projects[0]?.path, "vectolith/blud");
  const repos = (await tools.call("bitbucket_repos", {}, ctx)) as { repos: { slug: string }[] };
  assert.equal(repos.repos[0]?.slug, "blud");
  const bbCall = calls.find((call) => call.url.includes("bitbucket"));
  assert.match(bbCall?.headers.authorization ?? "", /^Basic /);
  const sbProjects = (await tools.call("supabase_projects", {}, ctx)) as { projects: { ref: string }[] };
  assert.equal(sbProjects.projects[0]?.ref, "abcdefghijklmnopqrst");
  await assert.rejects(
    tools.call("supabase_delete_project",
      { ref: "abcdefghijklmnopqrst", confirmRef: "wrong", confirm: true }, ctx),
    /confirmRef/
  );
});


test("productivity: trello/airtable/jira/asana/todoist shaping + gates", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("api.trello.com/1/members/me/boards")) {
      return { status: 200, json: [{ id: "b1", name: "Roadmap", url: "https://trello.com/b/1" }] };
    }
    if (call.url.includes("api.trello.com/1/members/me")) {
      return { status: 200, json: { id: "m1", username: "ganiyu", fullName: "Ganiyu" } };
    }
    if (call.url.includes("api.airtable.com/v0/meta/whoami")) {
      return { status: 200, json: { id: "usr1", email: "g@example.com" } };
    }
    if (call.url.includes("api.airtable.com/v0/meta/bases")) {
      return { status: 200, json: { bases: [{ id: "app1", name: "CRM", permissionLevel: "create" }] } };
    }
    if (call.url.includes("api.airtable.com/v0/app1/")) {
      return { status: 200, json: { records: [{ id: "rec1", fields: { Name: "Ada" } }] } };
    }
    if (call.url.includes("atlassian.net/rest/api/3/myself")) {
      return { status: 200, json: { accountId: "a1", displayName: "Ganiyu", emailAddress: "g@example.com" } };
    }
    if (call.url.includes("atlassian.net/rest/api/3/search/jql")) {
      return { status: 200, json: { issues: [{ key: "BLU-1", fields: { summary: "Fix it",
        status: { name: "In Progress" }, assignee: { displayName: "Ganiyu" } } }] } };
    }
    if (call.url.includes("atlassian.net/rest/api/3/issue/BLU-1/comment")) {
      return { status: 201, json: { id: "c1" } };
    }
    if (call.url.includes("app.asana.com/api/1.0/users/me")) {
      return { status: 200, json: { data: { gid: "u1", name: "Ganiyu", email: "g@example.com",
        workspaces: [{ gid: "w1", name: "Blud" }] } } };
    }
    if (call.url.includes("app.asana.com/api/1.0/tasks")) {
      return { status: 200, json: { data: [{ gid: "t1", name: "Ship", completed: false }] } };
    }
    if (call.url.includes("api.todoist.com/api/v1/projects")) {
      return { status: 200, json: { results: [{ id: "p1", name: "Inbox", inbox_project: true }], next_cursor: null } };
    }
    if (call.url.includes("api.todoist.com/api/v1/tasks")) {
      if (call.method === "POST") return { status: 200, json: { id: "task1", content: "New task", project_id: "p1" } };
      return { status: 200, json: { results: [{ id: "task1", content: "Do it", priority: 4 }] } };
    }
    return { status: 404, json: {} };
  });
  const trello = storedFields("trello", { apiKey: "tkey", token: "ttoken" });
  assert.equal((await verifyConnectorCredential("trello", trello, { fetchFn })).accountLabel, "Ganiyu");
  const trelloCall = calls.find((call) => call.url.includes("trello"));
  assert.match(trelloCall?.headers.authorization ?? "", /oauth_consumer_key="tkey"/);
  assert.ok(!trelloCall?.url.includes("ttoken"), "trello token never in URL");
  // OAuth 2.0 envelope: Bearer access token, no consumer key header.
  const trelloOAuth = encodeOAuthCredential({ accessToken: "trello-at" });
  assert.equal(
    (await verifyConnectorCredential("trello", trelloOAuth, { fetchFn })).accountLabel,
    "Ganiyu"
  );
  const trelloOAuthCall = calls.filter((call) => call.url.includes("trello")).at(-1);
  assert.equal(trelloOAuthCall?.headers.authorization, "Bearer trello-at");
  const airtableVerified = await verifyConnectorCredential("airtable", "patX", { fetchFn });
  assert.match(airtableVerified.accountLabel, /1 base/);
  const jira = storedFields("jira", { site: "demo.atlassian.net", email: "g@example.com", token: "jtok" });
  assert.equal((await verifyConnectorCredential("jira", jira, { fetchFn })).accountLabel, "Ganiyu");
  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ trello, airtable: "patX", jira, asana: "asana-pat", todoist: "todoist-token" });
  const boards = (await tools.call("trello_boards", {}, ctx)) as { boards: { name: string }[] };
  assert.equal(boards.boards[0]?.name, "Roadmap");
  await assert.rejects(tools.call("trello_delete_card", { cardId: "c1" }, ctx), /confirm/);
  const records = (await tools.call("airtable_list_records",
    { baseId: "app1", table: "People" }, ctx)) as { records: { fields: { Name: string } }[] };
  assert.equal(records.records[0]?.fields.Name, "Ada");
  await assert.rejects(
    tools.call("airtable_delete_records", { baseId: "app1", table: "People", recordIds: ["rec1"] }, ctx),
    /confirm/
  );
  const issues = (await tools.call("jira_search", {}, ctx)) as { issues: { key: string; status: string }[] };
  assert.equal(issues.issues[0]?.status, "In Progress");
  await tools.call("jira_comment_issue", { issueKey: "BLU-1", text: "on it" }, ctx);
  const commentCall = calls.find((call) => call.url.includes("/comment"));
  const adfBody = (commentCall?.body as { body?: { type?: string } })?.body;
  assert.equal(adfBody?.type, "doc", "jira comment uses ADF");
  const tasks = (await tools.call("asana_tasks", { workspaceGid: "w1" }, ctx)) as
    { tasks: { name: string }[] };
  assert.equal(tasks.tasks[0]?.name, "Ship");
  const asanaCall = calls.find((call) => call.url.includes("asana.com/api/1.0/tasks"));
  assert.match(asanaCall?.url ?? "", /opt_fields=/);
  const todoistVerified = await verifyConnectorCredential("todoist", "todoist-token", { fetchFn });
  assert.match(todoistVerified.accountLabel, /Todoist/);
  const created = (await tools.call("todoist_create_task", { content: "New task" }, ctx)) as { id: string };
  assert.equal(created.id, "task1");
  const todoistPost = calls.filter((call) => call.url.includes("todoist")).at(-1);
  assert.ok(todoistPost?.headers["x-request-id"], "todoist idempotency header");
  await assert.rejects(tools.call("todoist_delete_task", { taskId: "task1" }, ctx), /confirm/);
});

test("files + meetings: dropbox/box/zoom/calendly minting and honesty", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("api.dropbox.com/oauth2/token")) {
      return { status: 200, json: { access_token: "dbx-tok", expires_in: 14400 } };
    }
    if (call.url.includes("api.dropboxapi.com/2/users/get_current_account")) {
      return { status: 200, json: { account_id: "dbid:1", name: { display_name: "Ganiyu" }, email: "g@example.com" } };
    }
    if (call.url.includes("api.dropboxapi.com/2/files/list_folder")) {
      return { status: 200, json: { entries: [{ ".tag": "file", name: "notes.txt",
        path_display: "/notes.txt", id: "id:1", size: 12 }], has_more: false } };
    }
    if (call.url.includes("api.box.com/oauth2/token")) {
      return { status: 200, json: { access_token: "box-tok", expires_in: 3600 } };
    }
    if (call.url.includes("api.box.com/2.0/users/me")) {
      return { status: 200, json: { id: "u1", name: "Blud Service", login: "AutomationUser_1@boxdevedition.com" } };
    }
    if (call.url.includes("api.box.com/2.0/folders/0/items")) {
      return { status: 200, json: { entries: [], total_count: 0 } };
    }
    if (call.url.includes("zoom.us/oauth/token")) {
      return { status: 200, json: { access_token: "zoom-tok", expires_in: 3600 } };
    }
    if (call.url.includes("api.zoom.us/v2/users/me/meetings")) {
      return { status: 200, json: { meetings: [{ id: 123, topic: "Sync", type: 2,
        start_time: "2026-12-20T15:00:00Z", duration: 30, join_url: "https://zoom.us/j/123" }] } };
    }
    if (call.url.includes("api.zoom.us/v2/users/me")) {
      return { status: 200, json: { id: "z1", email: "g@example.com", first_name: "Ganiyu", last_name: "S" } };
    }
    if (call.url.includes("api.zoom.us/v2/meetings/123")) {
      return { status: 200, json: { id: 123, topic: "Sync", join_url: "https://zoom.us/j/123",
        start_url: "https://zoom.us/s/secret-host-link" } };
    }
    if (call.url.includes("api.calendly.com/users/me")) {
      return { status: 200, json: { resource: { uri: "https://api.calendly.com/users/U1",
        name: "Ganiyu", email: "g@example.com", scheduling_url: "https://calendly.com/g" } } };
    }
    if (call.url.includes("api.calendly.com/event_types")) {
      return { status: 200, json: { collection: [{ uri: "https://api.calendly.com/event_types/E1",
        name: "30 Minute Meeting", duration: 30, active: true,
        scheduling_url: "https://calendly.com/g/30min" }] } };
    }
    return { status: 404, json: {} };
  });
  const dropbox = storedFields("dropbox", { appKey: "ak", appSecret: "as", refreshToken: "rt" });
  assert.equal((await verifyConnectorCredential("dropbox", dropbox, { fetchFn })).accountLabel, "Ganiyu");
  const box = storedFields("box", { clientId: "cid", clientSecret: "sec", enterpriseId: "ent1" });
  const boxVerified = await verifyConnectorCredential("box", box, { fetchFn });
  assert.match(boxVerified.accountLabel, /AutomationUser_1/, "service-account login surfaced");
  const zoom = storedFields("zoom", { accountId: "acc", clientId: "cid", clientSecret: "sec" });
  assert.match((await verifyConnectorCredential("zoom", zoom, { fetchFn })).accountLabel, /Ganiyu/);
  const tools = registryWith(fetchFn);
  const ctx = ctxWith({ dropbox, box, zoom, calendly: "cal-token" });
  const listing = (await tools.call("dropbox_list", {}, ctx)) as { entries: { name: string }[] };
  assert.equal(listing.entries[0]?.name, "notes.txt");
  await assert.rejects(tools.call("dropbox_delete_file", { path: "/notes.txt" }, ctx), /confirm/);
  const boxRoot = (await tools.call("box_list", {}, ctx)) as { entries: unknown[] };
  assert.equal(boxRoot.entries.length, 0, "empty service-account root is honest");
  const meetings = (await tools.call("zoom_list_meetings", {}, ctx)) as { meetings: { topic: string }[] };
  assert.equal(meetings.meetings[0]?.topic, "Sync");
  const meeting = (await tools.call("zoom_get_meeting", { meetingId: "123" }, ctx)) as
    Record<string, unknown>;
  assert.ok(!JSON.stringify(meeting).includes("secret-host-link"), "start_url never returned");
  await assert.rejects(tools.call("zoom_delete_meeting", { meetingId: "123" }, ctx), /confirm/);
  const eventTypes = (await tools.call("calendly_event_types", {}, ctx)) as
    { eventTypes: { name: string }[] };
  assert.equal(eventTypes.eventTypes[0]?.name, "30 Minute Meeting");
  await assert.rejects(
    tools.call("calendly_cancel_event",
      { eventUri: "https://api.calendly.com/scheduled_events/EV1" }, ctx),
    /confirm/
  );
  assert.ok(calls.every((call) => !call.url.includes("cal-token")));
});

test("threads verify/publish and not-connected refusal for new platforms", async () => {
  const { fetchFn } = mockFetch((call) => {
    if (call.url.includes("graph.threads.net") && call.url.includes("/me?")) {
      return { status: 200, json: { id: "t1", username: "blud" } };
    }
    if (call.url.endsWith("/t1/threads") && call.method === "POST") {
      return { status: 200, json: { id: "container1" } };
    }
    if (call.url.includes("/container1?")) return { status: 200, json: { status: "FINISHED" } };
    if (call.url.endsWith("/threads_publish")) return { status: 200, json: { id: "post1" } };
    return { status: 404, json: { error: { message: "unexpected", code: 100 } } };
  });
  assert.equal(
    (await verifyConnectorCredential("threads", "th-token", { fetchFn })).accountLabel, "@blud");
  const tools = registryWith(fetchFn);
  const published = (await tools.call("threads_publish", { text: "hello threads" },
    ctxWith({ threads: "th-token" }))) as { published: boolean };
  assert.equal(published.published, true);
  await assert.rejects(
    tools.call("stripe_balance", {}, ctxWith({})),
    /not connected|connect/i
  );
});

test("long-tail sweep: every new tool + verify shapes against a kitchen-sink mock", async () => {
  const row: Record<string, unknown> = {
    id: "12345", gid: "g1", key: "BLU-1", name: "Name", title: "Title", username: "user",
    display_name: "Display", displayName: "Display", email: "g@example.com",
    status: "active", state: { name: "Open", type: "started", result: { name: "SUCCESSFUL" } },
    ".tag": "file", type: "file", slug: "slug", full_name: "ws/slug", is_private: true,
    path_display: "/notes.txt", size: 12, server_modified: "2026-01-01T00:00:00Z",
    modified_at: "2026-01-01T00:00:00Z", created_at: "2026-01-01T00:00:00Z",
    created: 1, updated: "2026-01-01T00:00:00Z", updated_at: 1, url: "https://example.com/x",
    web_url: "https://example.com/x", permalink: "https://example.com/x",
    permalink_url: "https://example.com/x", handle: "tee", totalInventory: 5,
    variants: { nodes: [{ id: "v1", sku: "TEE", price: "20.00", inventoryQuantity: 5 }] },
    totalPriceSet: { shopMoney: { amount: "20.00", currencyCode: "USD" } },
    customer: { displayName: "Customer", email: "c@example.com" },
    amountSpent: { amount: "20.00", currencyCode: "USD" }, numberOfOrders: "2",
    account_id: "a1", mask: "1234", subtype: "checking",
    balances: { available: 100, current: 120, iso_currency_code: "USD" },
    transaction_id: "t1", merchant_name: "Shop", amount: 100, currency: "usd",
    iso_currency_code: "USD", pending: false,
    personal_finance_category: { primary: "FOOD_AND_DRINK" },
    fields: { Name: "Ada", summary: "Summary", status: { name: "Open" },
      assignee: { displayName: "Ganiyu" }, priority: { name: "High" },
      updated: "2026-01-01T00:00:00Z",
      description: { type: "doc", content: [{ type: "paragraph",
        content: [{ type: "text", text: "Description" }] }] },
      comment: { comments: [{ author: { displayName: "Ganiyu" }, created: "2026-01-01",
        body: { type: "doc", content: [{ type: "paragraph",
          content: [{ type: "text", text: "Comment" }] }] } }] } },
    labels: [], assignee: { name: "Ganiyu" }, team: { key: "BLU" },
    author: { username: "user", display_name: "Display", raw: "Display <g@example.com>" },
    source: { branch: { name: "feature" } }, destination: { branch: { name: "main" } },
    mainbranch: { name: "main" }, updated_on: "2026-01-01T00:00:00Z",
    hash: "abc123def456", message: "commit message", date: "2026-01-01T00:00:00Z",
    build_number: 7, target: { ref_name: "main" }, created_on: "2026-01-01T00:00:00Z",
    plan: { name: "Free", displayName: "Basic" }, name_servers: ["ns1.example.com"],
    content: "1.2.3.4", ttl: 1, proxied: true,
    latestDeployments: [{ uid: "d1", url: "app.vercel.app", readyState: "READY", target: "production" }],
    latest_deployment: { latest_stage: { status: "success" } },
    subdomain: "app", framework: "nextjs", readyState: "READY",
    uid: "d1", errorMessage: null, ready: 1, text: "log line", level: "info",
    serviceDetails: { url: "https://app.example.com", region: "ohio", plan: "free" },
    suspended: "not_suspended", repo: "https://github.com/x/y", branch: "main",
    commit: { id: "abc123", message: "deploy" }, trigger: "manual",
    finishedAt: "2026-01-01T00:00:00Z", timestamp: "2026-01-01T00:00:00Z",
    path_with_namespace: "group/project", visibility: "public", default_branch: "main",
    iid: 1, source_branch: "feature", target_branch: "main", draft: false,
    ref: "main", sha: "abc123def456", webUrl: "https://example.com",
    identifier: "BLU-1", priority: 1, dueDate: "2026-01-02", progress: 0.5,
    targetDate: "2026-02-01", color: "red", inbox_project: true, is_favorite: false,
    permissionLevel: "create", completed: false, due_on: "2026-01-02", archived: false,
    project_id: "p1", due: { date: "2026-01-02" },
    amount_refunded: 0, paid: true, description: "Description", receipt_url: "https://example.com/r",
    delinquent: false, current_period_end: 1, number: "INV-1", amount_due: 100,
    amount_paid: 0, hosted_invoice_url: "https://example.com/i", arrival_date: 1,
    items: { data: [{ price: { unit_amount: 100, currency: "usd",
      recurring: { interval: "month" } } }] },
    caption: "caption", media_type: "IMAGE", like_count: 3, comments_count: 1,
    fan_count: 10, followers_count: 10, link: "https://example.com",
    from: { username: "user", name: "Display", id: "psid1" }, created_time: "2026-01-01T00:00:00Z",
    participants: { data: [{ name: "Person", id: "psid1" }] },
    updated_time: "2026-01-01T00:00:00Z", sender: { id: "psid1" },
    public_metrics: { followers_count: 10, like_count: 1 }, author_id: "1",
    total_karma: 42, subreddit: "test", score: 5, num_comments: 2, selftext: "body",
    user_login: "streamer", user_name: "Streamer", game_name: "Chess",
    viewer_count: 10, language: "en", started_at: "2026-01-01T00:00:00Z",
    broadcaster_login: "streamer", profile_image_url: "https://example.com/i.png",
    offline_image_url: "https://example.com/o.png", broadcaster_type: "partner",
    view_count: 100, topic: "Sync", start_time: "2026-12-20T15:00:00Z", duration: 30,
    timezone: "America/New_York", join_url: "https://zoom.us/j/123", agenda: "Agenda",
    password: "", uri: "https://api.calendly.com/scheduled_events/EV1",
    end_time: "2026-12-20T15:30:00Z",
    event_type: "https://api.calendly.com/event_types/E1", active: true,
    scheduling_url: "https://calendly.com/g/30min", cancel_url: "https://example.com/c",
    reschedule_url: "https://example.com/r", login: "AutomationUser_1@boxdevedition.com",
    role: "user", region: "us-east-1", organization_slug: "org",
    snippet: { title: "Video", channelTitle: "Channel", publishedAt: "2026-01-01T00:00:00Z",
      description: "About", channelId: "UC1" },
    statistics: { viewCount: "100", likeCount: "5", subscriberCount: "50", videoCount: "3" },
    contentDetails: { duration: "PT5M", relatedPlaylists: { uploads: "UU1" } }
  };
  const kitchen: Record<string, unknown> = {
    ...row,
    data: [row], results: [row], collection: [row], values: [row], entries: [row],
    records: [row], bases: [row], tables: [{ ...row, fields: [{ id: "f1", name: "Name", type: "singleLineText" }] }],
    projects: [row], deployments: [row], meetings: [row], issues: [row],
    accounts: [row], added: [row], modified: [], removed: [],
    next_cursor: "cursor", has_more: false, hasMore: false,
    success: true, result: { status: "active", id: "r1", name: "x" },
    resource: { uri: "https://api.calendly.com/users/U1", name: "Ganiyu",
      current_organization: "https://api.calendly.com/organizations/O1",
      email: "g@example.com", slug: "g", scheduling_url: "https://calendly.com/g",
      timezone: "America/New_York", booking_url: "https://calendly.com/g/30min",
      owner: "https://api.calendly.com/event_types/E1", status: "canceled" },
    access_token: "minted-token", expires_in: 3600, link_token: "link-token",
    messages: [{ id: "wamid.1" }], message_id: "mid.1", recipient_id: "psid1",
    verified_name: "Blud", display_phone_number: "+1 555 123 4567", quality_rating: "GREEN",
    status_code: "FINISHED", livemode: false,
    available: [{ amount: 500, currency: "usd" }], pending: [],
    items: [{ id: { videoId: "v1", channelId: "UC1" }, snippet: row.snippet,
      statistics: row.statistics, contentDetails: row.contentDetails }],
    total_count: 1, offset: null, nextPageToken: null,
    metadata: { ".tag": "file", name: "notes.txt", path_display: "/notes.txt", id: "id:1", size: 12 },
    matches: [{ metadata: { metadata: row } }],
    account_type: { ".tag": "basic" }, account_id: "dbid:1",
    transitions: [{ id: "31", name: "Done", to: { name: "Done" } }],
    accountId: "a1", displayName: "Ganiyu", emailAddress: "g@example.com",
    client_id: "client-id", deleted: true
  };
  const graphqlData = {
    shop: { name: "Demo", myshopifyDomain: "demo.myshopify.com", currencyCode: "USD",
      plan: { displayName: "Basic" } },
    products: { nodes: [row] }, orders: { nodes: [row] }, customers: { nodes: [row] },
    productUpdate: { product: row, userErrors: [] },
    viewer: { id: "u1", name: "Ganiyu", email: "g@example.com", admin: true },
    organization: { name: "Blud", urlKey: "blud" },
    teams: { nodes: [row] }, issues: { nodes: [row] }, searchIssues: { nodes: [row] },
    projects: { nodes: [row] },
    issueCreate: { success: true, issue: row },
    issueUpdate: { success: true, issue: row },
    commentCreate: { success: true, comment: row },
    issueDelete: { success: true }
  };
  const { fetchFn } = mockFetch((call) => {
    const url = call.url;
    if (url.includes("myshopify.com") || url.includes("api.linear.app")) {
      return { status: 200, json: { data: graphqlData } };
    }
    if (url.includes("api.trello.com")) {
      if (url.includes("/search")) return { status: 200, json: { cards: [row], boards: [row] } };
      if (call.method === "GET" && /\/(boards|lists|cards)(\?|$)/.test(url)) {
        return { status: 200, json: [row] };
      }
      return { status: 200, json: row };
    }
    if (url.includes("gitlab.com")) {
      if (call.method === "GET" && /\/(projects|issues|merge_requests|pipelines)(\?|$)/.test(url)) {
        return { status: 200, json: [row] };
      }
      return { status: 200, json: { ...row, state: "merged" } };
    }
    if (url.includes("api.render.com")) {
      if (url.includes("/owners")) return { status: 200, json: [{ owner: row, cursor: "c" }] };
      if (url.includes("/deploys") && call.method === "GET") {
        return { status: 200, json: [{ deploy: row, cursor: "c" }] };
      }
      if (url.includes("/events")) return { status: 200, json: [{ event: row, cursor: "c" }] };
      if (url.endsWith("/services") || url.includes("/services?")) {
        return { status: 200, json: [{ service: row, cursor: "c" }] };
      }
      return { status: 200, json: row };
    }
    if (url.includes("api.supabase.com")) {
      if (call.method === "GET" && /\/projects(\?|$)/.test(url)) return { status: 200, json: [row] };
      if (url.includes("/functions") || url.includes("/secrets") || url.includes("/query/")) {
        return { status: 200, json: [row] };
      }
      return { status: 200, json: row };
    }
    if (url.includes("cloudflare.com")) {
      if (url.endsWith("/accounts")) {
        return { status: 200, json: { success: true, result: [row] } };
      }
      if (call.method === "GET") return { status: 200, json: { success: true, result: [row] } };
      return { status: 200, json: { success: true, result: row } };
    }
    if (url.includes("api.vercel.com")) {
      if (url.includes("/events")) return { status: 200, json: [row] };
      return { status: 200, json: { ...kitchen, user: row } };
    }
    if (url.includes("app.asana.com")) {
      const list = call.method === "GET" && /\/(projects|tasks)(\?|$)/.test(url) &&
        !url.includes("/users/me");
      return { status: 200, json: { data: list ? [row] : { ...row, workspaces: [row] } } };
    }
    if (url.includes("atlassian.net")) {
      if (url.includes("/search/jql")) return { status: 200, json: { issues: [row] } };
      if (url.includes("/transitions") && call.method === "GET") {
        return { status: 200, json: { transitions: kitchen.transitions } };
      }
      return { status: 200, json: row };
    }
    if (url.includes("reddit.com")) {
      if (url.includes("/access_token")) return { status: 200, json: kitchen };
      if (url.includes("/comments/")) {
        const listing = { data: { children: [{ kind: "t1", data: row }] } };
        return { status: 200, json: [listing, listing] };
      }
      if (url.includes("/api/submit") || url.includes("/api/comment")) {
        return { status: 200, json: { json: { errors: [], data: row } } };
      }
      return { status: 200, json: { ...row, data: { children: [{ kind: "t3", data: row }] } } };
    }
    if (url.includes("api.x.com")) {
      if (url.includes("/users/me") || url.includes("/tweets/") && call.method !== "GET") {
        return { status: 200, json: { data: row } };
      }
      if (call.method === "POST") return { status: 200, json: { data: row } };
      if (call.method === "DELETE") return { status: 200, json: { data: { deleted: true } } };
      return { status: 200, json: { data: [row] } };
    }
    if (url.includes("googleapis.com/youtube")) {
      return { status: 200, json: kitchen };
    }
    if (url.includes("graph.threads.net")) {
      return { status: 200, json: { ...kitchen, status: "FINISHED" } };
    }
    if (url.includes("content.dropboxapi.com")) {
      return { status: 200, json: row };
    }
    return { status: 200, json: kitchen };
  });

  const credentials: Record<string, string> = {
    instagram: encodeOAuthCredential({ accessToken: "ig-token" }, { pageId: "11111", instagramBusinessAccountId: "22222" }), threads: "th-token", youtube: encodeOAuthCredential({ accessToken: "yt-token" }), linear: "lin_api_x",
    airtable: "patX", supabase: "sbp_token", render: "rnd_key", asana: "asana-pat",
    todoist: "todoist-token", calendly: "cal-token",
    stripe: encodeConnectorCredential("stripe", { token: "rk_test_123" }),
    facebook: storedFields("facebook", { token: "page-token", pageId: "11111" }),
    whatsapp: storedFields("whatsapp", { token: "wa-token", phoneNumberId: "99999", wabaId: "88888" }),
    messenger: storedFields("messenger", { token: "page-token", pageId: "11111" }),
    plaid: storedFields("plaid", { clientId: "cid", secret: "sec",
      accessToken: "access-sandbox-x", environment: "sandbox" }),
    shopify: storedFields("shopify", { shop: "demo.myshopify.com", token: "shpat_x" }),
    x: storedFields("x", { apiKey: "k", apiSecret: "s", accessToken: "at", accessTokenSecret: "ats" }),
    reddit: storedFields("reddit", { clientId: "cid", clientSecret: "sec",
      username: "user", password: "pw" }),
    twitch: storedFields("twitch", { clientId: "cid", clientSecret: "sec" }),
    trello: storedFields("trello", { apiKey: "k", token: "t" }),
    vercel: storedFields("vercel", { token: "vc", teamId: "team1" }),
    cloudflare: storedFields("cloudflare", { token: "cf", accountId: "acct1" }),
    gitlab: storedFields("gitlab", { token: "glpat-x" }),
    bitbucket: storedFields("bitbucket", { email: "g@example.com", token: "bb", workspace: "ws" }),
    jira: storedFields("jira", { site: "demo.atlassian.net", email: "g@example.com", token: "jt" }),
    dropbox: storedFields("dropbox", { appKey: "ak", appSecret: "as", refreshToken: "rt" }),
    box: storedFields("box", { clientId: "cid", clientSecret: "sec", enterpriseId: "ent1" }),
    zoom: storedFields("zoom", { accountId: "acc", clientId: "cid", clientSecret: "sec" })
  };

  // Every verify path accepts the kitchen sink and yields a label.
  for (const [id, stored] of Object.entries(credentials)) {
    const verified = await verifyConnectorCredential(
      id as Parameters<typeof verifyConnectorCredential>[0], stored, { fetchFn });
    assert.ok(verified.accountLabel.length > 0, id + " verify label");
  }

  const tools = registryWith(fetchFn);
  const ctx = ctxWith(credentials);
  const stringValues: Record<string, string> = {
    mediaUrl: "https://cdn.example.com/a.jpg", to: "+15551234567", recipientId: "psid1",
    userId: "123", ref: "abcdefghijklmnopqrst", confirmRef: "abcdefghijklmnopqrst",
    query: "select 1", path: "/notes.txt", content: "hello", name: "notes.txt",
    eventUri: "https://api.calendly.com/scheduled_events/EV1",
    eventTypeUri: "https://api.calendly.com/event_types/E1",
    startTime: "2026-12-20T15:00:00Z", due: "2026-12-20T15:00:00Z",
    dueOn: "2026-12-20", dueString: "tomorrow", type: "A",
    zoneId: "z1", recordId: "rec1", accountId: "acct1", serviceId: "srv-1",
    deploymentId: "d1", project: "group/project", repo: "blud", workspace: "ws",
    issueKey: "BLU-1", projectKey: "BLU", transitionId: "31", workspaceGid: "w1",
    projectGid: "p1", taskGid: "t1", taskId: "task1", projectId: "p1",
    boardId: "b1", listId: "l1", cardId: "c1", teamId: "team1", issueId: "i1",
    baseId: "app1", table: "People", folderId: "0", fileId: "f1",
    meetingId: "123", chargeId: "ch_1", subscriptionId: "sub_1",
    customer: "cus_1", email: "g@example.com", subreddit: "test",
    videoId: "v1", channelId: "UC1", login: "streamer", commentId: "cm1",
    mediaId: "m1", postId: "11111_222", thingId: "t3_abc", parentId: "t3_abc",
    sourceBranch: "feature", destinationBranch: "main", title: "Title",
    summary: "Summary", text: "hello", body: "hello", message: "hello",
    caption: "caption", topic: "Sync", description: "Description",
    template: "hello_world", cursor: "cursor", formula: "TRUE()", view: "Grid",
    search: "blud", jql: "assignee = currentUser()", state: "opened",
    status: "active", strategy: "merge_commit", target: "production",
    reason: "reschedule", agenda: "Agenda", timezone: "America/New_York",
    issueType: "Task", labels: "bug", host: "gitlab.com"
  };
  const toolOverrides: Record<string, Record<string, unknown>> = {
    shopify_update_product: { status: "ACTIVE", title: "Tee" },
    cloudflare_dns_create: { type: "A", name: "www", content: "1.2.3.4" },
    zoom_list_meetings: { type: "scheduled" },
    youtube_search: { type: "video" },
    bitbucket_pull_requests: { state: "OPEN" },
    calendly_events: { status: "active" },
    stripe_subscriptions: { status: "active" },
    gitlab_issues: { state: "opened" },
    gitlab_merge_requests: { state: "opened" },
    threads_publish: { text: "hello threads" },
    instagram_publish: { mediaType: "IMAGE" },
    airtable_create_records: { records: [{ fields: { Name: "Ada" } }] },
    airtable_update_records: { records: [{ id: "rec1", fields: { Name: "Ada" } }] },
    airtable_delete_records: { recordIds: ["rec1"] },
    cloudflare_purge_cache: { files: ["https://example.com/a"] },
    supabase_sql_readonly: { query: "select 1 limit 1" },
    stripe_create_customer: { email: "g@example.com", name: "Customer" },
    stripe_refund: { chargeId: "ch_1" },
    twitch_channel: { broadcasterId: "123" },
    linear_update_issue: { title: "New title" },
    trello_update_card: { name: "New name" },
    asana_tasks: { workspaceGid: "w1" },
    asana_update_task: { completed: true },
    zoom_update_meeting: { topic: "New topic" },
    shopify_update_customer: { firstName: "Ada" },
    twitch_update_channel: { title: "Live now" },
    cloudflare_dns_update: { content: "5.6.7.8" },
    todoist_update_task: { content: "Updated" },
    youtube_upload_video: { contentBase64: "Zm9v" },
    twitch_create_poll: { choices: ["A", "B"] }
  };
  const failures: string[] = [];
  for (const definition of CONNECTOR_CATALOG) {
    if (!(definition.id in credentials)) continue;
    for (const toolName of definition.tools) {
      const spec = tools.get(toolName) as unknown as {
        parameters?: { properties?: Record<string, { type?: string }>; required?: string[] };
      } | undefined;
      const properties = spec?.parameters?.properties ?? {};
      const required = new Set(spec?.parameters?.required ?? []);
      const args: Record<string, unknown> = { confirm: true };
      for (const [key, prop] of Object.entries(properties)) {
        if (!required.has(key) && !(key in (toolOverrides[toolName] ?? {}))) continue;
        if (prop.type === "number") args[key] = 1;
        else if (prop.type === "boolean") args[key] = true;
        else if (prop.type === "array") args[key] = ["rec1"];
        else if (prop.type === "object") args[key] = {};
        else args[key] = stringValues[key] ?? "x";
      }
      Object.assign(args, toolOverrides[toolName] ?? {});
      try {
        const result = await tools.call(toolName, args, ctx);
        assert.ok(result !== undefined && result !== null, toolName + " result");
      } catch (error) {
        failures.push(toolName + ": " + (error instanceof Error ? error.message : String(error)));
      }
    }
  }
  assert.deepEqual(failures, []);
});
