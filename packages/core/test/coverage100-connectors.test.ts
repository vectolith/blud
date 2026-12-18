import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { ToolError, ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import {
  ConnectorProblem,
  decodeConnectorCredential,
  encodeConnectorCredential,
  registerConnectorTools,
  verifyConnectorCredential,
  type ConnectorFetch
} from "@blud/core/tools/connectors.js";

/*
 * Error/alternate-shape branches of the connector clients: every provider
 * failure classification, credential-envelope corruption, argument
 * validation, and the publish-polling outcomes. Assertions check the
 * classified code/retryable/message the user would see, not just that
 * something threw.
 */

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface Reply {
  status: number;
  json?: unknown;
  text?: string;
}

type Handler = (call: Call) => Reply | Promise<Reply>;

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
    const text = reply.text ?? JSON.stringify(reply.json ?? {});
    return {
      url,
      status: reply.status,
      contentType: "application/json",
      text,
      truncated: false,
      bytes: text.length
    };
  };
  return { fetchFn, calls };
}

const stored = (
  id: Parameters<typeof encodeConnectorCredential>[0],
  fields: Record<string, string>
): string => encodeConnectorCredential(id, { fields });

let counter = 0;
const uniq = (): string => "u" + ++counter;

function ctxWith(
  tokens: Record<string, string>,
  stale: string[] = [],
  staleThrows = false
): ToolContext {
  return {
    workspaceDir: "/tmp",
    store: undefined as never,
    config: undefined as never,
    accountId: "acct-a",
    connectionToken: async (provider) => tokens[provider],
    connectionStale: (provider) => {
      if (staleThrows) throw new Error("stale marking unavailable");
      stale.push(provider);
    }
  };
}

function setup(handler: Handler, tokens: Record<string, string>) {
  const { fetchFn, calls } = mockFetch(handler);
  const tools = new ToolRegistry();
  registerConnectorTools(tools, fetchFn);
  const stale: string[] = [];
  return { tools, calls, stale, ctx: ctxWith(tokens, stale), fetchFn };
}

/** Assert a tool call rejects with a ToolError carrying this code. */
async function expectToolCode(
  promise: Promise<unknown>,
  code: string,
  message?: RegExp
): Promise<ToolError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ToolError, "expected ToolError, got " + String(caught));
  assert.equal(caught.code, code);
  if (message) assert.match(caught.message, message);
  return caught;
}

async function expectProblemCode(
  promise: Promise<unknown>,
  code: string
): Promise<ConnectorProblem> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ConnectorProblem, "expected ConnectorProblem, got " + String(caught));
  assert.equal(caught.code, code);
  return caught;
}

function problemCodeOf(fn: () => unknown): ConnectorProblem {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConnectorProblem, "expected ConnectorProblem, got " + String(error));
    return error;
  }
  assert.fail("expected a ConnectorProblem");
}

/* ---------------------------------------------------------- credentials */

test("credentials: lone token fills the single secret field (older clients)", () => {
  const encoded = encodeConnectorCredential("facebook", { token: "page-token" });
  const decoded = decodeConnectorCredential("facebook", encoded);
  assert.equal(decoded.token, "page-token");
  assert.deepEqual(decoded.fields, { token: "page-token" });
});

test("credentials: oversized/control-char field values and spaced tokens refused", () => {
  const longField = problemCodeOf(() =>
    stored("shopify", { shop: "a".repeat(4097), token: "shpat_x" })
  );
  assert.equal(longField.code, "connector_credential_invalid");
  assert.match(longField.message, /does not look right/);
  assert.equal(longField.retryable, false);

  const control = problemCodeOf(() =>
    stored("shopify", { shop: "demo.myshopify.com", token: "shpat_xy" })
  );
  assert.equal(control.code, "connector_credential_invalid");

  const spaced = problemCodeOf(() =>
    encodeConnectorCredential("notion", { token: "ntn two words" })
  );
  assert.equal(spaced.code, "connector_credential_invalid");
  assert.match(spaced.message, /paste the token only, with no spaces/);

  const huge = problemCodeOf(() =>
    encodeConnectorCredential("notion", { token: "n".repeat(4097) })
  );
  assert.equal(huge.code, "connector_credential_invalid");
});

test("credentials: messenger page id must be numeric", () => {
  const problem = problemCodeOf(() =>
    stored("messenger", { token: "page-token", pageId: "my-page" })
  );
  assert.equal(problem.code, "connector_credential_invalid");
  assert.match(problem.message, /numeric Facebook Page ID/);
});

test("credentials: corrupt stored envelopes are reconnect problems, never raw errors", () => {
  const multi = problemCodeOf(() => decodeConnectorCredential("shopify", "not json at all"));
  assert.equal(multi.code, "shopify_reconnect");
  assert.equal(multi.authFailure, true);
  assert.equal(multi.action, "reconnect_shopify");
  assert.match(multi.message, /needs to be reconnected/);

  const missingField = problemCodeOf(() =>
    decodeConnectorCredential("shopify", JSON.stringify({ v: 2, fields: { shop: "x" } }))
  );
  assert.equal(missingField.code, "shopify_reconnect");

  // OpenAI envelope whose base URL is now blocked: the endpoint problem
  // itself surfaces (not masked as corruption).
  const blocked = problemCodeOf(() =>
    decodeConnectorCredential(
      "openai_compatible",
      JSON.stringify({ v: 1, baseUrl: "http://api.example.com/v1", apiKey: "k" })
    )
  );
  assert.equal(blocked.code, "connector_endpoint_blocked");

  for (const corrupt of ["not json", JSON.stringify({ v: 1 }), JSON.stringify({ baseUrl: "" })]) {
    const problem = problemCodeOf(() => decodeConnectorCredential("openai_compatible", corrupt));
    assert.equal(problem.code, "openai_compatible_reconnect");
    assert.equal(problem.authFailure, true);
    assert.equal(problem.action, "reconnect_openai_compatible");
  }
});

test("verify: github is refused here (its own sign-in flow verifies it)", async () => {
  const { fetchFn, calls } = mockFetch(() => ({ status: 200, json: {} }));
  const problem = await expectProblemCode(
    verifyConnectorCredential("github", "gh-token", { fetchFn }),
    "github_verify_via_runtime"
  );
  assert.equal(problem.retryable, false);
  assert.equal(calls.length, 0);
});

test("verify: huggingface whoami without a name is a reconnect problem", async () => {
  const { fetchFn } = mockFetch(() => ({ status: 200, json: { type: "user" } }));
  const problem = await expectProblemCode(
    verifyConnectorCredential("huggingface", "hf_test", { fetchFn }),
    "huggingface_reconnect"
  );
  assert.equal(problem.authFailure, true);
  assert.match(problem.detail ?? "", /no account name/);
});

