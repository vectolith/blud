import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONNECTOR_CATALOG,
  ConnectorProblem,
  decodeConnectorCredential,
  type ConnectorFetch
} from "@blud/core/tools/connectors.js";
import {
  OAUTH_PROVIDERS,
  buildAuthorizeUrl,
  encodeOAuthCredential,
  exchangeOAuthCode,
  oauthProvider,
  parseOAuthCredential,
  refreshOAuthToken,
  revokeOAuthToken
} from "@blud/core/tools/oauth.js";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function mockFetch(
  reply: { status: number; text: string } | Error
): { fetchFn: ConnectorFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: ConnectorFetch = async (url, options) => {
    calls.push({ url, method: options.method ?? "GET", headers: options.headers ?? {}, body: options.body ?? "" });
    if (reply instanceof Error) throw reply;
    return {
      url,
      status: reply.status,
      contentType: "application/json",
      text: reply.text,
      truncated: false,
      bytes: reply.text.length
    };
  };
  return { fetchFn, calls };
}

const json = (value: unknown) => JSON.stringify(value);

async function problem(promise: Promise<unknown>): Promise<ConnectorProblem> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ConnectorProblem, String(error));
    return error;
  }
  assert.fail("expected ConnectorProblem");
}

test("registry covers every OAuth-capable connector and only those", () => {
  // Invariant: the legacyOnly set is exactly the three platforms with
  // no OAuth flow, and every non-legacy catalog definition has an
  // OAuth provider (so the OAuth-only catalog can offer it once the
  // operator env is configured).
  const excluded = new Set(["openai_compatible", "plaid", "render"]);
  assert.deepEqual(
    CONNECTOR_CATALOG.filter((definition) => definition.legacyOnly)
      .map((definition) => definition.id)
      .sort(),
    [...excluded].sort()
  );
  for (const definition of CONNECTOR_CATALOG) {
    const provider = oauthProvider(definition.id);
    if (excluded.has(definition.id)) {
      assert.equal(provider, undefined, definition.id + " must stay legacy-only");
      continue;
    }
    assert.equal(definition.legacyOnly, undefined, definition.id + " not legacy");
    assert.ok(provider, definition.id + " missing from OAUTH_PROVIDERS");
    assert.ok(provider.authorizeUrl.startsWith("https://"), definition.id);
    assert.ok(provider.tokenUrl.startsWith("https://"), definition.id);
    assert.ok(provider.appUrl.startsWith("https://"), definition.id);
    assert.equal(typeof provider.scopes, "string", definition.id);
    assert.equal(typeof provider.pkce, "boolean", definition.id);
    assert.ok(provider.clientIdEnv.endsWith("_CLIENT_ID"), definition.id);
    assert.ok(provider.clientSecretEnv.endsWith("_CLIENT_SECRET"), definition.id);
  }
  assert.equal(Object.keys(OAUTH_PROVIDERS).length, CONNECTOR_CATALOG.length - excluded.size);
  assert.equal(oauthProvider("nope"), undefined);
});

test("registry env names: shared Google/Meta apps, GitHub legacy, default pattern", () => {
  for (const id of ["google_gmail", "google_calendar", "google_drive", "youtube"]) {
    assert.equal(oauthProvider(id)?.clientIdEnv, "GOOGLE_OAUTH_CLIENT_ID", id);
    assert.equal(oauthProvider(id)?.clientSecretEnv, "GOOGLE_OAUTH_CLIENT_SECRET", id);
    assert.equal(oauthProvider(id)?.extraAuthParams?.access_type, "offline", id);
    assert.equal(oauthProvider(id)?.extraAuthParams?.prompt, "consent", id);
  }
  for (const id of ["instagram", "facebook", "whatsapp", "messenger"]) {
    assert.equal(oauthProvider(id)?.clientIdEnv, "META_OAUTH_CLIENT_ID", id);
    assert.equal(oauthProvider(id)?.clientSecretEnv, "META_OAUTH_CLIENT_SECRET", id);
  }
  assert.equal(oauthProvider("github")?.clientIdEnv, "GITHUB_CLIENT_ID");
  assert.equal(oauthProvider("github")?.clientSecretEnv, "GITHUB_CLIENT_SECRET");
  assert.equal(oauthProvider("notion")?.clientIdEnv, "NOTION_OAUTH_CLIENT_ID");
  assert.equal(oauthProvider("x")?.clientSecretEnv, "X_OAUTH_CLIENT_SECRET");
  assert.equal(oauthProvider("shopify")?.needsShop, true);
  assert.equal(oauthProvider("x")?.pkce, true);
  assert.equal(oauthProvider("airtable")?.pkce, true);
  assert.equal(oauthProvider("github")?.pkce, true);
  assert.equal(oauthProvider("jira")?.extraAuthParams?.audience, "api.atlassian.com");
  assert.match(oauthProvider("jira")?.scopes ?? "", /offline_access/);
  assert.equal(oauthProvider("dropbox")?.extraAuthParams?.token_access_type, "offline");
  assert.equal(oauthProvider("dropbox")?.pkce, true);
  // Batch-2 env names + revoke endpoints.
  for (const id of ["twitch", "gitlab", "bitbucket", "jira", "dropbox", "box", "supabase", "vercel", "telegram"]) {
    assert.equal(oauthProvider(id)?.clientIdEnv, id.toUpperCase() + "_OAUTH_CLIENT_ID", id);
    assert.equal(oauthProvider(id)?.clientSecretEnv, id.toUpperCase() + "_OAUTH_CLIENT_SECRET", id);
  }
  assert.equal(oauthProvider("bitbucket")?.revokeUrl, undefined, "Bitbucket has no revoke API");
  assert.equal(oauthProvider("telegram")?.revokeUrl, undefined, "Telegram has no revoke API");
  assert.equal(oauthProvider("notion")?.extraAuthParams?.owner, "user");
  assert.match(oauthProvider("threads")?.tokenUrl ?? "", /graph\.threads\.net/);
  assert.equal(oauthProvider("threads")?.clientIdEnv, "THREADS_OAUTH_CLIENT_ID");
  assert.equal(oauthProvider("calendly")?.pkce, true);
  assert.match(oauthProvider("calendly")?.scopes ?? "", /scheduled_events:read/);
  assert.equal(oauthProvider("todoist")?.scopes, "data:read_write,data:delete,project:delete");
  assert.equal(oauthProvider("linear")?.scopes, "read,write");
  assert.doesNotMatch(oauthProvider("huggingface")?.scopes ?? "", /inference/);
});

