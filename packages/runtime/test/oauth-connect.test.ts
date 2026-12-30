import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  Agent,
  EchoModel,
  FileStore,
  ToolRegistry,
  loadConfig,
  registerConnectorTools,
  type ConnectorFetch
} from "@blud/core";
import {
  OAUTH_PROVIDERS,
  encodeOAuthCredential,
  parseOAuthCredential
} from "@blud/core/tools/oauth.js";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { Connections } from "@blud/runtime/connections.js";
import {
  ConnectorService,
  ConnectorServiceError
} from "@blud/runtime/connectors.js";
import { createRuntimeServer, type ServerDeps } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

const REDIRECT = "https://blud.example.com/v1/connectors/spotify/oauth/callback";
const redirectFor = (id: string): string =>
  "https://blud.example.com/v1/connectors/" + id + "/oauth/callback";

/** Operator env with every OAuth app configured (shared apps share vars). */
function fullEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const provider of Object.values(OAUTH_PROVIDERS)) {
    if (!provider) continue;
    env[provider.clientIdEnv] = "cid";
    env[provider.clientSecretEnv] = "csecret";
  }
  return env;
}

interface Call {
  url: string;
  method: string;
  body: string;
  authorization: string;
}

interface MockState {
  /** Token-endpoint HTTP status override (exchange/refresh failure). */
  tokenStatus: number;
  /** Verify-endpoint failure switch. */
  verifyFails: boolean;
  revokeStatus: number;
  revokeThrows: boolean;
  /** Refresh response omits refresh_token (provider does not rotate). */
  refreshKeepsToken: boolean;
  refreshOmitsScope: boolean;
}

function reply(url: string, status: number, json: unknown) {
  const text = JSON.stringify(json);
  return { url, status, contentType: "application/json", text, truncated: false, bytes: text.length };
}

/**
 * Provider fetch mock routed by URL: OAuth token endpoints, revoke
 * endpoints and the verify endpoints verify() calls afterwards.
 */
function mockFetch(calls: Call[], state: MockState): ConnectorFetch {
  return async (url, options) => {
    calls.push({
      url,
      method: options.method ?? "GET",
      body: options.body ?? "",
      authorization: options.headers?.authorization ?? ""
    });
    const body = options.body ?? "";
    const isRefresh = body.includes("grant_type=refresh_token") || body.includes('"refresh_token"');
    // --- token endpoints ---
    if (url === "https://accounts.spotify.com/api/token") {
      if (state.tokenStatus !== 200)
        return reply(url, state.tokenStatus, {
          error: state.tokenStatus >= 500 ? "server_error" : "invalid_grant"
        });
      return reply(url, 200, {
        access_token: isRefresh ? "spot-access-2" : "spot-access",
        ...(isRefresh && state.refreshKeepsToken ? {} : { refresh_token: isRefresh ? "spot-refresh-2" : "spot-refresh" }),
        expires_in: 3600,
        ...(isRefresh && state.refreshOmitsScope ? {} : { scope: "user-read-private user-read-email user-top-read playlist-read-private playlist-read-collaborative playlist-modify-public playlist-modify-private user-library-read user-library-modify user-read-recently-played user-read-playback-state user-read-currently-playing user-read-playback-position user-modify-playback-state user-follow-read user-follow-modify ugc-image-upload" })
      });
    }
    if (url === "https://oauth2.googleapis.com/token") {
      if (state.tokenStatus !== 200) return reply(url, state.tokenStatus, { error: "invalid_grant" });
      return reply(url, 200, {
        access_token: isRefresh ? "ya29.fresh" : "ya29.first",
        ...(isRefresh && state.refreshKeepsToken ? {} : { refresh_token: isRefresh ? "1//rotated" : "1//first" }),
        expires_in: 3600,
        ...(isRefresh && state.refreshOmitsScope
          ? {}
          : { scope: "https://www.googleapis.com/auth/gmail.modify" })
      });
    }
    if (url === "https://api.notion.com/v1/oauth/token") {
      if (state.tokenStatus !== 200) return reply(url, state.tokenStatus, { error: "invalid_grant" });
      return reply(url, 200, {
        access_token: "ntn_oauth",
        workspace_id: "ws-1",
        workspace_name: "Acme"
      });
    }
    if (url === "https://demo.myshopify.com/admin/oauth/access_token") {
      if (state.tokenStatus !== 200) return reply(url, state.tokenStatus, { error: "invalid_grant" });
      return reply(url, 200, { access_token: "shpat_oauth", scope: "read_products,write_products" });
    }
    if (url === "https://slack.com/api/oauth.v2.access") {
      if (state.tokenStatus !== 200) return reply(url, state.tokenStatus, { ok: false, error: "invalid_code" });
      return reply(url, 200, {
        ok: true,
        access_token: "xoxb-oauth",
        scope: "channels:read,chat:write",
        team: { id: "T1", name: "Acme" }
      });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      if (state.tokenStatus !== 200) return reply(url, state.tokenStatus, { error: "bad_verification_code" });
      return reply(url, 200, { access_token: "gho_oauth", scope: "repo,read:user" });
    }
    if (url === "https://graph.facebook.com/v22.0/oauth/access_token") {
      return reply(url, 200, { access_token: "fb-refreshed" });
    }
    // --- revoke endpoints ---
    if (url === "https://accounts.spotify.com/api/token/revoke") {
      return reply(url, state.revokeStatus, {});
    }
    if (url === "https://oauth2.googleapis.com/revoke") {
      return reply(url, state.revokeStatus, {});
    }
    if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) {
      if (state.verifyFails) return reply(url, 400, { error: { message: "No filter selected" } });
      return reply(url, 200, { items: [{ snippet: { title: "Chan" } }] });
    }
    if (url === "https://slack.com/api/auth.revoke") {
      if (state.revokeThrows) throw new Error("network down");
      return reply(url, state.revokeStatus, { ok: state.revokeStatus === 200 });
    }
    // --- verify endpoints ---
    if (url === "https://api.spotify.com/v1/me") {
      if (state.verifyFails) return reply(url, 401, { error: { message: "Invalid access token" } });
      return reply(url, 200, { display_name: "Spot User", id: "spot1" });
    }
    if (url.startsWith("https://gmail.googleapis.com/")) {
      if (state.verifyFails) return reply(url, 401, { error: { message: "unauthorized" } });
      return reply(url, 200, { emailAddress: "a@example.com" });
    }
    if (url === "https://api.notion.com/v1/users/me") {
      if (state.verifyFails) return reply(url, 401, { code: "unauthorized" });
      return reply(url, 200, { name: "Notion Bot" });
    }
    if (url.startsWith("https://demo.myshopify.com/admin/api/")) {
      if (state.verifyFails) return reply(url, 401, { errors: "Invalid API key" });
      return reply(url, 200, {
        data: { shop: { name: "Demo", myshopifyDomain: "demo.myshopify.com", currencyCode: "USD", plan: { displayName: "Basic" } } }
      });
    }
    if (url === "https://slack.com/api/auth.test") {
      if (state.verifyFails) return reply(url, 200, { ok: false, error: "invalid_auth" });
      return reply(url, 200, { ok: true, team: "Acme", user: "blud" });
    }
    return reply(url, 404, { error: "unexpected url in test: " + url });
  };
}