/* ------------------------------------------------- run()/credentialOf */

test("wrapper: unreadable stored credential marks stale (best-effort) and hides raw detail", async () => {
  for (const staleThrows of [false, true]) {
    const { fetchFn } = mockFetch(() => ({ status: 200, json: {} }));
    const tools = new ToolRegistry();
    registerConnectorTools(tools, fetchFn);
    const stale: string[] = [];
    const ctx: ToolContext = {
      workspaceDir: "/tmp",
      store: undefined as never,
      config: undefined as never,
      accountId: "acct-a",
      connectionToken: async () => {
        throw new Error("decrypt failed: key rotated");
      },
      connectionStale: (provider) => {
        if (staleThrows) throw new Error("db down");
        stale.push(provider);
      }
    };
    const error = await expectToolCode(
      tools.call("notion_search", {}, ctx),
      "notion_reconnect",
      /reconnect it in Settings/
    );
    assert.doesNotMatch(error.message, /decrypt|key rotated/);
    assert.deepEqual(stale, staleThrows ? [] : ["notion"]);
  }
});

test("wrapper: corrupt multi-field credential marks stale before refusing", async () => {
  for (const staleThrows of [false, true]) {
    const { tools } = setup(() => ({ status: 200, json: {} }), {
      shopify: "garbage-not-an-envelope"
    });
    const stale: string[] = [];
    const ctx = ctxWith({ shopify: "garbage-not-an-envelope" }, stale, staleThrows);
    const error = await expectToolCode(tools.call("shopify_shop", {}, ctx), "shopify_reconnect");
    assert.equal(error.action, "reconnect_shopify");
    assert.deepEqual(stale, staleThrows ? [] : ["shopify"]);
  }
});

test("wrapper: auth failure stale-marking is best-effort", async () => {
  const { fetchFn } = mockFetch(() => ({ status: 401, json: { code: "unauthorized" } }));
  const tools = new ToolRegistry();
  registerConnectorTools(tools, fetchFn);
  const ctx = ctxWith({ notion: "ntn_x" }, [], true);
  const error = await expectToolCode(tools.call("notion_search", {}, ctx), "notion_reconnect");
  assert.equal(error.retryable, false);
});

test("wrapper: over-long text argument is refused before any request", async () => {
  const { tools, ctx, calls } = setup(() => ({ status: 200, json: {} }), { notion: "ntn_x" });
  await assert.rejects(
    tools.call("notion_get_page", { pageId: "a".repeat(65) }, ctx),
    /argument pageId is too long \(max 64 chars\)/
  );
  assert.equal(calls.length, 0);
});

/* ------------------------------------------- notion/slack/telegram/discord */

test("notion: 5xx is a retryable request failure; non-JSON body shapes as empty", async () => {
  const failing = setup(
    () => ({ status: 500, json: { code: "internal_server_error", message: "boom" } }),
    { notion: "ntn_x" }
  );
  const error = await expectToolCode(
    failing.tools.call("notion_search", { query: "x" }, failing.ctx),
    "notion_request_failed",
    /try again in a moment/
  );
  assert.equal(error.retryable, true);
  assert.match(error.detail ?? "", /Notion answered 500 \(internal_server_error\)/);

  const garbled = setup(() => ({ status: 200, text: "<html>not json</html>" }), {
    notion: "ntn_x"
  });
  const result = (await garbled.tools.call("notion_search", {}, garbled.ctx)) as {
    results: unknown[];
    hasMore: boolean;
  };
  assert.deepEqual(result, { results: [], hasMore: false });
});

test("notion: child-page and bare titles shape in search; url/email/phone properties read", async () => {
  const { tools, ctx } = setup(
    (call) => {
      if (call.url.endsWith("/search")) {
        return {
          status: 200,
          json: {
            has_more: true,
            results: [
              { id: "a", object: "child_page", child_page: { title: "Nested notes" } },
              { id: "b", object: "page", title: "Bare title" },
              { id: "c", object: "page", properties: {} }
            ]
          }
        };
      }
      return {
        status: 200,
        json: {
          id: "11111111-2222-3333-4444-555555555555",
          object: "page",
          properties: {
            Name: { type: "title", title: [{ plain_text: "Roadmap" }] },
            Link: { type: "url", url: "https://example.com" },
            Owner: { type: "email", email: "g@example.com" },
            Phone: { type: "phone_number", phone_number: "+15551234567" }
          }
        }
      };
    },
    { notion: "ntn_x" }
  );
  const search = (await tools.call("notion_search", {}, ctx)) as {
    results: { title: string }[];
    hasMore: boolean;
  };
  assert.deepEqual(
    search.results.map((entry) => entry.title),
    ["Nested notes", "Bare title", "(untitled)"]
  );
  assert.equal(search.hasMore, true);
  const page = (await tools.call(
    "notion_get_page",
    { pageId: "11111111-2222-3333-4444-555555555555" },
    ctx
  )) as { properties: Record<string, string> };
  assert.equal(page.properties.Link, "https://example.com");
  assert.equal(page.properties.Owner, "g@example.com");
  assert.equal(page.properties.Phone, "+15551234567");
});

test("slack: missing_scope and other ok:false errors classify distinctly", async () => {
  const scope = setup(() => ({ status: 200, json: { ok: false, error: "missing_scope" } }), {
    slack: "xoxb-x"
  });
  const scopeError = await expectToolCode(
    scope.tools.call("slack_list_channels", {}, scope.ctx),
    "slack_missing_scope",
    /missing a permission/
  );
  assert.equal(scopeError.action, "reconnect_slack");
  assert.equal(scopeError.retryable, false);

  const other = setup(
    () => ({ status: 200, json: { ok: false, error: "channel_not_found" } }),
    { slack: "xoxb-x" }
  );
  const otherError = await expectToolCode(
    other.tools.call("slack_list_channels", {}, other.ctx),
    "slack_request_failed"
  );
  assert.equal(otherError.retryable, false);
  assert.match(otherError.detail ?? "", /Slack answered 400 \(channel_not_found\)/);
});