test("registry scopes give proper read+write access for the tools (2026-12-27 audit)", () => {
  const scopes = (id: string): string[] =>
    (oauthProvider(id)?.scopes ?? "").split(/[ ,]+/).filter(Boolean);
  // Exact strings where a missing scope silently broke tools.
  assert.equal(oauthProvider("github")?.scopes, "repo workflow read:org write:org user gist notifications delete_repo project read:packages");
  assert.equal(
    oauthProvider("huggingface")?.scopes,
    "openid profile email read-memberships read-repos gated-repos write-repos " +
      "manage-repos write-collections write-discussions webhooks"
  );
  assert.ok(scopes("threads").includes("threads_delete"), "threads delete tool");
  assert.ok(scopes("facebook").includes("pages_read_user_content"), "visitor comments");
  assert.ok(scopes("instagram").includes("pages_read_user_content"), "instagram_basic dependency");
  assert.ok(
    scopes("google_calendar").some((scope) => scope.endsWith("auth/calendar")),
    "full calendar scope covers verify + events + calendars"
  );
  assert.ok(scopes("spotify").includes("user-read-email"), "spotify_me email field");
  assert.ok(scopes("airtable").includes("user.email:read"), "whoami email label");
  assert.ok(scopes("slack").includes("users:read"), "resolve history user ids");
  assert.ok(scopes("slack").includes("chat:write.public"), "post without joining");
  // Discord bot permissions: View Channel + Send Messages + Embed
  // Links + Read Message History + Add Reactions + Manage Messages.
  assert.equal(oauthProvider("discord")?.extraAuthParams?.permissions, "532576332881");
  // Write tools exist => a write-capable scope must be present.
  for (const [id, writeScope] of [
    ["trello", "write:board:trello"],
    ["airtable", "data.records:write"],
    ["asana", "tasks:write"],
    ["asana", "tasks:delete"],
    ["calendly", "scheduled_events:write"],
    ["todoist", "data:delete"],
    ["linear", "write"],
    ["dropbox", "files.content.write"],
    ["box", "root_readwrite"],
    ["jira", "write:jira-work"],
    ["bitbucket", "pullrequest:write"],
    ["gitlab", "api"],
    ["stripe", "read_write"],
    ["x", "tweet.write"],
    ["reddit", "submit"],
    ["shopify", "write_products"],
    ["cloudflare", "dns.write"],
    ["zoom", "meeting:delete:meeting"]
  ] as const) {
    assert.ok(scopes(id).includes(writeScope), id + " needs " + writeScope);
  }
});