interface ServiceHarness {
  service: ConnectorService;
  connections: Connections;
  env: Record<string, string | undefined>;
  calls: Call[];
  logs: string[];
  state: MockState;
  githubTokens: string[];
  setNow(value: number): void;
  close(): Promise<void>;
}

async function serviceHarness(env: Record<string, string | undefined>): Promise<ServiceHarness> {
  const root = await mkdtemp(join(tmpdir(), "blud-oauth-"));
  const connections = new Connections(join(root, "connections.db"), { key: Buffer.alloc(32, 7) });
  const calls: Call[] = [];
  const logs: string[] = [];
  const githubTokens: string[] = [];
  const state: MockState = {
    tokenStatus: 200,
    verifyFails: false,
    revokeStatus: 200,
    revokeThrows: false,
    refreshKeepsToken: false,
    refreshOmitsScope: false
  };
  let now = 1_700_000_000_000;
  const service = new ConnectorService({
    connections,
    env,
    fetchFn: mockFetch(calls, state),
    verifyGitHubToken: async (token) => {
      githubTokens.push(token);
      return token === "gho_oauth" || token === "ghp_paste" ? { login: "octo", scopes: ["repo"] } : null;
    },
    log: (message) => logs.push(message),
    now: () => now
  });
  return {
    service,
    connections,
    env,
    calls,
    logs,
    state,
    githubTokens,
    setNow(value: number) {
      now = value;
    },
    async close() {
      await rm(root, { recursive: true, force: true });
    }
  };
}

function stateOf(authorizeUrl: string): string {
  return new URL(authorizeUrl).searchParams.get("state") ?? "";
}

async function assertServiceError(
  promise: Promise<unknown> | (() => unknown),
  status: number,
  code: string
): Promise<ConnectorServiceError> {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    assert.ok(error instanceof ConnectorServiceError, String(error));
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail("expected ConnectorServiceError " + code);
}

/* ------------------------------------------------------------------ catalog */

test("oauth catalog: connectMethod/oauth fields and entry semantics", async () => {
  const h = await serviceHarness({});
  try {
    const spotify = h.service.entry("acct", "spotify");
    assert.equal(spotify.connectMethod, "oauth");
    assert.equal(spotify.status, "needs_setup", "direct entry: oauth app unconfigured");
    assert.equal(spotify.legacy, false);
    assert.equal("tokenPaste" in spotify, false, "no paste field anywhere");
    assert.equal("credentialFields" in spotify, false, "no paste form fields");
    assert.deepEqual(spotify.oauth, {
      ready: false,
      appUrl: "https://developer.spotify.com/dashboard/create",
      redirectPath: "/v1/connectors/spotify/oauth/callback",
      env: ["SPOTIFY_OAUTH_CLIENT_ID", "SPOTIFY_OAUTH_CLIENT_SECRET"]
    });
    const shopify = h.service.entry("acct", "shopify");
    assert.equal(shopify.oauth?.needsShop, true);
    assert.equal(shopify.status, "needs_setup");

    const telegram = h.service.entry("acct", "telegram");
    assert.equal(telegram.connectMethod, "oauth");
    assert.equal(telegram.legacy, false);
    assert.equal(telegram.oauth?.ready, false, "hidden until operator env incl. bot token");
    assert.deepEqual(telegram.oauth?.env, [
      "TELEGRAM_OAUTH_CLIENT_ID",
      "TELEGRAM_OAUTH_CLIENT_SECRET",
      "TELEGRAM_BOT_TOKEN"
    ]);
    assert.equal(telegram.status, "needs_setup");
    const openai = h.service.entry("acct", "openai_compatible");
    assert.equal(openai.connectMethod, "legacy");
    assert.equal(openai.legacy, true);
    assert.equal(openai.oauth, null);
    assert.equal(openai.status, "needs_setup");

    // Half-configured (id only) is still not ready.
    h.env.SPOTIFY_OAUTH_CLIENT_ID = "cid";
    assert.equal(h.service.entry("acct", "spotify").oauth?.ready, false);
    h.env.SPOTIFY_OAUTH_CLIENT_SECRET = "csecret";
    const ready = h.service.entry("acct", "spotify");
    assert.equal(ready.oauth?.ready, true);
    assert.equal(ready.status, "available");

    // An already-stored credential beats needs_setup: connected is
    // connected, even with the operator env absent.
    h.connections.set("acct", "notion", "ntn_paste", "Notion Bot", []);
    const notion = h.service.entry("acct", "notion");
    assert.equal(notion.status, "connected");
    assert.equal(notion.oauth?.ready, false);
    assert.equal(notion.connectMethod, "oauth");

    // HF access-level fields ride the entry when connected.
    h.connections.set("acct", "huggingface", "hf_read", "vectolith", ["access:read"]);
    const hfRead = h.service.entry("acct", "huggingface");
    assert.equal(hfRead.accessLevel, "read");
    assert.match(hfRead.accessWarning ?? "", /read-only/);
    assert.match(hfRead.accessWarning ?? "", /Reconnect via OAuth granting write\/admin/);
    assert.doesNotMatch(hfRead.accessWarning ?? "", /write\/admin token/);
    h.connections.set("acct", "huggingface", "hf_admin", "vectolith", ["access:admin"]);
    const hfAdmin = h.service.entry("acct", "huggingface");
    assert.equal(hfAdmin.accessLevel, "admin");
    assert.equal(hfAdmin.accessWarning, undefined);
    h.connections.set("acct", "huggingface", "hf_write", "vectolith", ["access:write"]);
    assert.equal(h.service.entry("acct", "huggingface").accessLevel, "write");
  } finally {
    await h.close();
  }
});