test("telegram: bot info shapes; ok:false is a request failure without the token", async () => {
  const ok = setup(
    () => ({
      status: 200,
      json: { ok: true, result: { id: 42, username: "blud_bot", first_name: "Blud", can_join_groups: true } }
    }),
    { telegram: "123:secret" }
  );
  const info = (await ok.tools.call("telegram_bot_info", {}, ok.ctx)) as Record<string, unknown>;
  assert.deepEqual(info, {
    id: 42,
    username: "blud_bot",
    firstName: "Blud",
    canJoinGroups: true
  });

  const failing = setup(
    () => ({ status: 400, json: { ok: false, error_code: 400, description: "chat not found" } }),
    { telegram: "123:secret" }
  );
  const error = await expectToolCode(
    failing.tools.call("telegram_bot_info", {}, failing.ctx),
    "telegram_request_failed"
  );
  assert.match(error.detail ?? "", /Telegram answered 400 \(chat not found\)/);
  assert.doesNotMatch((error.detail ?? "") + error.message, /123:secret/);
});

test("discord: send 401/5xx, list unreachable/401/5xx/non-JSON classify distinctly", async () => {
  const send401 = setup(() => ({ status: 401, json: { message: "401: Unauthorized" } }), {
    discord: "bot-x"
  });
  await expectToolCode(
    send401.tools.call("discord_send_message", { channelId: "123456", text: "hi" }, send401.ctx),
    "discord_reconnect"
  );
  assert.deepEqual(send401.stale, ["discord"]);

  const send500 = setup(() => ({ status: 500, json: { message: "internal" } }), {
    discord: "bot-x"
  });
  const sendError = await expectToolCode(
    send500.tools.call("discord_send_message", { channelId: "123456", text: "hi" }, send500.ctx),
    "discord_request_failed"
  );
  assert.equal(sendError.retryable, true);

  const unreachable = setup(
    () => {
      throw new Error("socket hang up");
    },
    { discord: "bot-x" }
  );
  const unreachableError = await expectToolCode(
    unreachable.tools.call("discord_list_guilds", {}, unreachable.ctx),
    "discord_unreachable",
    /could not be reached/
  );
  assert.equal(unreachableError.retryable, true);

  const list401 = setup(() => ({ status: 401, json: { message: "unauthorized" } }), {
    discord: "bot-x"
  });
  await expectToolCode(list401.tools.call("discord_list_guilds", {}, list401.ctx), "discord_reconnect");

  const list500 = setup(() => ({ status: 503, json: { message: "service unavailable" } }), {
    discord: "bot-x"
  });
  const listError = await expectToolCode(
    list500.tools.call("discord_list_guilds", {}, list500.ctx),
    "discord_request_failed"
  );
  assert.match(listError.detail ?? "", /Discord answered 503 \(service unavailable\)/);

  const garbled = setup(() => ({ status: 200, text: "not json" }), { discord: "bot-x" });
  const guilds = (await garbled.tools.call("discord_list_guilds", {}, garbled.ctx)) as {
    guilds: unknown[];
  };
  assert.deepEqual(guilds.guilds, []);
});

/* ---------------------------------------------- bearer / hf / openai / api */

test("spotify: profile shapes; 403 scope and 5xx classify distinctly", async () => {
  const ok = setup(
    () => ({
      status: 200,
      json: { id: "u1", display_name: "Ganiyu", email: "g@example.com", product: "premium", followers: { total: 7 } }
    }),
    { spotify: "sp-x" }
  );
  const me = (await ok.tools.call("spotify_me", {}, ok.ctx)) as Record<string, unknown>;
  assert.deepEqual(me, {
    id: "u1",
    displayName: "Ganiyu",
    email: "g@example.com",
    product: "premium",
    followers: 7
  });

  const scope = setup(
    () => ({ status: 403, json: { error: { status: 403, message: "Insufficient client scope" } } }),
    { spotify: "sp-x" }
  );
  const scopeError = await expectToolCode(
    scope.tools.call("spotify_me", {}, scope.ctx),
    "spotify_missing_scope",
    /does not include the permission/
  );
  assert.equal(scopeError.action, "reconnect_spotify");

  const failing = setup(
    () => ({ status: 500, json: { error: { status: 500, message: "internal" } } }),
    { spotify: "sp-x" }
  );
  await expectToolCode(failing.tools.call("spotify_me", {}, failing.ctx), "spotify_request_failed");
});

test("huggingface: 404 and 5xx classify distinctly", async () => {
  const missing = setup(() => ({ status: 404, json: { error: "Repository not found" } }), {
    huggingface: "hf_x"
  });
  const missingError = await expectToolCode(
    missing.tools.call("hf_search_models", {}, missing.ctx),
    "huggingface_not_found",
    /could not find that/
  );
  assert.equal(missingError.retryable, false);

  const failing = setup(() => ({ status: 502, json: { error: "bad gateway" } }), {
    huggingface: "hf_x"
  });
  const failError = await expectToolCode(
    failing.tools.call("hf_search_models", {}, failing.ctx),
    "huggingface_request_failed"
  );
  assert.equal(failError.retryable, true);
});

test("openai-compatible: 401 reconnects, 5xx is a retryable failure", async () => {
  const credential = encodeConnectorCredential("openai_compatible", {
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-x"
  });
  const unauthorized = setup(
    () => ({ status: 401, json: { error: { message: "invalid api key" } } }),
    { openai_compatible: credential }
  );
  await expectToolCode(
    unauthorized.tools.call("openai_list_models", {}, unauthorized.ctx),
    "openai_compatible_reconnect"
  );
  assert.deepEqual(unauthorized.stale, ["openai_compatible"]);

  const failing = setup(() => ({ status: 500, json: { error: "upstream down" } }), {
    openai_compatible: credential
  });
  const error = await expectToolCode(
    failing.tools.call("openai_list_models", {}, failing.ctx),
    "openai_compatible_request_failed"
  );
  assert.equal(error.retryable, true);
});

test("apiRequest: 403/429/404/5xx classify; errors-array text joins into detail", async () => {
  const token = encodeConnectorCredential("stripe", { token: "rk_test_x" });
  const cases: { status: number; json: unknown; code: string; retryable: boolean }[] = [
    {
      status: 403,
      json: { errors: [{ message: "no read" }, { title: "add scope" }, "plain", {}] },
      code: "stripe_missing_permission",
      retryable: false
    },
    { status: 429, json: { error: { message: "slow down" } }, code: "stripe_rate_limited", retryable: true },
    { status: 404, json: { error: { message: "no such" } }, code: "stripe_not_found", retryable: false },
    { status: 500, json: { error: { message: "internal" } }, code: "stripe_request_failed", retryable: true }
  ];
  for (const entry of cases) {
    const { tools, ctx } = setup(() => ({ status: entry.status, json: entry.json }), {
      stripe: token
    });
    const error = await expectToolCode(tools.call("stripe_balance", {}, ctx), entry.code);
    assert.equal(error.retryable, entry.retryable, entry.code);
    if (entry.status === 403) {
      assert.match(error.detail ?? "", /no read; add scope; plain/);
      assert.equal(error.action, "reconnect_stripe");
    }
  }
});