test("buildAuthorizeUrl: params, scopes, extra params, PKCE only when supported", () => {
  const google = new URL(
    buildAuthorizeUrl("google_gmail", {
      clientId: "cid",
      redirectUri: "https://blud.example/cb",
      state: "st",
      codeChallenge: "chal"
    })
  );
  assert.equal(google.origin + google.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(google.searchParams.get("client_id"), "cid");
  assert.equal(google.searchParams.get("redirect_uri"), "https://blud.example/cb");
  assert.equal(google.searchParams.get("response_type"), "code");
  assert.equal(google.searchParams.get("state"), "st");
  assert.match(google.searchParams.get("scope") ?? "", /gmail\.modify/);
  assert.equal(google.searchParams.get("access_type"), "offline");
  assert.equal(google.searchParams.get("code_challenge"), "chal");
  assert.equal(google.searchParams.get("code_challenge_method"), "S256");

  // PKCE provider without a challenge fails closed.
  assert.throws(
    () => buildAuthorizeUrl("x", { clientId: "cid", redirectUri: "https://b/cb", state: "st" }),
    ConnectorProblem
  );
  // Meta config_id replaces raw scope.
  const meta = new URL(
    buildAuthorizeUrl("facebook", {
      clientId: "cid",
      redirectUri: "https://b/cb",
      state: "st",
      configId: "cfg1"
    })
  );
  assert.equal(meta.searchParams.get("config_id"), "cfg1");
  assert.equal(meta.searchParams.get("scope"), null);
  // Scope spaces are %20, not +.
  const asana = buildAuthorizeUrl("asana", {
    clientId: "cid",
    redirectUri: "https://b/cb",
    state: "st",
    codeChallenge: "chal"
  });
  assert.match(asana, /scope=users%3Aread%20projects%3Aread/);

  // Non-PKCE provider ignores a supplied challenge; empty scopes omitted.
  const notion = new URL(
    buildAuthorizeUrl("notion", {
      clientId: "cid",
      redirectUri: "https://b/cb",
      state: "st",
      codeChallenge: "chal"
    })
  );
  assert.equal(notion.searchParams.get("code_challenge"), null);
  assert.equal(notion.searchParams.get("scope"), null);
  assert.equal(notion.searchParams.get("owner"), "user");
});

test("buildAuthorizeUrl: Shopify {shop} substitution and failures", () => {
  const url = buildAuthorizeUrl("shopify", {
    clientId: "cid",
    redirectUri: "https://b/cb",
    state: "st",
    shop: "https://My-Store.myshopify.com/"
  });
  assert.ok(url.startsWith("https://my-store.myshopify.com/admin/oauth/authorize?"), url);
  assert.throws(
    () =>
      buildAuthorizeUrl("shopify", { clientId: "c", redirectUri: "https://b/cb", state: "s" }),
    (error: unknown) =>
      error instanceof ConnectorProblem &&
      error.code === "shopify_oauth_failed" &&
      error.retryable === false
  );
  assert.throws(
    () =>
      buildAuthorizeUrl("shopify", {
        clientId: "c",
        redirectUri: "https://b/cb",
        state: "s",
        shop: "evil.example.com"
      }),
    ConnectorProblem
  );
  assert.throws(
    () => buildAuthorizeUrl("plaid", { clientId: "c", redirectUri: "https://b/cb", state: "s" }),
    (error: unknown) =>
      error instanceof ConnectorProblem && error.code === "plaid_oauth_failed"
  );
  assert.throws(
    () => buildAuthorizeUrl("nope", { clientId: "c", redirectUri: "https://b/cb", state: "s" }),
    (error: unknown) => error instanceof ConnectorProblem && error.code === "nope_oauth_failed"
  );
});

test("exchange: body client auth, full token payload, extra whitelist", async () => {
  const { fetchFn, calls } = mockFetch({
    status: 200,
    text: json({
      access_token: "at",
      refresh_token: "rt",
      expires_in: 3600,
      scope: "read write",
      workspace_id: "ws1",
      workspace_name: "Acme",
      account_id: 42,
      nested: { nope: true },
      id_token: "must-not-be-kept"
    })
  });
  const before = Date.now();
  const tokens = await exchangeOAuthCode("linear", {
    code: "code1",
    clientId: "cid",
    clientSecret: "secret",
    redirectUri: "https://b/cb",
    fetchFn
  });
  assert.equal(calls[0]?.url, "https://api.linear.app/oauth/token");
  const body = new URLSearchParams(calls[0]?.body);
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code"), "code1");
  assert.equal(body.get("redirect_uri"), "https://b/cb");
  assert.equal(body.get("client_id"), "cid");
  assert.equal(body.get("client_secret"), "secret");
  assert.equal(body.get("code_verifier"), null);
  assert.equal(calls[0]?.headers["content-type"], "application/x-www-form-urlencoded");
  assert.equal(tokens.accessToken, "at");
  assert.equal(tokens.refreshToken, "rt");
  assert.ok((tokens.expiresAt ?? 0) >= before + 3600_000);
  assert.ok((tokens.expiresAt ?? 0) <= Date.now() + 3600_000);
  assert.equal(tokens.scope, "read write");
  assert.deepEqual(tokens.extra, {
    workspace_id: "ws1",
    workspace_name: "Acme",
    account_id: "42"
  });
});

test("secret-optional providers: public-client PKCE exchange/refresh/revoke send no secret", async () => {
  // Exactly these four document a secretless route; all enforce PKCE.
  const optional = Object.entries(OAUTH_PROVIDERS)
    .filter(([, provider]) => provider?.secretOptional)
    .map(([id]) => id)
    .sort();
  assert.deepEqual(optional, ["calendly", "linear", "todoist", "trello"]);
  for (const id of optional) assert.equal(oauthProvider(id)?.pkce, true, id);
  for (const id of optional) {
    const { fetchFn, calls } = mockFetch({
      status: 200,
      text: json({ access_token: "at", refresh_token: "rt", expires_in: 3600 })
    });
    const tokens = await exchangeOAuthCode(id, {
      code: "code1",
      clientId: "cid",
      clientSecret: "",
      redirectUri: "https://b/cb",
      codeVerifier: "verifier",
      fetchFn
    });
    assert.equal(tokens.accessToken, "at", id);
    assert.equal(calls[0]?.headers.authorization, undefined, id + " no Basic header");
    const raw = calls[0]?.body ?? "";
    assert.ok(!raw.includes("client_secret"), id + " no client_secret sent");
    const fields =
      id === "trello"
        ? (JSON.parse(raw) as Record<string, string>)
        : Object.fromEntries(new URLSearchParams(raw));
    assert.equal(fields.client_id, "cid", id);
    assert.equal(fields.code_verifier, "verifier", id);
    // Refresh is secretless too.
    await refreshOAuthToken(id, {
      refreshToken: "rt",
      clientId: "cid",
      clientSecret: "",
      fetchFn
    });
    assert.ok(!(calls[1]?.body ?? "").includes("client_secret"), id + " refresh");
    assert.equal(calls[1]?.headers.authorization, undefined, id + " refresh auth");
    // Secretless exchange without a verifier fails closed.
    await assert.rejects(
      exchangeOAuthCode(id, {
        code: "code1",
        clientId: "cid",
        clientSecret: "",
        redirectUri: "https://b/cb",
        fetchFn
      }),
      ConnectorProblem,
      id + " verifier required"
    );
  }
  // Calendly revoke secretless: token + client_id, no Basic.
  const { fetchFn, calls } = mockFetch({ status: 200, text: "{}" });
  assert.equal(
    await revokeOAuthToken("calendly", { token: "rt", clientId: "cid", clientSecret: "", fetchFn }),
    true
  );
  assert.equal(calls[0]?.headers.authorization, undefined);
  const revokeBody = new URLSearchParams(calls[0]?.body);
  assert.equal(revokeBody.get("client_id"), "cid");
  assert.equal(revokeBody.get("client_secret"), null);
  // A configured secret is still sent (confidential route unchanged).
  const withSecret = mockFetch({
    status: 200,
    text: json({ access_token: "at", expires_in: 3600 })
  });
  await exchangeOAuthCode("calendly", {
    code: "code1",
    clientId: "cid",
    clientSecret: "secret",
    redirectUri: "https://b/cb",
    codeVerifier: "verifier",
    fetchFn: withSecret.fetchFn
  });
  assert.equal(
    withSecret.calls[0]?.headers.authorization,
    "Basic " + Buffer.from("cid:secret").toString("base64")
  );
});

test("exchange: basic client auth + PKCE verifier (X), string expires_in", async () => {
  const { fetchFn, calls } = mockFetch({
    status: 200,
    text: json({ access_token: "at", expires_in: "7200", scope: "tweet.read" })
  });
  const tokens = await exchangeOAuthCode("x", {
    code: "c",
    clientId: "cid",
    clientSecret: "secret",
    redirectUri: "https://b/cb",
    codeVerifier: "verifier",
    fetchFn
  });
  assert.equal(
    calls[0]?.headers.authorization,
    "Basic " + Buffer.from("cid:secret").toString("base64")
  );
  const body = new URLSearchParams(calls[0]?.body);
  assert.equal(body.get("code_verifier"), "verifier");
  assert.equal(body.get("client_id"), null);
  assert.equal(body.get("client_secret"), null);
  assert.ok((tokens.expiresAt ?? 0) > Date.now() + 7000_000);
  assert.equal(tokens.extra, undefined);
  assert.equal(tokens.refreshToken, undefined);
});

test("exchange: Notion JSON body, workspace fields land in extra", async () => {
  const { fetchFn, calls } = mockFetch({
    status: 200,
    text: json({
      access_token: "ntn_at",
      refresh_token: "ntn_rt",
      workspace_id: "ws",
      workspace_name: "Acme HQ",
      bot_id: "bot1",
      owner: { type: "user" }
    })
  });
  const tokens = await exchangeOAuthCode("notion", {
    code: "c",
    clientId: "cid",
    clientSecret: "secret",
    redirectUri: "https://b/cb",
    fetchFn
  });
  assert.equal(calls[0]?.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? ""), {
    grant_type: "authorization_code",
    code: "c",
    redirect_uri: "https://b/cb"
  });
  assert.equal(tokens.extra?.workspace_id, "ws");
  assert.equal(tokens.extra?.workspace_name, "Acme HQ");
  assert.equal(tokens.extra?.bot_id, "bot1");
});