test("oauth-only catalog: hiding, legacy wired stays, paste refused, github id-only", async () => {
  const h = await serviceHarness({});
  try {
    // Nothing configured, nothing connected: catalog is empty — no
    // needs_setup entries, no legacyOnly entries.
    assert.deepEqual(h.service.catalog("acct"), []);

    // Configuring one operator app offers exactly that connector.
    h.env.SPOTIFY_OAUTH_CLIENT_ID = "cid";
    assert.deepEqual(h.service.catalog("acct"), [], "half-configured stays hidden");
    h.env.SPOTIFY_OAUTH_CLIENT_SECRET = "csecret";
    const offered = h.service.catalog("acct");
    assert.deepEqual(offered.map((entry) => entry.id), ["spotify"]);
    assert.equal(offered[0]?.status, "available");

    // GitHub is ready with the client id alone (device sign-in).
    h.env.GITHUB_CLIENT_ID = "gh-cid";
    const github = h.service.entry("acct", "github");
    assert.equal(github.oauth?.ready, true);
    assert.equal(github.oauth?.deviceFlow, true);
    assert.equal(github.status, "available");
    assert.deepEqual(
      h.service.catalog("acct").map((entry) => entry.id),
      ["github", "spotify"]
    );
    // ...but the authorization-code start still needs the secret,
    // and says device sign-in is the way instead.
    const githubStart = await assertServiceError(
      () => h.service.startOAuth("acct", "github", { redirectUri: redirectFor("github") }),
      409,
      "oauth_not_configured"
    );
    assert.match(githubStart.message, /device sign-in is available instead/);
    assert.doesNotMatch(githubStart.message, /pasted token/);

    // Legacy wired: a stored telegram credential stays in the
    // catalog, testable via freshToken, and disconnectable — then
    // it leaves the catalog again.
    h.connections.set("acct", "telegram", "123:bot-token", "@bludbot", []);
    const withLegacy = h.service.catalog("acct");
    const telegram = withLegacy.find((entry) => entry.id === "telegram");
    assert.equal(telegram?.status, "connected");
    assert.equal(telegram?.legacy, false);
    assert.equal(telegram?.connectMethod, "oauth");
    assert.equal(await h.service.freshToken("acct", "telegram"), "123:bot-token");
    // Another account does not see it.
    assert.equal(
      h.service.catalog("other").some((entry) => entry.id === "telegram"),
      false
    );
    const removed = h.service.disconnect("acct", "telegram");
    assert.equal(removed.removed, true);
    assert.equal(removed.connector.status, "needs_setup", "direct entry stays truthful");
    assert.equal(
      h.service.catalog("acct").some((entry) => entry.id === "telegram"),
      false
    );

    // A pasted credential on an OAuth platform (stored before the
    // OAuth-only rule) also stays visible with env absent.
    h.connections.set("acct", "notion", "ntn_paste", "Notion Bot", []);
    const notion = h.service.catalog("acct").find((entry) => entry.id === "notion");
    assert.equal(notion?.status, "connected");
    assert.equal(notion?.oauth?.ready, false);
    assert.equal(await h.service.freshToken("acct", "notion"), "ntn_paste");

    // Paste connect is refused for OAuth and legacy platforms alike,
    // stores nothing, and leaves the wired credential untouched.
    const pasteOauth = await assertServiceError(
      h.service.connect("acct", "spotify", { token: "spot-paste" }),
      410,
      "oauth_only"
    );
    assert.match(pasteOauth.message, /OAuth sign-in only/);
    assert.equal(h.connections.get("acct", "spotify"), undefined);
    const pasteLegacy = await assertServiceError(
      h.service.connect("acct", "telegram", { token: "123:bot-token" }),
      410,
      "oauth_only"
    );
    assert.match(pasteLegacy.message, /OAuth sign-in only/);
    assert.equal(h.connections.get("acct", "telegram"), undefined);
    await assertServiceError(h.service.connect("acct", "notion", { token: "ntn_new" }), 410, "oauth_only");
    assert.equal(await h.service.freshToken("acct", "notion"), "ntn_paste", "wired credential untouched");
    await assertServiceError(h.service.connect("acct", "nope", { token: "x" }), 404, "connector_unknown");
  } finally {
    await h.close();
  }
});

/* -------------------------------------------------------------------- start */

test("secret-optional catalog: client id alone offers Linear/Trello/Calendly/Todoist", async () => {
  const h = await serviceHarness({});
  try {
    // No env: all four hidden.
    assert.deepEqual(h.service.catalog("acct"), []);
    h.env.LINEAR_OAUTH_CLIENT_ID = "lin-cid";
    h.env.TRELLO_OAUTH_CLIENT_ID = "tre-cid";
    h.env.CALENDLY_OAUTH_CLIENT_ID = "cal-cid";
    h.env.TODOIST_OAUTH_CLIENT_ID = "tod-cid";
    // Client id alone (no secret anywhere) makes each ready and
    // catalog-visible as available.
    for (const id of ["linear", "trello", "calendly", "todoist"] as const) {
      const entry = h.service.entry("acct", id);
      assert.equal(entry.oauth?.ready, true, id);
      assert.equal(entry.status, "available", id);
      // Start succeeds secretless and always carries PKCE S256.
      const started = h.service.startOAuth("acct", id, { redirectUri: redirectFor(id) });
      const url = new URL(started.authorizeUrl);
      assert.equal(url.searchParams.get("code_challenge_method"), "S256", id);
      assert.ok(url.searchParams.get("code_challenge"), id);
    }
    assert.deepEqual(
      h.service.catalog("acct").map((entry) => entry.id).sort(),
      ["calendly", "linear", "todoist", "trello"]
    );
    // A non-secret-optional provider with id only stays hidden and
    // its start still refuses with oauth_not_configured.
    h.env.SPOTIFY_OAUTH_CLIENT_ID = "cid";
    assert.equal(h.service.entry("acct", "spotify").oauth?.ready, false);
    await assertServiceError(
      () => h.service.startOAuth("acct", "spotify", { redirectUri: redirectFor("spotify") }),
      409,
      "oauth_not_configured"
    );
  } finally {
    await h.close();
  }
});

test("oauth start: authorize URL, PKCE, state, shop, classified failures", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    const { authorizeUrl } = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    const url = new URL(authorizeUrl);
    assert.equal(url.origin + url.pathname, "https://accounts.spotify.com/authorize");
    assert.equal(url.searchParams.get("client_id"), "cid");
    assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("scope"), "user-read-private user-read-email user-top-read playlist-read-private playlist-read-collaborative playlist-modify-public playlist-modify-private user-library-read user-library-modify user-read-recently-played user-read-playback-state user-read-currently-playing user-read-playback-position user-modify-playback-state user-follow-read user-follow-modify ugc-image-upload");
    const state = url.searchParams.get("state") ?? "";
    assert.ok(state.length >= 43, "32 random bytes, base64url");
    assert.ok(url.searchParams.get("code_challenge"), "PKCE challenge present");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");

    const second = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    assert.notEqual(stateOf(second.authorizeUrl), state, "fresh state per start");

    // Non-PKCE provider: no challenge params.
    const notion = new URL(
      h.service.startOAuth("acct", "notion", { redirectUri: redirectFor("notion") }).authorizeUrl
    );
    assert.equal(notion.searchParams.get("code_challenge"), null);
    assert.equal(notion.searchParams.get("owner"), "user");

    // Shopify needs a shop; bare names and URLs normalize to the domain.
    await assertServiceError(
      () => h.service.startOAuth("acct", "shopify", { redirectUri: redirectFor("shopify") }),
      400,
      "oauth_shop_required"
    );
    await assertServiceError(
      () => h.service.startOAuth("acct", "shopify", { shop: "not a shop!", redirectUri: redirectFor("shopify") }),
      400,
      "oauth_shop_required"
    );
    const shopify = h.service.startOAuth("acct", "shopify", {
      shop: "https://Demo.myshopify.com/admin",
      redirectUri: redirectFor("shopify")
    });
    assert.ok(shopify.authorizeUrl.startsWith("https://demo.myshopify.com/admin/oauth/authorize?"));
    const bare = h.service.startOAuth("acct", "shopify", {
      shop: "demo",
      redirectUri: redirectFor("shopify")
    });
    assert.ok(bare.authorizeUrl.startsWith("https://demo.myshopify.com/"));

    // Telegram OAuth app configured by fullEnv but operator bot
    // token missing: classified 409 naming TELEGRAM_BOT_TOKEN.
    const telegramStart = await assertServiceError(
      () => h.service.startOAuth("acct", "telegram", { redirectUri: redirectFor("telegram") }),
      409,
      "oauth_not_configured"
    );
    assert.match(telegramStart.message, /TELEGRAM_BOT_TOKEN/);
    await assertServiceError(
      () => h.service.startOAuth("acct", "plaid", { redirectUri: REDIRECT }),
      400,
      "oauth_not_supported"
    );
    await assertServiceError(
      () => h.service.startOAuth("acct", "nope", { redirectUri: REDIRECT }),
      404,
      "connector_unknown"
    );
  } finally {
    await h.close();
  }

  const bare = await serviceHarness({});
  try {
    const error = await assertServiceError(
      () => bare.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT }),
      409,
      "oauth_not_configured"
    );
    assert.equal(error.appUrl, "https://developer.spotify.com/dashboard/create");
    assert.deepEqual(error.env, ["SPOTIFY_OAUTH_CLIENT_ID", "SPOTIFY_OAUTH_CLIENT_SECRET"]);
    assert.match(error.message, /SPOTIFY_OAUTH_CLIENT_ID/);
  } finally {
    await bare.close();
  }
});