test("meta: permission/rate/not-found/other graph errors classify distinctly", async () => {
  const cases: { code: number; expected: string; retryable: boolean }[] = [
    { code: 10, expected: "instagram_missing_permission", retryable: false },
    { code: 200, expected: "instagram_missing_permission", retryable: false },
    { code: 4, expected: "instagram_rate_limited", retryable: true },
    { code: 100, expected: "instagram_not_found", retryable: false },
    { code: 999, expected: "instagram_request_failed", retryable: false }
  ];
  for (const entry of cases) {
    const { tools, ctx } = setup(
      () => ({ status: 400, json: { error: { message: "graph says no", code: entry.code } } }),
      { instagram: "ig-x" }
    );
    const error = await expectToolCode(tools.call("instagram_profile", {}, ctx), entry.expected);
    assert.equal(error.retryable, entry.retryable, entry.expected);
    assert.match(error.detail ?? "", new RegExp("error " + entry.code));
  }

  // A bare HTTP failure with no Graph error object still classifies.
  const bare = setup(() => ({ status: 500, json: {} }), { instagram: "ig-x" });
  const bareError = await expectToolCode(
    bare.tools.call("instagram_profile", {}, bare.ctx),
    "instagram_request_failed"
  );
  assert.equal(bareError.retryable, true);
});

test("graphql: auth/throttled/generic errors classify distinctly", async () => {
  const credential = stored("shopify", { shop: "demo.myshopify.com", token: "shpat_x" });
  const cases: { errors: unknown; code: string; retryable: boolean }[] = [
    {
      errors: [{ message: "Invalid API key or access token", extensions: { code: "AUTHENTICATION_ERROR" } }],
      code: "shopify_reconnect",
      retryable: false
    },
    {
      errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
      code: "shopify_rate_limited",
      retryable: true
    },
    {
      errors: [{ message: "Field 'shop' doesn't exist", extensions: { code: "undefinedField" } }],
      code: "shopify_request_failed",
      retryable: false
    }
  ];
  for (const entry of cases) {
    const { tools, ctx } = setup(() => ({ status: 200, json: { errors: entry.errors } }), {
      shopify: credential
    });
    const error = await expectToolCode(tools.call("shopify_shop", {}, ctx), entry.code);
    assert.equal(error.retryable, entry.retryable, entry.code);
  }
});

test("plaid: invalid keys / relink / product / rate / generic classify distinctly", async () => {
  const credential = stored("plaid", {
    clientId: "cid",
    secret: "sec",
    accessToken: "access-sandbox-x",
    environment: "sandbox"
  });
  const cases: { status: number; errorCode: string; code: string; retryable: boolean }[] = [
    { status: 400, errorCode: "INVALID_API_KEYS", code: "plaid_reconnect", retryable: false },
    { status: 400, errorCode: "INVALID_ACCESS_TOKEN", code: "plaid_reconnect", retryable: false },
    { status: 400, errorCode: "ITEM_LOGIN_REQUIRED", code: "plaid_relink_required", retryable: false },
    { status: 400, errorCode: "INVALID_PRODUCT", code: "plaid_product_unavailable", retryable: false },
    { status: 400, errorCode: "PRODUCT_NOT_READY", code: "plaid_product_unavailable", retryable: true },
    { status: 429, errorCode: "RATE_LIMIT_EXCEEDED", code: "plaid_rate_limited", retryable: true },
    { status: 500, errorCode: "INTERNAL_SERVER_ERROR", code: "plaid_request_failed", retryable: true }
  ];
  for (const entry of cases) {
    const { tools, ctx } = setup(
      () => ({
        status: entry.status,
        json: { error_code: entry.errorCode, error_message: "plaid says no" }
      }),
      { plaid: credential }
    );
    const error = await expectToolCode(tools.call("plaid_accounts", {}, ctx), entry.code);
    assert.equal(error.retryable, entry.retryable, entry.errorCode);
  }
});

/* ------------------------------------------------------- minted-token clients */

function redditCredential(): string {
  const id = uniq();
  return stored("reddit", {
    clientId: "cid-" + id,
    clientSecret: "sec-" + id,
    username: "user" + id,
    password: "pw-" + id
  });
}

test("reddit: mint failure, 403, 429, 5xx and in-body errors classify distinctly", async () => {
  const mintFail = setup(
    () => ({ status: 401, json: { error: "invalid_grant" } }),
    { reddit: redditCredential() }
  );
  await expectToolCode(mintFail.tools.call("reddit_profile", {}, mintFail.ctx), "reddit_reconnect");
  assert.deepEqual(mintFail.stale, ["reddit"]);

  const apiCases: { status: number; code: string; retryable: boolean }[] = [
    { status: 403, code: "reddit_reconnect", retryable: false },
    { status: 429, code: "reddit_rate_limited", retryable: true },
    { status: 500, code: "reddit_request_failed", retryable: true }
  ];
  for (const entry of apiCases) {
    const { tools, ctx } = setup(
      (call) =>
        call.url.includes("/access_token")
          ? { status: 200, json: { access_token: "rt", expires_in: 3600 } }
          : { status: entry.status, json: { message: "reddit says no" } },
      { reddit: redditCredential() }
    );
    const error = await expectToolCode(tools.call("reddit_profile", {}, ctx), entry.code);
    assert.equal(error.retryable, entry.retryable, entry.code);
  }

  const inBody = setup(
    (call) =>
      call.url.includes("/access_token")
        ? { status: 200, json: { access_token: "rt", expires_in: 3600 } }
        : { status: 200, json: { json: { errors: [["RATELIMIT", "you are doing that too much"]] } } },
    { reddit: redditCredential() }
  );
  const inBodyError = await expectToolCode(
    inBody.tools.call(
      "reddit_submit",
      { subreddit: "test", title: "hello", text: "body" },
      inBody.ctx
    ),
    "reddit_request_failed",
    /you are doing that too much/
  );
  assert.equal(inBodyError.retryable, true);
});

test("reddit comments: 403 reconnects, 5xx is a request failure", async () => {
  for (const entry of [
    { status: 403, code: "reddit_reconnect" },
    { status: 500, code: "reddit_request_failed" }
  ]) {
    const { tools, ctx } = setup(
      (call) =>
        call.url.includes("/access_token")
          ? { status: 200, json: { access_token: "rt", expires_in: 3600 } }
          : { status: entry.status, json: { message: "no" } },
      { reddit: redditCredential() }
    );
    await expectToolCode(
      tools.call("reddit_comments", { subreddit: "test", postId: "abc123" }, ctx),
      entry.code
    );
  }
});