test("exchange: Slack bot token wins, team/authed_user ids captured", async () => {
  const { fetchFn } = mockFetch({
    status: 200,
    text: json({
      ok: true,
      access_token: "xoxb-bot",
      scope: "chat:write",
      team: { id: "T1", name: "Acme" },
      authed_user: { id: "U1", access_token: "xoxp-user" }
    })
  });
  const tokens = await exchangeOAuthCode("slack", {
    code: "c",
    clientId: "cid",
    clientSecret: "secret",
    redirectUri: "https://b/cb",
    fetchFn
  });
  assert.equal(tokens.accessToken, "xoxb-bot");
  assert.deepEqual(tokens.extra, { team_id: "T1", team_name: "Acme", authed_user_id: "U1" });

  // No bot token granted: fall back to the authed user's token.
  const fallback = mockFetch({
    status: 200,
    text: json({ ok: true, authed_user: { id: "U2", access_token: "xoxp-only" } })
  });
  const userTokens = await exchangeOAuthCode("slack", {
    code: "c",
    clientId: "cid",
    clientSecret: "secret",
    redirectUri: "https://b/cb",
    fetchFn: fallback.fetchFn
  });
  assert.equal(userTokens.accessToken, "xoxp-only");
  assert.deepEqual(userTokens.extra, { authed_user_id: "U2" });
});

test("exchange: Discord guild, Stripe account, Shopify shop in extra", async () => {
  const discord = mockFetch({
    status: 200,
    text: json({ access_token: "at", guild: { id: "G1" } })
  });
  const d = await exchangeOAuthCode("discord", {
    code: "c",
    clientId: "cid",
    clientSecret: "s",
    redirectUri: "https://b/cb",
    fetchFn: discord.fetchFn
  });
  assert.deepEqual(d.extra, { guild_id: "G1" });

  const stripe = mockFetch({
    status: 200,
    text: json({ access_token: "sk_live_x", stripe_user_id: "acct_1", scope: "read_write" })
  });
  const s = await exchangeOAuthCode("stripe", {
    code: "c",
    clientId: "cid",
    clientSecret: "s",
    redirectUri: "https://b/cb",
    fetchFn: stripe.fetchFn
  });
  assert.deepEqual(s.extra, { stripe_user_id: "acct_1" });

  const shopify = mockFetch({
    status: 200,
    text: json({ access_token: "shpat_x", scope: "read_products" })
  });
  const sh = await exchangeOAuthCode("shopify", {
    code: "c",
    clientId: "cid",
    clientSecret: "s",
    redirectUri: "https://b/cb",
    shop: "My-Store.myshopify.com",
    fetchFn: shopify.fetchFn
  });
  assert.equal(shopify.calls[0]?.url, "https://my-store.myshopify.com/admin/oauth/access_token");
  assert.deepEqual(sh.extra, { shop: "my-store.myshopify.com" });
});