/* ----------------------------------------------------------------- callback */

test("oauth callback: exchange, PKCE verifier, verify, encrypted store, replay", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    const { authorizeUrl } = h.service.startOAuth("acct-1", "spotify", { redirectUri: REDIRECT });
    const challenge = new URL(authorizeUrl).searchParams.get("code_challenge");
    const entry = await h.service.handleOAuthCallback("spotify", {
      code: "code-1",
      state: stateOf(authorizeUrl),
      redirectUri: REDIRECT
    });
    assert.equal(entry.status, "connected");
    assert.equal(entry.accountLabel, "Spot User");

    const exchange = h.calls.find((call) => call.url === "https://accounts.spotify.com/api/token");
    assert.ok(exchange);
    const form = new URLSearchParams(exchange.body);
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("code"), "code-1");
    assert.equal(form.get("redirect_uri"), REDIRECT);
    const verifier = form.get("code_verifier") ?? "";
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
    // Spotify is basic-auth: secret rides the header, never the body.
    assert.ok(exchange.authorization.startsWith("Basic "));
    assert.ok(!exchange.body.includes("csecret"));

    const stored = h.connections.token("acct-1", "spotify") ?? "";
    const parsed = parseOAuthCredential(stored);
    assert.equal(parsed?.accessToken, "spot-access");
    assert.equal(parsed?.refreshToken, "spot-refresh");
    assert.ok((parsed?.expiresAt ?? 0) > Date.now());
    assert.deepEqual(h.connections.get("acct-1", "spotify")?.scopes, [
      "user-read-private", "user-read-email", "user-top-read", "playlist-read-private",
      "playlist-read-collaborative",
      "playlist-modify-public", "playlist-modify-private", "user-library-read",
      "user-library-modify", "user-read-recently-played", "user-read-playback-state",
      "user-read-currently-playing", "user-read-playback-position",
      "user-modify-playback-state", "user-follow-read", "user-follow-modify", "ugc-image-upload"
    ]);
    // The grant bound to acct-1 only.
    assert.equal(h.service.entry("acct-2", "spotify").status, "available");

    // State is single-use: replaying the callback is refused.
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        code: "code-1",
        state: stateOf(authorizeUrl),
        redirectUri: REDIRECT
      }),
      400,
      "oauth_state_invalid"
    );
  } finally {
    await h.close();
  }
});

test("oauth callback: state mismatch/expiry, denial, missing code, failures store nothing", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", { code: "c", state: "bogus", redirectUri: REDIRECT }),
      400,
      "oauth_state_invalid"
    );
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", { code: "c", redirectUri: REDIRECT }),
      400,
      "oauth_state_invalid"
    );

    // State minted for notion cannot complete spotify, and is consumed.
    const notion = h.service.startOAuth("acct", "notion", { redirectUri: redirectFor("notion") });
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        code: "c",
        state: stateOf(notion.authorizeUrl),
        redirectUri: REDIRECT
      }),
      400,
      "oauth_state_invalid"
    );
    await assertServiceError(
      h.service.handleOAuthCallback("notion", {
        code: "c",
        state: stateOf(notion.authorizeUrl),
        redirectUri: redirectFor("notion")
      }),
      400,
      "oauth_state_invalid"
    );

    // Expired state (11 minutes on).
    const stale = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    h.setNow(1_700_000_000_000 + 11 * 60 * 1000);
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        code: "c",
        state: stateOf(stale.authorizeUrl),
        redirectUri: REDIRECT
      }),
      400,
      "oauth_state_expired"
    );
    h.setNow(1_700_000_000_000);

    // Provider denial and missing code.
    const denied = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    const deniedError = await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        state: stateOf(denied.authorizeUrl),
        error: "access_denied",
        redirectUri: REDIRECT
      }),
      400,
      "oauth_denied"
    );
    assert.match(deniedError.message, /access_denied/);
    const codeless = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", { state: stateOf(codeless.authorizeUrl), redirectUri: REDIRECT }),
      400,
      "oauth_code_missing"
    );

    // Exchange failure: classified 502, nothing stored.
    h.state.tokenStatus = 400;
    const failed = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    const exchangeError = await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        code: "bad",
        state: stateOf(failed.authorizeUrl),
        redirectUri: REDIRECT
      }),
      502,
      "oauth_exchange_failed"
    );
    assert.equal(exchangeError.retryable, true);
    assert.equal(h.connections.get("acct", "spotify"), undefined);
    h.state.tokenStatus = 200;

    // Verify failure after a good exchange: nothing stored either.
    h.state.verifyFails = true;
    const unverified = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    await assert.rejects(
      h.service.handleOAuthCallback("spotify", {
        code: "code-2",
        state: stateOf(unverified.authorizeUrl),
        redirectUri: REDIRECT
      }),
      (error: unknown) => error instanceof ConnectorServiceError
    );
    assert.equal(h.connections.get("acct", "spotify"), undefined);
    h.state.verifyFails = false;

    // Operator env removed between start and callback.
    const orphaned = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    delete h.env.SPOTIFY_OAUTH_CLIENT_SECRET;
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        code: "code-3",
        state: stateOf(orphaned.authorizeUrl),
        redirectUri: REDIRECT
      }),
      409,
      "oauth_not_configured"
    );
  } finally {
    await h.close();
  }
});