test("twitch: mint failure, 429 and 5xx classify distinctly", async () => {
  const mintFail = setup(() => ({ status: 403, json: { message: "invalid client" } }), {
    twitch: stored("twitch", { clientId: "cid-" + uniq(), clientSecret: "sec" })
  });
  await expectToolCode(
    mintFail.tools.call("twitch_user", { login: "streamer" }, mintFail.ctx),
    "twitch_reconnect"
  );

  for (const entry of [
    { status: 429, code: "twitch_rate_limited", retryable: true },
    { status: 500, code: "twitch_request_failed", retryable: true }
  ]) {
    const { tools, ctx } = setup(
      (call) =>
        call.url.includes("id.twitch.tv")
          ? { status: 200, json: { access_token: "tt", expires_in: 3600 } }
          : { status: entry.status, json: { message: "twitch says no" } },
      { twitch: stored("twitch", { clientId: "cid-" + uniq(), clientSecret: "sec" }) }
    );
    const error = await expectToolCode(
      tools.call("twitch_user", { login: "streamer" }, ctx),
      entry.code
    );
    assert.equal(error.retryable, entry.retryable);
  }
});

test("cloudflare: token/scope/rate/not-found/generic classify; verify path reconnects", async () => {
  const credential = stored("cloudflare", { token: "cf-x", accountId: "acct1" });
  const failure = (status: number, code: number): Handler =>
    () => ({ status, json: { success: false, errors: [{ code, message: "cf says no" }] } });

  const badToken = setup(failure(400, 10000), { cloudflare: credential });
  await expectToolCode(
    badToken.tools.call("cloudflare_zones", {}, badToken.ctx),
    "cloudflare_missing_permission"
  );

  const verifyBad = setup(failure(400, 10000), { cloudflare: credential });
  await expectToolCode(
    verifyBad.tools.call("cloudflare_verify", {}, verifyBad.ctx),
    "cloudflare_reconnect"
  );
  assert.deepEqual(verifyBad.stale, ["cloudflare"]);

  for (const entry of [
    { status: 403, code: 9109, expected: "cloudflare_missing_permission", retryable: false },
    { status: 429, code: 1015, expected: "cloudflare_rate_limited", retryable: true },
    { status: 404, code: 7003, expected: "cloudflare_not_found", retryable: false },
    { status: 500, code: 1000, expected: "cloudflare_request_failed", retryable: true }
  ]) {
    const { tools, ctx } = setup(failure(entry.status, entry.code), { cloudflare: credential });
    const error = await expectToolCode(tools.call("cloudflare_zones", {}, ctx), entry.expected);
    assert.equal(error.retryable, entry.retryable, entry.expected);
    assert.match(error.detail ?? "", new RegExp("code " + entry.code));
  }

  // No errors array at all still classifies by status.
  const bare = setup(() => ({ status: 404, json: { success: false } }), {
    cloudflare: credential
  });
  await expectToolCode(bare.tools.call("cloudflare_zones", {}, bare.ctx), "cloudflare_not_found");

  const noAccount = setup(() => ({ status: 200, json: { success: true, result: [] } }), {
    cloudflare: stored("cloudflare", { token: "cf-x" })
  });
  await assert.rejects(
    noAccount.tools.call("cloudflare_workers", {}, noAccount.ctx),
    /No Cloudflare account ID stored/
  );
  assert.equal(noAccount.calls.length, 0);
});

test("gitlab: non-public host refused before any request", async () => {
  const { tools, ctx, calls } = setup(() => ({ status: 200, json: {} }), {
    gitlab: stored("gitlab", { token: "glpat-x", host: "localhost" })
  });
  const error = await expectToolCode(
    tools.call("gitlab_user", {}, ctx),
    "connector_endpoint_blocked",
    /not a public address/
  );
  assert.equal(error.retryable, false);
  assert.equal(calls.length, 0);
});

function dropboxCredential(): string {
  const id = uniq();
  return stored("dropbox", {
    appKey: "ak-" + id,
    appSecret: "as-" + id,
    refreshToken: "rt-" + id
  });
}

test("dropbox: refresh failure, scope, dead token, 409, 429, 5xx classify distinctly", async () => {
  const refreshFail = setup(
    () => ({ status: 400, json: { error: "invalid_grant" } }),
    { dropbox: dropboxCredential() }
  );
  await expectToolCode(
    refreshFail.tools.call("dropbox_account", {}, refreshFail.ctx),
    "dropbox_reconnect"
  );

  const api = (status: number, json: unknown): Handler =>
    (call) =>
      call.url.includes("oauth2/token")
        ? { status: 200, json: { access_token: "dt", expires_in: 14400 } }
        : { status, json };

  const scope = setup(api(401, { error: { ".tag": "missing_scope" } }), {
    dropbox: dropboxCredential()
  });
  const scopeError = await expectToolCode(
    scope.tools.call("dropbox_account", {}, scope.ctx),
    "dropbox_missing_permission",
    /missing a scope/
  );
  assert.equal(scopeError.action, "reconnect_dropbox");
  // missing_scope must not trigger a token re-mint retry.
  assert.equal(scope.calls.filter((call) => call.url.includes("oauth2/token")).length, 1);

  const dead = setup(api(401, { error: { ".tag": "invalid_access_token" } }), {
    dropbox: dropboxCredential()
  });
  await expectToolCode(dead.tools.call("dropbox_account", {}, dead.ctx), "dropbox_reconnect");
  // A plain 401 re-mints once before giving up.
  assert.equal(dead.calls.filter((call) => call.url.includes("oauth2/token")).length, 2);

  for (const entry of [
    { status: 409, json: { error_summary: "path/not_found" }, code: "dropbox_not_found", retryable: false },
    { status: 429, json: {}, code: "dropbox_rate_limited", retryable: true },
    { status: 500, json: { error_summary: "internal" }, code: "dropbox_request_failed", retryable: true }
  ]) {
    const { tools, ctx } = setup(api(entry.status, entry.json), { dropbox: dropboxCredential() });
    const error = await expectToolCode(tools.call("dropbox_account", {}, ctx), entry.code);
    assert.equal(error.retryable, entry.retryable, entry.code);
  }

  for (const entry of [
    { status: 409, code: "dropbox_not_found" },
    { status: 500, code: "dropbox_request_failed" }
  ]) {
    const { tools, ctx } = setup(api(entry.status, { error_summary: "no" }), {
      dropbox: dropboxCredential()
    });
    await expectToolCode(
      tools.call("dropbox_read_file", { path: "/notes.txt" }, ctx),
      entry.code
    );
  }
});

function boxCredential(): string {
  const id = uniq();
  return stored("box", {
    clientId: "cid-" + id,
    clientSecret: "sec-" + id,
    enterpriseId: "ent-" + id
  });
}