test("exchange: GitHub form-encoded success and error bodies", async () => {
  const ok = mockFetch({
    status: 200,
    text: "access_token=gho_x&scope=repo%2Cread%3Auser&token_type=bearer"
  });
  const tokens = await exchangeOAuthCode("github", {
    code: "c",
    clientId: "cid",
    clientSecret: "s",
    redirectUri: "https://b/cb",
    fetchFn: ok.fetchFn
  });
  assert.equal(tokens.accessToken, "gho_x");
  assert.equal(tokens.scope, "repo,read:user");

  const bad = mockFetch({
    status: 200,
    text: "error=bad_verification_code&error_description=The+code+is+wrong"
  });
  const err = await problem(
    exchangeOAuthCode("github", {
      code: "c",
      clientId: "cid",
      clientSecret: "s",
      redirectUri: "https://b/cb",
      fetchFn: bad.fetchFn
    })
  );
  assert.equal(err.code, "github_oauth_failed");
  assert.equal(err.retryable, false);
  assert.equal(err.detail, "status 200 bad_verification_code: The code is wrong");
  assert.doesNotMatch(err.message, /code is wrong/);
});

test("exchange/refresh failures are classified ConnectorProblems", async () => {
  const opts = { clientId: "cid", clientSecret: "s", redirectUri: "https://b/cb" };

  const five = mockFetch({ status: 503, text: json({ error: "temporarily_unavailable" }) });
  const e503 = await problem(
    exchangeOAuthCode("spotify", { ...opts, code: "c", fetchFn: five.fetchFn })
  );
  assert.equal(e503.code, "spotify_oauth_failed");
  assert.equal(e503.retryable, true);
  assert.equal(e503.action, "connect_spotify");
  assert.match(e503.message, /Spotify/);

  const four = mockFetch({ status: 400, text: json({ error: { code: "invalid_grant" } }) });
  const e400 = await problem(
    refreshOAuthToken("google_gmail", { ...opts, refreshToken: "rt", fetchFn: four.fetchFn })
  );
  assert.equal(e400.retryable, false);
  assert.equal(e400.detail, "status 400 invalid_grant");

  const coded = mockFetch({ status: 401, text: json({ error_code: "bad_client" }) });
  const e401 = await problem(
    exchangeOAuthCode("twitch", { ...opts, code: "c", fetchFn: coded.fetchFn })
  );
  assert.equal(e401.detail, "status 401 bad_client");

  // Slack signals failure with ok:false on a 200.
  const slack = mockFetch({ status: 200, text: json({ ok: false, error: "invalid_code" }) });
  const eSlack = await problem(
    exchangeOAuthCode("slack", { ...opts, code: "c", fetchFn: slack.fetchFn })
  );
  assert.equal(eSlack.retryable, false);
  assert.equal(eSlack.detail, "status 200 invalid_code");

  // 200 with no token at all (and a non-object JSON body).
  const empty = mockFetch({ status: 200, text: "[]" });
  const eEmpty = await problem(
    exchangeOAuthCode("linear", { ...opts, code: "c", fetchFn: empty.fetchFn })
  );
  assert.equal(eEmpty.retryable, false);
  assert.match(eEmpty.detail ?? "", /no access token/);

  // Error codes are sanitized before they reach detail/logs.
  const nasty = mockFetch({ status: 400, text: json({ error: "bad code!\nsecret=x" }) });
  const eNasty = await problem(
    exchangeOAuthCode("linear", { ...opts, code: "c", fetchFn: nasty.fetchFn })
  );
  assert.equal(eNasty.detail, "status 400 badcodesecretx");

  // Network failure: retryable, no provider detail invented.
  const down = mockFetch(new Error("socket hang up"));
  const eDown = await problem(
    exchangeOAuthCode("linear", { ...opts, code: "c", fetchFn: down.fetchFn })
  );
  assert.equal(eDown.retryable, true);
  assert.equal(eDown.detail, "network");

  // Unknown / non-OAuth connector and Shopify refresh without a shop.
  const eUnknown = await problem(
    exchangeOAuthCode("plaid", { ...opts, code: "c", fetchFn: down.fetchFn })
  );
  assert.equal(eUnknown.code, "plaid_oauth_failed");
  assert.equal(eUnknown.retryable, false);
  const eShop = await problem(
    refreshOAuthToken("shopify", { ...opts, refreshToken: "rt", fetchFn: down.fetchFn })
  );
  assert.equal(eShop.code, "shopify_oauth_failed");
  assert.equal(eShop.retryable, false);
});

test("refresh: standard grant, rotated tokens returned", async () => {
  const { fetchFn, calls } = mockFetch({
    status: 200,
    text: json({ access_token: "at2", refresh_token: "rt2", expires_in: 1800 })
  });
  const tokens = await refreshOAuthToken("google_calendar", {
    refreshToken: "rt1",
    clientId: "cid",
    clientSecret: "s",
    fetchFn
  });
  const body = new URLSearchParams(calls[0]?.body);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("refresh_token"), "rt1");
  assert.equal(tokens.accessToken, "at2");
  assert.equal(tokens.refreshToken, "rt2");
});