test("oauth callback: shopify shop field, notion workspace extra, github raw-token verify", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    const shopify = h.service.startOAuth("acct", "shopify", {
      shop: "demo",
      redirectUri: redirectFor("shopify")
    });
    const shopEntry = await h.service.handleOAuthCallback("shopify", {
      code: "code",
      state: stateOf(shopify.authorizeUrl),
      redirectUri: redirectFor("shopify")
    });
    assert.equal(shopEntry.status, "connected");
    assert.equal(shopEntry.accountLabel, "Demo (demo.myshopify.com)");
    const shopStored = parseOAuthCredential(h.connections.token("acct", "shopify") ?? "");
    assert.equal(shopStored?.fields.shop, "demo.myshopify.com");
    assert.deepEqual(h.connections.get("acct", "shopify")?.scopes, ["read_products", "write_products"]);

    const notion = h.service.startOAuth("acct", "notion", { redirectUri: redirectFor("notion") });
    const notionEntry = await h.service.handleOAuthCallback("notion", {
      code: "code",
      state: stateOf(notion.authorizeUrl),
      redirectUri: redirectFor("notion")
    });
    assert.equal(notionEntry.accountLabel, "Notion Bot");
    const notionStored = parseOAuthCredential(h.connections.token("acct", "notion") ?? "");
    assert.equal(notionStored?.fields.workspace_id, "ws-1");
    assert.equal(notionStored?.fields.workspace_name, "Acme");

    const github = h.service.startOAuth("acct", "github", { redirectUri: redirectFor("github") });
    const githubEntry = await h.service.handleOAuthCallback("github", {
      code: "code",
      state: stateOf(github.authorizeUrl),
      redirectUri: redirectFor("github")
    });
    assert.equal(githubEntry.accountLabel, "octo");
    assert.deepEqual(h.githubTokens, ["gho_oauth"], "verify saw the raw token, not the envelope");
    assert.deepEqual(h.connections.get("acct", "github")?.scopes, ["repo", "read:user"]);
  } finally {
    await h.close();
  }
});

/* ---------------------------------------------------------------- freshToken */

test("oauth freshToken: passthrough cases and refresh rotation", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    assert.equal(await h.service.freshToken("acct", "spotify"), undefined, "no connection");

    h.connections.set("acct", "notion", "ntn_paste", "Notion Bot", []);
    assert.equal(await h.service.freshToken("acct", "notion"), "ntn_paste", "pasted token untouched");

    const healthy = encodeOAuthCredential(
      { accessToken: "ya29.healthy", refreshToken: "1//r", expiresAt: 1_700_000_000_000 + 3600_000 },
      {}
    );
    h.connections.set("acct", "google_gmail", healthy, "a@example.com", ["gmail.readonly"]);
    assert.equal(await h.service.freshToken("acct", "google_gmail"), healthy, "not expiring yet");
    assert.equal(h.calls.length, 0, "no refresh call");

    const noRefresh = encodeOAuthCredential(
      { accessToken: "ya29.old", expiresAt: 1_700_000_000_000 - 1000 },
      {}
    );
    h.connections.set("acct", "google_gmail", noRefresh, "a@example.com", []);
    assert.equal(await h.service.freshToken("acct", "google_gmail"), noRefresh, "nothing to refresh with");

    // Expiring within the window: refresh, rotate, preserve fields.
    const expiring = encodeOAuthCredential(
      {
        accessToken: "ya29.old",
        refreshToken: "1//first",
        expiresAt: 1_700_000_000_000 + 30_000,
        scope: "old-scope",
        extra: { account_id: "42" }
      },
      { workspace_id: "ws-9" }
    );
    h.connections.set("acct", "google_gmail", expiring, "a@example.com", ["old-scope"]);
    const fresh = (await h.service.freshToken("acct", "google_gmail")) ?? "";
    const parsed = parseOAuthCredential(fresh);
    assert.equal(parsed?.accessToken, "ya29.fresh");
    assert.equal(parsed?.refreshToken, "1//rotated");
    assert.equal(parsed?.fields.workspace_id, "ws-9");
    assert.equal(h.connections.token("acct", "google_gmail"), fresh, "rotated credential re-stored");
    assert.equal(h.connections.get("acct", "google_gmail")?.login, "a@example.com");
    assert.deepEqual(h.connections.get("acct", "google_gmail")?.scopes, [
      "https://www.googleapis.com/auth/gmail.modify"
    ]);

    // Provider does not rotate the refresh token / omits scope: keep both.
    h.state.refreshKeepsToken = true;
    h.state.refreshOmitsScope = true;
    const expiringAgain = encodeOAuthCredential(
      {
        accessToken: "ya29.old",
        refreshToken: "1//keep",
        expiresAt: 1_700_000_000_000,
        scope: "kept-scope"
      },
      {}
    );
    h.connections.set("acct", "google_gmail", expiringAgain, "a@example.com", ["kept-scope"]);
    const kept = parseOAuthCredential((await h.service.freshToken("acct", "google_gmail")) ?? "");
    assert.equal(kept?.refreshToken, "1//keep");
    assert.equal(kept?.scope, "kept-scope");
    h.state.refreshKeepsToken = false;
    h.state.refreshOmitsScope = false;
  } finally {
    await h.close();
  }
});

test("oauth freshToken: refresh failure marks stale and returns the old credential", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    const expiring = encodeOAuthCredential(
      { accessToken: "ya29.old", refreshToken: "1//dead", expiresAt: 1_700_000_000_000 - 5_000 },
      {}
    );
    h.connections.set("acct", "google_gmail", expiring, "a@example.com", []);
    h.state.tokenStatus = 400;
    assert.equal(await h.service.freshToken("acct", "google_gmail"), expiring);
    assert.equal(h.connections.get("acct", "google_gmail")?.stale, true);
    assert.match(h.logs.join("\n"), /OAuth token refresh failed/);
    h.state.tokenStatus = 200;

    // Operator env gone: cannot refresh. The access token is already
    // expired, so it is withheld (undefined) instead of handed out
    // to guarantee a 401 that would falsely mark the grant stale;
    // the stored credential itself is untouched.
    delete h.env.GOOGLE_OAUTH_CLIENT_ID;
    assert.equal(await h.service.freshToken("acct", "google_gmail"), undefined);
    assert.equal(h.connections.token("acct", "google_gmail"), expiring);

    // An OAuth envelope under a non-OAuth connector: passthrough.
    const telegramEnvelope = encodeOAuthCredential(
      { accessToken: "x", refreshToken: "y", expiresAt: 1_700_000_000_000 - 5_000 },
      {}
    );
    h.connections.set("acct", "telegram", telegramEnvelope, "@bot", []);
    // The mock token endpoint 404s (operator-config class, not a dead
    // grant): no stale mark, expired access token withheld.
    assert.equal(await h.service.freshToken("acct", "telegram"), undefined);
    assert.equal(h.connections.get("acct", "telegram")?.stale, false);
  } finally {
    await h.close();
  }
});

test("oauth test(): an expiring grant is refreshed before verification", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    await assertServiceError(h.service.test("acct", "google_gmail"), 409, "connector_not_connected");
    const expiring = encodeOAuthCredential(
      { accessToken: "ya29.old", refreshToken: "1//first", expiresAt: 1_700_000_000_000 - 5_000 },
      {}
    );
    h.connections.set("acct", "google_gmail", expiring, "a@example.com", []);
    const result = await h.service.test("acct", "google_gmail");
    assert.equal(result.ok, true);
    assert.equal(result.stale, false);
    const verify = h.calls.find((call) => call.url.startsWith("https://gmail.googleapis.com/"));
    assert.equal(verify?.authorization, "Bearer ya29.fresh");
  } finally {
    await h.close();
  }
});

/* --------------------------------------------------------------- disconnect */