test("box: mint failure and 403/404/409/429/5xx classify distinctly", async () => {
  const mintFail = setup(() => ({ status: 401, json: { error: "invalid_client" } }), {
    box: boxCredential()
  });
  await expectToolCode(mintFail.tools.call("box_me", {}, mintFail.ctx), "box_reconnect");

  const api = (status: number): Handler =>
    (call) =>
      call.url.includes("oauth2/token")
        ? { status: 200, json: { access_token: "bt", expires_in: 3600 } }
        : { status, json: { message: "box says no" } };

  for (const entry of [
    { status: 403, code: "box_missing_permission", retryable: false },
    { status: 404, code: "box_not_found", retryable: false },
    { status: 409, code: "box_conflict", retryable: false },
    { status: 429, code: "box_rate_limited", retryable: true },
    { status: 500, code: "box_request_failed", retryable: true }
  ]) {
    const { tools, ctx } = setup(api(entry.status), { box: boxCredential() });
    const error = await expectToolCode(tools.call("box_me", {}, ctx), entry.code);
    assert.equal(error.retryable, entry.retryable, entry.code);
  }
});

test("box file content/upload: 401, conflict and 5xx classify distinctly", async () => {
  const api = (status: number): Handler =>
    (call) =>
      call.url.includes("oauth2/token")
        ? { status: 200, json: { access_token: "bt", expires_in: 3600 } }
        : { status, json: { message: "box says no" } };

  for (const entry of [
    { status: 401, code: "box_reconnect", retryable: false },
    { status: 500, code: "box_error", retryable: true }
  ]) {
    const { tools, ctx, stale } = setup(api(entry.status), { box: boxCredential() });
    const error = await expectToolCode(
      tools.call("box_read_file", { fileId: "f1" }, ctx),
      entry.code,
      entry.status === 401 ? /reconnect Box/ : /could not download/
    );
    assert.equal(error.retryable, entry.retryable);
    if (entry.status === 401) assert.deepEqual(stale, ["box"]);
  }

  for (const entry of [
    { status: 409, code: "box_conflict", message: /already exists/ },
    { status: 401, code: "box_reconnect", message: /reconnect Box/ },
    { status: 500, code: "box_error", message: /upload failed/ }
  ]) {
    const { tools, ctx } = setup(api(entry.status), { box: boxCredential() });
    await expectToolCode(
      tools.call("box_upload_file", { name: "notes.txt", content: "hello" }, ctx),
      entry.code,
      entry.message
    );
  }
});

function zoomCredential(): string {
  const id = uniq();
  return stored("zoom", {
    accountId: "acc-" + id,
    clientId: "cid-" + id,
    clientSecret: "sec-" + id
  });
}

test("zoom: mint failure, scope code, 404, 429, 5xx classify distinctly", async () => {
  const mintFail = setup(() => ({ status: 401, json: { reason: "Invalid client" } }), {
    zoom: zoomCredential()
  });
  await expectToolCode(mintFail.tools.call("zoom_me", {}, mintFail.ctx), "zoom_reconnect");

  const api = (status: number, json: unknown): Handler =>
    (call) =>
      call.url.includes("zoom.us/oauth/token")
        ? { status: 200, json: { access_token: "zt", expires_in: 3600 } }
        : { status, json };

  for (const entry of [
    { status: 400, json: { code: 4711, message: "Invalid access token, does not contain scopes" }, code: "zoom_missing_permission", retryable: false },
    { status: 404, json: { code: 3001, message: "Meeting does not exist" }, code: "zoom_not_found", retryable: false },
    { status: 429, json: { code: 429, message: "too many" }, code: "zoom_rate_limited", retryable: true },
    { status: 500, json: { code: 500, message: "internal" }, code: "zoom_request_failed", retryable: true }
  ]) {
    const { tools, ctx } = setup(api(entry.status, entry.json), { zoom: zoomCredential() });
    const error = await expectToolCode(tools.call("zoom_me", {}, ctx), entry.code);
    assert.equal(error.retryable, entry.retryable, entry.code);
  }
});

/* ------------------------------------------------------- publish polling */
/** Advance the mocked 3s publish poll through all 20 attempts. */
async function tickPolls(): Promise<void> {
  for (let i = 0; i < 25; i++) {
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    mock.timers.tick(3000);
  }
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
}


test("instagram publish: ERROR status refuses; stuck processing reports unpublished", async () => {
  const handler = (statusCode: string): Handler =>
    (call) => {
      if (call.url.includes("/me?")) return { status: 200, json: { id: "1789" } };
      if (call.method === "POST" && call.url.endsWith("/1789/media")) {
        return { status: 200, json: { id: "container1" } };
      }
      return { status: 200, json: { status_code: statusCode } };
    };

  const errored = setup(handler("ERROR"), { instagram: "ig-x" });
  await assert.rejects(
    errored.tools.call(
      "instagram_publish",
      { mediaUrl: "https://cdn.example.com/a.jpg" },
      errored.ctx
    ),
    /Instagram could not process that media \(ERROR\)/
  );

  const stuck = setup(handler("IN_PROGRESS"), { instagram: "ig-x" });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = stuck.tools.call(
      "instagram_publish",
      { mediaUrl: "https://cdn.example.com/a.jpg" },
      stuck.ctx
    ) as Promise<{ published: boolean; containerId: string; status: string; note: string }>;
    await tickPolls();
    const result = await pending;
    assert.equal(result.published, false);
    assert.equal(result.containerId, "container1");
    assert.equal(result.status, "IN_PROGRESS");
    assert.match(result.note, /still processing/);
    // 20 polls, never a publish call.
    assert.equal(stuck.calls.filter((call) => call.url.includes("media_publish")).length, 0);
  } finally {
    mock.timers.reset();
  }
});

test("threads publish: ERROR status refuses; stuck processing reports unpublished", async () => {
  const handler = (status: string): Handler =>
    (call) => {
      if (call.url.includes("/me?")) return { status: 200, json: { id: "u1" } };
      if (call.method === "POST" && call.url.endsWith("/u1/threads")) {
        return { status: 200, json: { id: "container1" } };
      }
      return { status: 200, json: { status } };
    };

  const errored = setup(handler("EXPIRED"), { threads: "th-x" });
  await assert.rejects(
    errored.tools.call("threads_publish", { text: "hello" }, errored.ctx),
    /Threads could not process that post \(EXPIRED\)/
  );

  const stuck = setup(handler("IN_PROGRESS"), { threads: "th-x" });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = stuck.tools.call("threads_publish", { text: "hello" }, stuck.ctx) as Promise<{
      published: boolean;
      containerId: string;
      status: string;
    }>;
    await tickPolls();
    const result = await pending;
    assert.deepEqual(
      { published: result.published, containerId: result.containerId, status: result.status },
      { published: false, containerId: "container1", status: "IN_PROGRESS" }
    );
    assert.equal(stuck.calls.filter((call) => call.url.includes("threads_publish")).length, 0);
  } finally {
    mock.timers.reset();
  }
});