test("refresh: huggingface uses Basic auth + client_id body, no secret in body", async () => {
  const { fetchFn, calls } = mockFetch({
    status: 200,
    text: json({ access_token: "hf_at2", refresh_token: "hf_rt2", expires_in: 28800 })
  });
  const tokens = await refreshOAuthToken("huggingface", {
    refreshToken: "hf_rt1",
    clientId: "cid",
    clientSecret: "sec",
    fetchFn
  });
  assert.equal(calls[0]?.url, "https://huggingface.co/oauth/token");
  assert.equal(
    calls[0]?.headers.authorization,
    "Basic " + Buffer.from("cid:sec").toString("base64")
  );
  const body = new URLSearchParams(calls[0]?.body);
  assert.equal(body.get("client_id"), "cid");
  assert.equal(body.get("client_secret"), null);
  assert.equal(tokens.accessToken, "hf_at2");
});

test("revoke: no endpoint, body auth, basic auth, refusal, network", async () => {
  const unused = mockFetch({ status: 200, text: "{}" });
  assert.equal(
    await revokeOAuthToken("bitbucket", {
      token: "t",
      clientId: "cid",
      clientSecret: "s",
      fetchFn: unused.fetchFn
    }),
    false
  );
  assert.equal(unused.calls.length, 0);

  const google = mockFetch({ status: 200, text: "" });
  assert.equal(
    await revokeOAuthToken("google_drive", {
      token: "t",
      clientId: "cid",
      clientSecret: "s",
      fetchFn: google.fetchFn
    }),
    true
  );
  assert.equal(google.calls[0]?.url, "https://oauth2.googleapis.com/revoke");
  const gBody = new URLSearchParams(google.calls[0]?.body);
  assert.equal(gBody.get("token"), "t");
  assert.equal(gBody.get("client_secret"), "s");

  const x = mockFetch({ status: 204, text: "" });
  assert.equal(
    await revokeOAuthToken("x", { token: "t", clientId: "cid", clientSecret: "s", fetchFn: x.fetchFn }),
    true
  );
  assert.match(x.calls[0]?.headers.authorization ?? "", /^Basic /);
  const xBody = new URLSearchParams(x.calls[0]?.body);
  assert.equal(xBody.get("client_id"), null);
  assert.equal(xBody.get("token_type_hint"), "refresh_token");
  assert.equal(xBody.get("client_secret"), null);

  const refused = mockFetch({ status: 400, text: "{}" });
  assert.equal(
    await revokeOAuthToken("slack", {
      token: "t",
      clientId: "cid",
      clientSecret: "s",
      fetchFn: refused.fetchFn
    }),
    false
  );

  const down = mockFetch(new Error("down"));
  const err = await problem(
    revokeOAuthToken("slack", { token: "t", clientId: "cid", clientSecret: "s", fetchFn: down.fetchFn })
  );
  assert.equal(err.code, "slack_oauth_failed");
  assert.equal(err.retryable, true);

  const eUnknown = await problem(
    revokeOAuthToken("plaid", { token: "t", clientId: "c", clientSecret: "s", fetchFn: down.fetchFn })
  );
  assert.equal(eUnknown.code, "plaid_oauth_failed");
});

test("encode/parse OAuth credential roundtrip and rejection shapes", () => {
  const stored = encodeOAuthCredential(
    {
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: 123456789,
      scope: "read",
      extra: { shop: "s.myshopify.com" }
    },
    { pageId: "99" }
  );
  assert.deepEqual(JSON.parse(stored), {
    v: 3,
    oauth: {
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: 123456789,
      scope: "read",
      extra: { shop: "s.myshopify.com" }
    },
    fields: { pageId: "99" }
  });
  assert.deepEqual(parseOAuthCredential(stored), {
    accessToken: "at",
    refreshToken: "rt",
    expiresAt: 123456789,
    scope: "read",
    extra: { shop: "s.myshopify.com" },
    fields: { pageId: "99" }
  });

  const minimal = encodeOAuthCredential({ accessToken: "at", extra: {} });
  assert.deepEqual(parseOAuthCredential(minimal), { accessToken: "at", fields: {} });

  assert.equal(parseOAuthCredential("plain-token"), null);
  assert.equal(parseOAuthCredential(json({ v: 2, fields: { token: "t" } })), null);
  assert.equal(parseOAuthCredential(json({ v: 3, oauth: {} })), null);
  assert.equal(parseOAuthCredential(json({ v: 3, oauth: { accessToken: "" } })), null);
  assert.equal(parseOAuthCredential("null"), null);

  // Mistyped optionals are dropped, not trusted.
  const messy = parseOAuthCredential(
    json({
      v: 3,
      oauth: {
        accessToken: "at",
        refreshToken: "",
        expiresAt: "soon",
        scope: 7,
        extra: { shop: "s.myshopify.com", count: 3 }
      },
      fields: { pageId: "1", bad: 2 }
    })
  );
  assert.deepEqual(messy, {
    accessToken: "at",
    extra: { shop: "s.myshopify.com" },
    fields: { pageId: "1" }
  });
});