test("oauth disconnect: best-effort revoke, local delete always wins", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    const grant = encodeOAuthCredential({ accessToken: "xoxb-oauth" }, { team_id: "T1" });
    h.connections.set("acct", "slack", grant, "blud @ Acme", ["channels:read"]);
    const removed = await h.service.disconnectAsync("acct", "slack");
    assert.equal(removed.removed, true);
    assert.equal(removed.connector.status, "available");
    const revoke = h.calls.find((call) => call.url === "https://slack.com/api/auth.revoke");
    assert.ok(revoke, "revoke called");
    assert.equal(new URLSearchParams(revoke.body).get("token"), "xoxb-oauth");
    assert.equal(h.connections.get("acct", "slack"), undefined);

    // Provider refuses revocation: still disconnected, refusal logged.
    h.connections.set("acct", "slack", grant, "blud @ Acme", []);
    h.state.revokeStatus = 500;
    assert.equal((await h.service.disconnectAsync("acct", "slack")).removed, true);
    assert.match(h.logs.join("\n"), /revocation was refused/);
    h.state.revokeStatus = 200;

    // Revoke endpoint unreachable: still disconnected, failure logged.
    h.connections.set("acct", "slack", grant, "blud @ Acme", []);
    h.state.revokeThrows = true;
    assert.equal((await h.service.disconnectAsync("acct", "slack")).removed, true);
    assert.match(h.logs.join("\n"), /revocation failed/);
    h.state.revokeThrows = false;

    // Pasted token (not an OAuth grant): no revoke attempt.
    h.calls.length = 0;
    h.connections.set("acct", "slack", "xoxb-paste", "blud @ Acme", []);
    assert.equal((await h.service.disconnectAsync("acct", "slack")).removed, true);
    assert.equal(h.calls.length, 0);

    // Operator env missing: no revoke attempt, delete still happens.
    h.connections.set("acct", "slack", grant, "blud @ Acme", []);
    delete h.env.SLACK_OAUTH_CLIENT_SECRET;
    assert.equal((await h.service.disconnectAsync("acct", "slack")).removed, true);
    assert.equal(h.calls.length, 0);
    h.env.SLACK_OAUTH_CLIENT_SECRET = "csecret";

    // No OAuth provider at all, and nothing connected: idempotent.
    h.connections.set("acct", "telegram", "123:bot", "@bot", []);
    assert.equal((await h.service.disconnectAsync("acct", "telegram")).removed, true);
    assert.equal((await h.service.disconnectAsync("acct", "telegram")).removed, false);
    await assertServiceError(h.service.disconnectAsync("acct", "nope"), 404, "connector_unknown");
  } finally {
    await h.close();
  }
});

/* --------------------------------------------------------------------- HTTP */

interface HttpHarness {
  base: string;
  state: MockState;
  signUp(email: string): Promise<string>;
  close(): Promise<void>;
}

async function httpHarness(env: Record<string, string>): Promise<HttpHarness> {
  const root = await mkdtemp(join(tmpdir(), "blud-oauth-http-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "test-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      ...env
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const state: MockState = {
    tokenStatus: 200,
    verifyFails: false,
    revokeStatus: 200,
    revokeThrows: false,
    refreshKeepsToken: false,
    refreshOmitsScope: false
  };
  const connectorFetch = mockFetch([], state);
  const tools = new ToolRegistry();
  registerConnectorTools(tools, connectorFetch);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const sent: { email: string; code: string }[] = [];
  const serverDeps: ServerDeps = {
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    },
    connections: new Connections(join(root, "connections.db")),
    connectorFetch,
    github: {
      async startDeviceFlow() {
        throw new Error("not used");
      },
      async pollDeviceFlow() {
        throw new Error("not used");
      },
      async verifyToken(token) {
        return token === "ghp_good" ? { login: "octo", scopes: ["repo"] } : null;
      }
    }
  };
  const server = createRuntimeServer(serverDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    base,
    state,
    async signUp(email: string): Promise<string> {
      const register = await fetch(base + "/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery" })
      });
      assert.equal(register.status, 202);
      const verify = await fetch(base + "/v1/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, code: sent.at(-1)?.code ?? "" })
      });
      assert.equal(verify.status, 200);
      return ((await verify.json()) as { token: string }).token;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

const bearer = (token: string) => ({
  authorization: "Bearer " + token,
  "content-type": "application/json"
});

test("oauth routes: start, callback page, catalog, disconnect over HTTP", async () => {
  const h = await httpHarness({
    SPOTIFY_OAUTH_CLIENT_ID: "cid",
    SPOTIFY_OAUTH_CLIENT_SECRET: "csecret",
    SHOPIFY_OAUTH_CLIENT_ID: "cid",
    SHOPIFY_OAUTH_CLIENT_SECRET: "csecret"
  });
  try {
    const token = await h.signUp("oauth@example.com");

    const anon = await fetch(h.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(anon.status, 401);

    const badJson = await fetch(h.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "not json"
    });
    assert.equal(badJson.status, 400);

    // Not configured: 409 carries operator guidance fields.
    const notConfigured = await fetch(h.base + "/v1/connectors/notion/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "{}"
    });
    assert.equal(notConfigured.status, 409);
    const notConfiguredBody = (await notConfigured.json()) as {
      code: string;
      appUrl: string;
      env: string[];
    };
    assert.equal(notConfiguredBody.code, "oauth_not_configured");
    assert.equal(notConfiguredBody.appUrl, "https://app.notion.com/developers/connections");
    assert.deepEqual(notConfiguredBody.env, ["NOTION_OAUTH_CLIENT_ID", "NOTION_OAUTH_CLIENT_SECRET"]);

    // Shop flows through the start body.
    const shopStart = await fetch(h.base + "/v1/connectors/shopify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: JSON.stringify({ shop: "demo" })
    });
    assert.equal(shopStart.status, 200);
    const shopBody = (await shopStart.json()) as { authorizeUrl: string; redirectUri: string };
    assert.ok(shopBody.authorizeUrl.startsWith("https://demo.myshopify.com/admin/oauth/authorize?"));
    assert.equal(shopBody.redirectUri, h.base + "/v1/connectors/shopify/oauth/callback");

    const start = await fetch(h.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "{}"
    });
    assert.equal(start.status, 200);
    const started = (await start.json()) as { authorizeUrl: string; redirectUri: string };
    assert.equal(started.redirectUri, h.base + "/v1/connectors/spotify/oauth/callback");
    const state = stateOf(started.authorizeUrl);
    assert.ok(state);

    // Callback needs no auth header; state binds the account.
    const callback = await fetch(
      h.base + "/v1/connectors/spotify/oauth/callback?code=code-1&state=" + encodeURIComponent(state)
    );
    assert.equal(callback.status, 200);
    assert.match(callback.headers.get("content-type") ?? "", /text\/html/);
    assert.match(callback.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const page = await callback.text();
    assert.match(page, /Connected/);
    assert.match(page, /close this tab/);
    assert.match(page, /href="\/"/);
    assert.ok(!page.includes("spot-access"), "no secret on the landing page");

    const catalog = await fetch(h.base + "/v1/connectors", { headers: bearer(token) });
    const entries = ((await catalog.json()) as { connectors: Record<string, unknown>[] }).connectors;
    const spotify = entries.find((entry) => entry.id === "spotify");
    assert.equal(spotify?.status, "connected");
    assert.equal(spotify?.connectMethod, "oauth");
    assert.deepEqual(spotify?.oauth, {
      ready: true,
      appUrl: "https://developer.spotify.com/dashboard/create",
      redirectPath: "/v1/connectors/spotify/oauth/callback",
      env: ["SPOTIFY_OAUTH_CLIENT_ID", "SPOTIFY_OAUTH_CLIENT_SECRET"]
    });
    // Unconfigured OAuth and unconnected legacyOnly connectors are
    // hidden: only spotify (connected) and shopify (configured) show.
    assert.deepEqual(
      entries.map((entry) => entry.id).sort(),
      ["shopify", "spotify"]
    );
    assert.equal(entries.find((entry) => entry.id === "telegram"), undefined);
    assert.ok(entries.every((entry) => entry.status !== "needs_setup"));

    // Bad state and provider denial render friendly error pages.
    const badState = await fetch(h.base + "/v1/connectors/spotify/oauth/callback?code=x&state=bogus");
    assert.equal(badState.status, 400);
    assert.match(await badState.text(), /Connection not completed/);

    const deniedStart = await fetch(h.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "{}"
    });
    const deniedState = stateOf(((await deniedStart.json()) as { authorizeUrl: string }).authorizeUrl);
    const denied = await fetch(
      h.base + "/v1/connectors/spotify/oauth/callback?error=access_denied&state=" +
        encodeURIComponent(deniedState)
    );
    assert.equal(denied.status, 400);
    assert.match(await denied.text(), /access_denied/);

    // Exchange failure renders the classified page (and logs detail).
    h.state.tokenStatus = 500;
    const failStart = await fetch(h.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "{}"
    });
    const failState = stateOf(((await failStart.json()) as { authorizeUrl: string }).authorizeUrl);
    const failed = await fetch(
      h.base + "/v1/connectors/spotify/oauth/callback?code=x&state=" + encodeURIComponent(failState)
    );
    assert.equal(failed.status, 502);
    assert.match(await failed.text(), /could not complete sign-in/);
    h.state.tokenStatus = 200;

    // Unknown connector callback is an HTML 404, not a crash.
    const unknown = await fetch(h.base + "/v1/connectors/nope/oauth/callback?code=x&state=y");
    assert.equal(unknown.status, 404);
    assert.match(await unknown.text(), /Unknown connector/);

    // Disconnect over HTTP (revoke best-effort inside).
    const disconnect = await fetch(h.base + "/v1/connectors/spotify", {
      method: "DELETE",
      headers: bearer(token)
    });
    assert.equal(disconnect.status, 200);
    const disconnectBody = (await disconnect.json()) as {
      removed: boolean;
      connector: { status: string };
    };
    assert.equal(disconnectBody.removed, true);
    assert.equal(disconnectBody.connector.status, "available");
  } finally {
    await h.close();
  }
});