test("facebook: page id derived from token when not stored; missing id is honest", async () => {
  const credential = encodeConnectorCredential("facebook", { token: "page-token" });

  const missing = setup(() => ({ status: 200, json: {} }), { facebook: credential });
  await assert.rejects(
    missing.tools.call("facebook_page", {}, missing.ctx),
    /Facebook did not return a Page id/
  );

  const derived = setup(
    (call) =>
      call.url.includes("/me?")
        ? { status: 200, json: { id: "22222" } }
        : { status: 200, json: { id: "22222", name: "Blud Page", fan_count: 3 } },
    { facebook: credential }
  );
  const page = (await derived.tools.call("facebook_page", {}, derived.ctx)) as {
    id: string;
    name: string;
  };
  assert.equal(page.id, "22222");
  assert.equal(page.name, "Blud Page");
  assert.ok(derived.calls.some((call) => call.url.includes("/22222?")));
});

test("facebook create post: bad schedule refused; valid schedule sends unpublished form", async () => {
  const credential = stored("facebook", { token: "page-token", pageId: "11111" });
  const { tools, ctx, calls } = setup(() => ({ status: 200, json: { id: "11111_9" } }), {
    facebook: credential
  });
  await assert.rejects(
    tools.call("facebook_create_post", { message: "hi", scheduledAt: "next friday-ish" }, ctx),
    /scheduledAt must be an ISO date-time/
  );
  assert.equal(calls.length, 0);

  const when = "2027-01-01T15:00:00Z";
  const result = (await tools.call(
    "facebook_create_post",
    { message: "hi", scheduledAt: when },
    ctx
  )) as { posted: boolean; scheduled: boolean; postId: string };
  assert.deepEqual(result, { posted: false, scheduled: true, postId: "11111_9" });
  const form = new URLSearchParams(String(calls[0]?.body));
  assert.equal(form.get("published"), "false");
  assert.equal(
    form.get("scheduled_publish_time"),
    String(Math.floor(Date.parse(when) / 1000))
  );
});

test("whatsapp template: body parameters map into the template component", async () => {
  const credential = stored("whatsapp", { token: "wa-x", phoneNumberId: "99999" });
  const { tools, ctx, calls } = setup(
    () => ({ status: 200, json: { messages: [{ id: "wamid.9" }] } }),
    { whatsapp: credential }
  );
  const result = (await tools.call(
    "whatsapp_send_template",
    { to: "+15551234567", template: "order_update", parameters: ["Ada", "123"] },
    ctx
  )) as { accepted: boolean; messageId: string };
  assert.deepEqual(result, { accepted: true, messageId: "wamid.9" });
  const body = calls[0]?.body as {
    template: { components: { parameters: { type: string; text: string }[] }[] };
  };
  assert.deepEqual(body.template.components[0]?.parameters, [
    { type: "text", text: "Ada" },
    { type: "text", text: "123" }
  ]);
});

/* ----------------------------------------------------- huggingface writes */

test("hf upload: exactly-one-of, invalid base64, oversized, and spaced base64", async () => {
  const { tools, ctx, calls } = setup(() => ({ status: 200, json: { commitOid: "abc123" } }), {
    huggingface: "hf_x"
  });
  await assert.rejects(
    tools.call("hf_upload_file", { repo: "owner/repo", path: "README.md" }, ctx),
    /provide exactly one of content/
  );
  await assert.rejects(
    tools.call(
      "hf_upload_file",
      { repo: "owner/repo", path: "README.md", content: "hi", contentBase64: "aGk=" },
      ctx
    ),
    /provide exactly one of content/
  );
  await assert.rejects(
    tools.call(
      "hf_upload_file",
      { repo: "owner/repo", path: "data.bin", contentBase64: "not!base64!" },
      ctx
    ),
    /contentBase64 is not valid base64/
  );
  await assert.rejects(
    tools.call(
      "hf_upload_file",
      { repo: "owner/repo", path: "big.txt", content: "x".repeat(5_600_000) },
      ctx
    ),
    /file is too large for one upload \(max 5 MB\)/
  );
  assert.equal(calls.length, 0);

  const uploaded = (await tools.call(
    "hf_upload_file",
    { repo: "owner/repo", path: "hello.txt", contentBase64: "aGVs bG8=" },
    ctx
  )) as { commit: string; path: string };
  assert.equal(uploaded.commit, "abc123");
  assert.equal(uploaded.path, "hello.txt");
  // Whitespace is stripped before the commit payload is built.
  assert.match(String(calls[0]?.body), /aGVsbG8=/);
});

test("hf settings/merge/grant/space-env happy paths shape their results", async () => {
  const { tools, ctx, calls } = setup(() => ({ status: 200, json: {} }), {
    huggingface: "hf_x"
  });
  const settings = (await tools.call(
    "hf_update_repo_settings",
    { repo: "owner/repo", gated: "auto" },
    ctx
  )) as { settings: Record<string, unknown> };
  assert.deepEqual(settings.settings, { gated: "auto" });
  assert.deepEqual(calls.at(-1)?.body, { gated: "auto" });

  const merged = (await tools.call(
    "hf_merge_discussion",
    { repo: "owner/repo", num: 2, confirm: true },
    ctx
  )) as Record<string, unknown>;
  assert.deepEqual(merged, { repo: "owner/repo", num: 2, merged: true });

  const granted = (await tools.call(
    "hf_handle_access_request",
    { repo: "owner/repo", action: "grant", user: "ada" },
    ctx
  )) as Record<string, unknown>;
  assert.deepEqual(granted, { repo: "owner/repo", user: "ada", action: "grant", done: true });
  assert.ok(calls.at(-1)?.url.endsWith("/user-access-request/grant"));

  const deleted = (await tools.call(
    "hf_space_variables",
    { repo: "owner/space", action: "delete", key: "MY_VAR" },
    ctx
  )) as Record<string, unknown>;
  assert.deepEqual(deleted, { repo: "owner/space", key: "MY_VAR", deleted: true });
  assert.equal(calls.at(-1)?.method, "DELETE");
});

/* ------------------------------------------------------ argument validation */