test("decodeConnectorCredential understands the v3 OAuth envelope", () => {
  const stored = encodeOAuthCredential(
    { accessToken: "shpat_x", extra: { shop: "real.myshopify.com" } },
    { shop: "stale.myshopify.com", note: "kept" }
  );
  // Extra (from the token response) wins over stored fields.
  assert.deepEqual(decodeConnectorCredential("shopify", stored), {
    token: "shpat_x",
    fields: { shop: "real.myshopify.com", note: "kept" },
    oauth: true
  });

  // Single-token and OpenAI-compatible connectors decode v3 too.
  assert.deepEqual(
    decodeConnectorCredential("notion", encodeOAuthCredential({ accessToken: "ntn_x" })),
    { token: "ntn_x", fields: {}, oauth: true }
  );
  assert.deepEqual(
    decodeConnectorCredential("openai_compatible", encodeOAuthCredential({ accessToken: "sk-x" })),
    { token: "sk-x", fields: {}, oauth: true }
  );

  // Non-string field/extra values are dropped; missing maps are fine.
  const messy = json({
    v: 3,
    oauth: { accessToken: "at", extra: { team_id: "T1", count: 3 } },
    fields: { pageId: "9", bad: null }
  });
  assert.deepEqual(decodeConnectorCredential("facebook", messy), {
    token: "at",
    fields: { pageId: "9", team_id: "T1" },
    oauth: true
  });
  assert.deepEqual(
    decodeConnectorCredential("slack", json({ v: 3, oauth: { accessToken: "xoxb" } })),
    { token: "xoxb", fields: {}, oauth: true }
  );

  // Older shapes are untouched: plain token, JSON null, v3 w/o token.
  assert.deepEqual(decodeConnectorCredential("notion", "ntn_plain"), {
    token: "ntn_plain",
    fields: {}
  });
  assert.deepEqual(decodeConnectorCredential("notion", "null"), { token: "null", fields: {} });
  const tokenless = json({ v: 3, oauth: {} });
  assert.deepEqual(decodeConnectorCredential("notion", tokenless), {
    token: tokenless,
    fields: {}
  });
});

test("trello: OAuth 2.0 authorize URL and JSON token exchange", async () => {
  const url = new URL(
    buildAuthorizeUrl("trello", {
      clientId: "cid",
      redirectUri: "https://blud.example/v1/connectors/trello/oauth/callback",
      state: "st",
      codeChallenge: "chal"
    })
  );
  assert.equal(url.origin + url.pathname, "https://auth.atlassian.com/authorize");
  assert.match(url.searchParams.get("scope") ?? "", /read:board:trello/);
  assert.match(url.searchParams.get("scope") ?? "", /offline_access/);
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(oauthProvider("trello")?.clientIdEnv, "TRELLO_OAUTH_CLIENT_ID");

  const { fetchFn, calls } = mockFetch({
    status: 200,
    text: json({ access_token: "at", refresh_token: "rt", expires_in: 3600 })
  });
  const tokens = await exchangeOAuthCode("trello", {
    code: "code1",
    clientId: "cid",
    clientSecret: "secret",
    redirectUri: "https://blud.example/v1/connectors/trello/oauth/callback",
    codeVerifier: "verifier",
    fetchFn
  });
  assert.equal(calls[0]?.url, "https://auth.atlassian.com/oauth/token");
  assert.equal(calls[0]?.headers["content-type"], "application/json");
  const body = JSON.parse(calls[0]?.body ?? "{}") as Record<string, string>;
  assert.equal(body.grant_type, "authorization_code");
  assert.equal(body.code_verifier, "verifier");
  assert.equal(tokens.accessToken, "at");
  assert.equal(tokens.refreshToken, "rt");
});

test("revoke shapes: bearer, stripe deauthorize, github delete, meta delete", async () => {
  const dropbox = mockFetch({ status: 200, text: "{}" });
  assert.equal(
    await revokeOAuthToken("dropbox", {
      token: "rt",
      clientId: "cid",
      clientSecret: "s",
      fetchFn: dropbox.fetchFn
    }),
    true
  );
  // Refresh mint attempted first; mock grants no access token,
  // so the passed token is revoked directly as Bearer.
  assert.equal(dropbox.calls.at(-1)?.headers.authorization, "Bearer rt");

  const stripe = mockFetch({ status: 200, text: "{}" });
  assert.equal(
    await revokeOAuthToken("stripe", {
      token: "t",
      clientId: "ca_1",
      clientSecret: "sk",
      fetchFn: stripe.fetchFn
    }),
    false
  );
  assert.equal(stripe.calls.length, 0);
  assert.equal(
    await revokeOAuthToken("stripe", {
      token: "t",
      clientId: "ca_1",
      clientSecret: "sk",
      accountId: "acct_1",
      fetchFn: stripe.fetchFn
    }),
    true
  );
  assert.equal(new URLSearchParams(stripe.calls[0]?.body).get("stripe_user_id"), "acct_1");

  const github = mockFetch({ status: 204, text: "" });
  assert.equal(
    await revokeOAuthToken("github", {
      token: "t",
      clientId: "cid",
      clientSecret: "s",
      fetchFn: github.fetchFn
    }),
    true
  );
  assert.match(github.calls[0]?.url ?? "", /\/applications\/cid\/token$/);
  assert.equal(JSON.parse(github.calls[0]?.body ?? "{}").access_token, "t");

  const meta = mockFetch({ status: 200, text: "{}" });
  assert.equal(
    await revokeOAuthToken("facebook", {
      token: "t",
      clientId: "cid",
      clientSecret: "s",
      fetchFn: meta.fetchFn
    }),
    true
  );
  assert.equal(new URLSearchParams(meta.calls[0]?.body).get("access_token"), "t");
});