test("oauth routes: rate limit and insecure public origin are refused", async () => {
  const limited = await httpHarness({
    SPOTIFY_OAUTH_CLIENT_ID: "cid",
    SPOTIFY_OAUTH_CLIENT_SECRET: "csecret",
    BLUD_RATE_CONNECTOR_PER_MINUTE: "1"
  });
  try {
    const token = await limited.signUp("limited@example.com");
    const first = await fetch(limited.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "{}"
    });
    assert.equal(first.status, 200);
    const second = await fetch(limited.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "{}"
    });
    assert.equal(second.status, 429);
  } finally {
    await limited.close();
  }

  const insecure = await httpHarness({
    SPOTIFY_OAUTH_CLIENT_ID: "cid",
    SPOTIFY_OAUTH_CLIENT_SECRET: "csecret",
    BLUD_PUBLIC_URL: "http://blud.example.com"
  });
  try {
    const token = await insecure.signUp("insecure@example.com");
    const start = await fetch(insecure.base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: bearer(token),
      body: "{}"
    });
    assert.equal(start.status, 400);
    assert.equal(((await start.json()) as { code: string }).code, "oauth_redirect_insecure");
  } finally {
    await insecure.close();
  }

  // Stale BLUD_PUBLIC_URL (dead pre-migration host) must not win over
  // the trusted forwarded origin the browser actually used: OAuth
  // redirect_uri is built from the live host.
  const migrated = await httpHarness({
    GOOGLE_OAUTH_CLIENT_ID: "cid",
    GOOGLE_OAUTH_CLIENT_SECRET: "secret",
    BLUD_PUBLIC_URL: "https://blud-yzae.onrender.com",
    BLUD_TRUST_PROXY: "1"
  });
  try {
    const token = await migrated.signUp("migrated@example.com");
    const start = await fetch(migrated.base + "/v1/connectors/google_gmail/oauth/start", {
      method: "POST",
      headers: {
        ...bearer(token),
        "x-forwarded-host": "blud.up.railway.app",
        "x-forwarded-proto": "https"
      },
      body: "{}"
    });
    assert.equal(start.status, 200);
    const started = (await start.json()) as { authorizeUrl: string; redirectUri: string };
    assert.equal(
      started.redirectUri,
      "https://blud.up.railway.app/v1/connectors/google_gmail/oauth/callback"
    );
    assert.match(started.authorizeUrl, /redirect_uri=https%3A%2F%2Fblud\.up\.railway\.app/);
  } finally {
    await migrated.close();
  }

  // Trust-proxy without a forwarded host or public pin: forwarded
  // proto + Host still reconstruct the https origin.
  const proxied = await httpHarness({
    GOOGLE_OAUTH_CLIENT_ID: "cid",
    GOOGLE_OAUTH_CLIENT_SECRET: "secret",
    BLUD_TRUST_PROXY: "1"
  });
  try {
    const token = await proxied.signUp("proxied@example.com");
    const start = await fetch(proxied.base + "/v1/connectors/google_drive/oauth/start", {
      method: "POST",
      headers: { ...bearer(token), "x-forwarded-proto": "https" },
      body: "{}"
    });
    assert.equal(start.status, 200);
    const started = (await start.json()) as { redirectUri: string };
    assert.ok(started.redirectUri.startsWith("https://127.0.0.1:"));
    assert.ok(started.redirectUri.endsWith("/v1/connectors/google_drive/oauth/callback"));
  } finally {
    await proxied.close();
  }
});