test("validation: bad arguments refused with specific copy and no provider call", async () => {
  const tokens: Record<string, string> = {
    notion: "ntn_x",
    telegram: "123:secret",
    spotify: "sp-x",
    google_gmail: "g-x",
    google_calendar: "g-x",
    huggingface: "hf_x",
    shopify: stored("shopify", { shop: "demo.myshopify.com", token: "shpat_x" }),
    bitbucket: stored("bitbucket", { email: "g@example.com", token: "bb", workspace: "ws" }),
    trello: stored("trello", { apiKey: "k", token: "t" }),
    airtable: "pat-x",
    asana: "asana-x",
    zoom: zoomCredential()
  };
  const cases: { tool: string; args: Record<string, unknown>; message: RegExp }[] = [
    { tool: "notion_get_page", args: { pageId: "not-a-uuid" }, message: /pageId must be a Notion page id/ },
    { tool: "telegram_send_message", args: { chatId: "someone", text: "hi" }, message: /chatId must be a numeric chat id or @channelusername/ },
    { tool: "spotify_top_tracks", args: { timeRange: "all_time" }, message: /timeRange must be short_term, medium_term or long_term/ },
    { tool: "gmail_send", args: { to: "not-an-email", subject: "s", body: "b" }, message: /to must be an email address/ },
    { tool: "google_calendar_list_events", args: { timeMin: "next week" }, message: /timeMin must be an ISO datetime/ },
    { tool: "google_calendar_create_event", args: { summary: "s", start: "soon", end: "later" }, message: /start and end must be ISO datetimes/ },
    { tool: "hf_model_info", args: { model: "bad id!" }, message: /model must be a Hugging Face id/ },
    { tool: "hf_search_models", args: { sort: "newest" }, message: /sort must be one of downloads, likes, lastModified, trendingScore/ },
    { tool: "hf_search_models", args: { task: "Text Generation" }, message: /task must be a pipeline tag/ },
    { tool: "hf_create_repo", args: { repo: "justowner" }, message: /repo must be owner\/name so the namespace is explicit/ },
    { tool: "hf_create_repo", args: { repo: "owner/space", repoType: "space", sdk: "vue" }, message: /sdk must be gradio, streamlit, docker or static/ },
    { tool: "hf_update_repo_settings", args: { repo: "owner/repo", gated: "sometimes" }, message: /gated must be "auto", "manual" or false/ },
    { tool: "hf_update_repo_settings", args: { repo: "owner/repo" }, message: /nothing to update: pass private and\/or gated/ },
    { tool: "hf_delete_repo", args: { repo: "justowner" }, message: /repo must be owner\/name, got: justowner/ },
    { tool: "hf_org_members", args: { org: "bad org!" }, message: /org must be a plain name/ },
    { tool: "hf_collection_info", args: { slug: "noslash" }, message: /slug must be owner\/collection-slug/ },
    { tool: "hf_paper_info", args: { paper: "not-arxiv" }, message: /paper must be an arXiv id/ },
    { tool: "hf_add_collection_item", args: { slug: "owner/coll", itemType: "video", itemId: "x" }, message: /itemType must be model, dataset, space or paper/ },
    { tool: "hf_create_branch", args: { repo: "owner/repo", branch: "../evil" }, message: /branch name is not valid/ },
    { tool: "hf_list_discussions", args: { repo: "owner/repo", status: "archived" }, message: /status must be open, closed, merged or all/ },
    { tool: "hf_close_discussion", args: { repo: "owner/repo", num: 1, status: "merged" }, message: /status must be closed or open/ },
    { tool: "hf_list_access_requests", args: { repo: "owner/repo", status: "waiting" }, message: /status must be pending, accepted or rejected/ },
    { tool: "hf_handle_access_request", args: { repo: "owner/repo", action: "ignore", user: "ada" }, message: /action must be accept, cancel, reject or grant/ },
    { tool: "hf_space_variables", args: { repo: "owner/space", action: "rename" }, message: /action must be list, set or delete/ },
    { tool: "hf_space_variables", args: { repo: "owner/space", action: "set", key: "9bad", value: "v" }, message: /key must be an env-style name/ },
    { tool: "hf_space_variables", args: { repo: "owner/space", action: "set", key: "GOOD_KEY" }, message: /value is required \(max 8192 chars\)/ },
    { tool: "hf_org_member_role", args: { org: "org", user: "ada", role: "owner" }, message: /role must be admin, write, contributor or read/ },
    { tool: "shopify_update_product", args: { productId: "gid://shopify/Product/1", status: "hidden" }, message: /status must be ACTIVE, DRAFT or ARCHIVED/ },
    { tool: "bitbucket_merge_pr", args: { repo: "repo", prId: 1, confirm: true, strategy: "rebase" }, message: /strategy must be merge_commit, squash or fast_forward/ },
    { tool: "trello_update_card", args: { cardId: "c1" }, message: /Give something to update/ },
    { tool: "airtable_create_records", args: { baseId: "app1", table: "People", records: [] }, message: /records must be an array of 1-10 objects/ },
    { tool: "airtable_create_records", args: { baseId: "app1", table: "People", records: ["nope"] }, message: /each record must be an object/ },
    { tool: "asana_update_task", args: { taskGid: "t1" }, message: /Give name, completed and\/or dueOn to update/ },
    { tool: "zoom_update_meeting", args: { meetingId: "123" }, message: /Give topic, startTime and\/or duration to update/ }
  ];
  const { tools, ctx, calls } = setup(() => ({ status: 200, json: {} }), tokens);
  for (const entry of cases) {
    await assert.rejects(
      tools.call(entry.tool, entry.args, ctx),
      entry.message,
      entry.tool + " " + JSON.stringify(entry.args)
    );
  }
  assert.equal(calls.length, 0, "validation must refuse before any provider request");
});

test("validation: repoType, delete-collection confirm slug, bitbucket workspace", async () => {
  const { tools, ctx, calls } = setup(() => ({ status: 200, json: {} }), {
    huggingface: "hf_x",
    bitbucket: stored("bitbucket", { email: "g@example.com", token: "bb" })
  });
  await assert.rejects(
    tools.call("hf_create_repo", { repo: "owner/repo", repoType: "modelz" }, ctx),
    /repoType must be model, dataset or space/
  );
  const confirmError = await expectToolCode(
    tools.call(
      "hf_delete_collection",
      { slug: "owner/coll", confirm: true, confirmSlug: "owner/other" },
      ctx
    ),
    "confirmation_required",
    /confirmSlug must exactly repeat the slug/
  );
  assert.equal(confirmError.retryable, false);
  await assert.rejects(
    tools.call("bitbucket_repos", {}, ctx),
    /No Bitbucket workspace given/
  );
  assert.equal(calls.length, 0);
});