test("batch2: Jira JSON token exchange, Supabase/Jira/Vercel/Dropbox revoke shapes", async () => {
  // Atlassian token endpoint takes JSON, not form.
  const jira = mockFetch({ status: 200, text: json({ access_token: "at", refresh_token: "rt", expires_in: 3600 }) });
  await exchangeOAuthCode("jira", {
    code: "c", clientId: "cid", clientSecret: "s",
    redirectUri: "https://blud.up.railway.app/v1/connectors/jira/oauth/callback",
    fetchFn: jira.fetchFn
  });
  assert.equal(jira.calls[0]?.headers["content-type"], "application/json");
  assert.equal(JSON.parse(jira.calls[0]?.body ?? "{}").grant_type, "authorization_code");
  assert.equal(JSON.parse(jira.calls[0]?.body ?? "{}").client_secret, "s");

  const jiraRevoke = mockFetch({ status: 200, text: "" });
  assert.equal(await revokeOAuthToken("jira", {
    token: "rt", clientId: "cid", clientSecret: "s", fetchFn: jiraRevoke.fetchFn
  }), true);
  assert.equal(jiraRevoke.calls[0]?.url, "https://auth.atlassian.com/oauth/revoke");
  assert.deepEqual(JSON.parse(jiraRevoke.calls[0]?.body ?? "{}"),
    { client_id: "cid", client_secret: "s", token: "rt" });

  // Supabase revoke: form client credentials + refresh_token.
  const supabase = mockFetch({ status: 204, text: "" });
  assert.equal(await revokeOAuthToken("supabase", {
    token: "rt", clientId: "cid", clientSecret: "s", fetchFn: supabase.fetchFn
  }), true);
  const supaBody = new URLSearchParams(supabase.calls[0]?.body);
  assert.equal(supaBody.get("refresh_token"), "rt");
  assert.equal(supaBody.get("client_id"), "cid");
  assert.equal(supaBody.get("client_secret"), "s");
  assert.equal(supabase.calls[0]?.headers.authorization, undefined);

  // Vercel revoke: DELETE current token, Bearer, no body.
  const vercel = mockFetch({ status: 200, text: "{}" });
  assert.equal(await revokeOAuthToken("vercel", {
    token: "vci_t", clientId: "cid", clientSecret: "s", fetchFn: vercel.fetchFn
  }), true);
  assert.equal(vercel.calls[0]?.method, "DELETE");
  assert.equal(vercel.calls[0]?.url, "https://api.vercel.com/v3/user/tokens/current");
  assert.equal(vercel.calls[0]?.headers.authorization, "Bearer vci_t");
  assert.equal(vercel.calls[0]?.body, "");

  // Dropbox revoke: refresh token passed in -> mint access, revoke that.
  const dropboxCalls: Call[] = [];
  const dropboxFetch: ConnectorFetch = async (url, options) => {
    dropboxCalls.push({ url, method: options.method ?? "GET", headers: options.headers ?? {}, body: options.body ?? "" });
    const text = url.includes("/oauth2/token")
      ? json({ access_token: "fresh-at", expires_in: 14400 })
      : "{}";
    return { url, status: 200, contentType: "application/json", text, truncated: false, bytes: text.length };
  };
  assert.equal(await revokeOAuthToken("dropbox", {
    token: "rt", clientId: "cid", clientSecret: "s", fetchFn: dropboxFetch
  }), true);
  assert.equal(dropboxCalls.length, 2);
  assert.equal(new URLSearchParams(dropboxCalls[0]?.body).get("refresh_token"), "rt");
  assert.equal(dropboxCalls[1]?.url, "https://api.dropboxapi.com/2/auth/token/revoke");
  assert.equal(dropboxCalls[1]?.headers.authorization, "Bearer fresh-at");
  assert.equal(dropboxCalls[1]?.body, "");

  // Dropbox fallback: passed token already an access token (refresh
  // mint refused) -> revoke it directly.
  const fallbackCalls: Call[] = [];
  const fallbackFetch: ConnectorFetch = async (url, options) => {
    fallbackCalls.push({ url, method: options.method ?? "GET", headers: options.headers ?? {}, body: options.body ?? "" });
    const refused = url.includes("/oauth2/token");
    const text = refused ? json({ error: "invalid_grant" }) : "{}";
    return { url, status: refused ? 400 : 200, contentType: "application/json", text, truncated: false, bytes: text.length };
  };
  assert.equal(await revokeOAuthToken("dropbox", {
    token: "at", clientId: "cid", clientSecret: "s", fetchFn: fallbackFetch
  }), true);
  assert.equal(fallbackCalls[1]?.headers.authorization, "Bearer at");
});

test("token payload: Slack nested rotation fields and Meta default TTL", async () => {
  const slack = mockFetch({
    status: 200,
    text: json({
      ok: true,
      access_token: "bot",
      authed_user: { id: "U1", access_token: "user", refresh_token: "rt", expires_in: 43200 }
    })
  });
  const slackTokens = await exchangeOAuthCode("slack", {
    code: "c",
    clientId: "cid",
    clientSecret: "s",
    redirectUri: "https://b/cb",
    fetchFn: slack.fetchFn
  });
  assert.equal(slackTokens.refreshToken, "rt");
  assert.ok((slackTokens.expiresAt ?? 0) > Date.now());

  const meta = mockFetch({ status: 200, text: json({ access_token: "t" }) });
  const metaTokens = await exchangeOAuthCode("facebook", {
    code: "c",
    clientId: "cid",
    clientSecret: "s",
    redirectUri: "https://b/cb",
    fetchFn: meta.fetchFn
  });
  assert.ok((metaTokens.expiresAt ?? 0) > Date.now() + 59 * 24 * 3600 * 1000);
});