test("oauth hardening: deviceOnly, browser-bound state, supersede, orphan revoke, disconnect revoked", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    // GitHub id-only is deviceOnly; with secret it is not.
    delete h.env.GITHUB_CLIENT_SECRET;
    assert.equal(h.service.entry("acct", "github").oauth?.deviceOnly, true);
    h.env.GITHUB_CLIENT_SECRET = "csecret";
    assert.equal(h.service.entry("acct", "github").oauth?.deviceOnly, undefined);

    // Browser-bound flow: callback without the cookie state fails,
    // with it succeeds. A second start supersedes the first state.
    const first = h.service.startOAuth("acct", "spotify", {
      redirectUri: REDIRECT,
      browserBound: true
    });
    const second = h.service.startOAuth("acct", "spotify", {
      redirectUri: REDIRECT,
      browserBound: true
    });
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        code: "c",
        state: stateOf(first.authorizeUrl),
        cookieState: stateOf(first.authorizeUrl),
        redirectUri: REDIRECT
      }),
      400,
      "oauth_state_invalid"
    );
    await assertServiceError(
      h.service.handleOAuthCallback("spotify", {
        code: "c",
        state: stateOf(second.authorizeUrl),
        redirectUri: REDIRECT
      }),
      400,
      "oauth_state_invalid"
    );
    const third = h.service.startOAuth("acct", "spotify", {
      redirectUri: REDIRECT,
      browserBound: true
    });
    const entry = await h.service.handleOAuthCallback("spotify", {
      code: "c",
      state: stateOf(third.authorizeUrl),
      cookieState: stateOf(third.authorizeUrl),
      redirectUri: "https://wrong.example/cb"
    });
    assert.equal(entry.status, "connected");

    // Disconnect revokes the refresh token and reports it.
    const gone = await h.service.disconnectAsync("acct", "spotify");
    assert.equal(gone.removed, true);
    assert.equal(gone.revoked, true);
    const revokeCall = h.calls.find((call) => call.url.includes("/api/token/revoke"));
    assert.match(revokeCall?.body ?? "", /token=spot-refresh/);

    // Verify failure revokes the orphaned grant, stores nothing.
    h.state.verifyFails = true;
    const slackStart = h.service.startOAuth("acct", "slack", { redirectUri: redirectFor("slack") });
    await assert.rejects(
      h.service.handleOAuthCallback("slack", {
        code: "c",
        state: stateOf(slackStart.authorizeUrl),
        redirectUri: redirectFor("slack")
      })
    );
    assert.equal(h.service.entry("acct", "slack").status, "available");
    assert.ok(h.calls.some((call) => call.url === "https://slack.com/api/auth.revoke"));
    h.state.verifyFails = false;
  } finally {
    await h.close();
  }
});

test("oauth refresh: transient failure does not mark stale, invalid_grant does", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    const start = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    await h.service.handleOAuthCallback("spotify", {
      code: "c",
      state: stateOf(start.authorizeUrl),
      redirectUri: REDIRECT
    });
    h.setNow(Date.now() + 3700_000);
    h.state.tokenStatus = 500;
    await h.service.freshToken("acct", "spotify");
    assert.equal(h.service.entry("acct", "spotify").stale, false);
    h.state.tokenStatus = 400;
    await h.service.freshToken("acct", "spotify");
    assert.equal(h.service.entry("acct", "spotify").stale, true);
  } finally {
    await h.close();
  }
});

test("oauth edges: pending cap, callback fields, orphan revoke failure, TTL fallback", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    for (let i = 0; i < 1001; i++) {
      h.service.startOAuth("acct-" + i, "spotify", { redirectUri: REDIRECT });
    }
    const start = h.service.startOAuth("acct", "spotify", { redirectUri: REDIRECT });
    const entry = await h.service.handleOAuthCallback("spotify", {
      code: "c",
      state: stateOf(start.authorizeUrl),
      redirectUri: REDIRECT,
      callbackFields: { team_id: "team_9", configurationId: "icfg_9", empty: "" }
    });
    assert.equal(entry.status, "connected");
    const stored = parseOAuthCredential(h.connections.token("acct", "spotify") ?? "");
    assert.equal(stored?.fields.teamId, "team_9");
    assert.equal(stored?.fields.configurationId, "icfg_9");

    // Orphan revoke that throws never masks the connect error.
    h.state.verifyFails = true;
    h.state.revokeThrows = true;
    const slackStart = h.service.startOAuth("acct", "slack", { redirectUri: redirectFor("slack") });
    await assert.rejects(
      h.service.handleOAuthCallback("slack", {
        code: "c",
        state: stateOf(slackStart.authorizeUrl),
        redirectUri: redirectFor("slack")
      })
    );
    h.state.verifyFails = false;
    h.state.revokeThrows = false;

    // Refresh omitting expires_in falls back to the provider TTL.
    h.connections.set(
      "acct",
      "facebook",
      encodeOAuthCredential(
        { accessToken: "fb-old", refreshToken: "fb-rt", expiresAt: Date.now() - 1000 },
        {}
      ),
      "Page",
      []
    );
    h.setNow(Date.now());
    const fresh = await h.service.freshToken("acct", "facebook");
    const parsed = parseOAuthCredential(fresh ?? "");
    assert.equal(parsed?.accessToken, "fb-refreshed");
    assert.ok((parsed?.expiresAt ?? 0) > Date.now() + 59 * 24 * 3600 * 1000);
  } finally {
    await h.close();
  }
});


test("shared OAuth client: failed sibling connect/disconnect never revokes the grant", async () => {
  const h = await serviceHarness(fullEnv());
  try {
    // Connect Gmail on the shared Google client.
    const gmailStart = h.service.startOAuth("acct", "google_gmail", {
      redirectUri: redirectFor("google_gmail")
    });
    const gmail = await h.service.handleOAuthCallback("google_gmail", {
      code: "c",
      state: stateOf(gmailStart.authorizeUrl),
      redirectUri: redirectFor("google_gmail")
    });
    assert.equal(gmail.status, "connected");

    // YouTube connect fails identity verify. Orphan cleanup must NOT
    // call Google revoke: it is grant-wide for client+user and would
    // kill Gmail/Calendar/Drive tokens (the first-Test stale flip).
    h.state.verifyFails = true;
    const ytStart = h.service.startOAuth("acct", "youtube", {
      redirectUri: redirectFor("youtube")
    });
    await assert.rejects(
      h.service.handleOAuthCallback("youtube", {
        code: "c",
        state: stateOf(ytStart.authorizeUrl),
        redirectUri: redirectFor("youtube")
      })
    );
    h.state.verifyFails = false;
    assert.equal(
      h.calls.some((call) => call.url === "https://oauth2.googleapis.com/revoke"),
      false,
      "no grant-wide revoke while a Google sibling is connected"
    );
    // First Test after connect passes and does not flip stale.
    const tested = await h.service.test("acct", "google_gmail");
    assert.equal(tested.ok, true);
    assert.equal(tested.stale, false);
    assert.equal(tested.needsReconnect, false);

    // Disconnecting Gmail while Drive (same client) stays connected
    // also skips revoke; disconnecting the last sibling revokes.
    h.connections.set(
      "acct",
      "google_drive",
      encodeOAuthCredential({ accessToken: "ya29.drive", refreshToken: "1//drive" }),
      "a@example.com",
      []
    );
    const goneGmail = await h.service.disconnectAsync("acct", "google_gmail");
    assert.equal(goneGmail.removed, true);
    assert.equal(goneGmail.revoked, false, "sibling connected: revoke skipped");
    assert.equal(
      h.calls.some((call) => call.url === "https://oauth2.googleapis.com/revoke"),
      false
    );
    const goneDrive = await h.service.disconnectAsync("acct", "google_drive");
    assert.equal(goneDrive.revoked, true, "last sibling: revoke runs");
    assert.ok(h.calls.some((call) => call.url === "https://oauth2.googleapis.com/revoke"));
  } finally {
    await h.close();
  }
});
