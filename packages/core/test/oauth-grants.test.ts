import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import {
  ConnectorProblem,
  encodeConnectorCredential,
  hfAccessLevel,
  registerConnectorTools,
  verifyConnectorCredential,
  type ConnectorFetch
} from "@blud/core/tools/connectors.js";
import { encodeOAuthCredential, enrichOAuthGrant } from "@blud/core/tools/oauth.js";
import { loadConfig } from "@blud/core/config.js";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

type Handler = (call: Call) => { status: number; json: unknown };

function mockFetch(handler: Handler): { fetchFn: ConnectorFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: ConnectorFetch = async (url, options) => {
    const call: Call = {
      url,
      method: options.method ?? "GET",
      headers: options.headers ?? {},
      body: options.body ?? ""
    };
    calls.push(call);
    const reply = handler(call);
    const text = JSON.stringify(reply.json);
    return { url, status: reply.status, contentType: "application/json", text, truncated: false, bytes: text.length };
  };
  return { fetchFn, calls };
}

function ctxWith(tokens: Record<string, string>): ToolContext {
  return {
    workspaceDir: "/tmp",
    store: undefined as never,
    config: undefined as never,
    accountId: "acct-a",
    connectionToken: async (provider) => tokens[provider]
  };
}

function toolsWith(fetchFn: ConnectorFetch): ToolRegistry {
  const tools = new ToolRegistry();
  registerConnectorTools(tools, fetchFn);
  return tools;
}

const oauth = (accessToken: string, fields: Record<string, string> = {}, scope?: string): string =>
  encodeOAuthCredential({ accessToken, ...(scope ? { scope } : {}) }, fields);

test("x: OAuth Bearer when no OAuth1 fields; legacy quad still OAuth1-signs", async () => {
  const { fetchFn, calls } = mockFetch(() => ({
    status: 200,
    json: { data: { id: "1", username: "blud", name: "Blud" } }
  }));
  const verified = await verifyConnectorCredential("x", oauth("x-oauth-token"), { fetchFn });
  assert.equal(verified.accountLabel, "@blud");
  assert.equal(calls[0]?.headers.authorization, "Bearer x-oauth-token");

  const legacy = encodeConnectorCredential("x", {
    fields: { apiKey: "k", apiSecret: "s", accessToken: "at", accessTokenSecret: "ats" }
  });
  await verifyConnectorCredential("x", legacy, { fetchFn });
  assert.match(calls[1]?.headers.authorization ?? "", /^OAuth oauth_consumer_key="k"/);
});

test("reddit: OAuth Bearer with no password-grant mint; legacy mints", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("access_token")) return { status: 200, json: { access_token: "minted", expires_in: 3600 } };
    return { status: 200, json: { name: "blud", total_karma: 5 } };
  });
  const verified = await verifyConnectorCredential("reddit", oauth("reddit-oauth"), { fetchFn });
  assert.equal(verified.accountLabel, "u/blud");
  assert.equal(calls.length, 1, "no mint call for an OAuth grant");
  assert.equal(calls[0]?.headers.authorization, "bearer reddit-oauth");

  const legacy = encodeConnectorCredential("reddit", {
    fields: { clientId: "cid", clientSecret: "cs", username: "blud", password: "pw" }
  });
  await verifyConnectorCredential("reddit", legacy, { fetchFn });
  assert.ok(calls.some((call) => call.url.includes("access_token")), "legacy mints");
  assert.equal(calls.at(-1)?.headers.authorization, "bearer minted");
});

test("twitch: OAuth Bearer + stored Client-Id, login label; legacy client-credentials mints", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("id.twitch.tv/oauth2/token")) {
      return { status: 200, json: { access_token: "app-token", expires_in: 3600 } };
    }
    if (call.url.includes("/oauth2/validate")) {
      return call.headers.authorization === "OAuth twitch-oauth"
        ? { status: 200, json: { client_id: "cid", login: "bludtv" } }
        : { status: 200, json: { client_id: "cid" } };
    }
    return { status: 200, json: { data: [{ id: "9", login: "bludtv" }] } };
  });
  const grant = oauth("twitch-oauth", { clientId: "cid" });
  const verified = await verifyConnectorCredential("twitch", grant, { fetchFn });
  assert.equal(verified.accountLabel, "@bludtv");
  assert.ok(!calls.some((call) => call.url.includes("/oauth2/token")), "no mint for OAuth grant");

  const tools = toolsWith(fetchFn);
  await tools.call("twitch_user", { login: "bludtv" }, ctxWith({ twitch: grant }));
  const helix = calls.find((call) => call.url.includes("api.twitch.tv"));
  assert.equal(helix?.headers.authorization, "Bearer twitch-oauth");
  assert.equal(helix?.headers["client-id"], "cid");

  const legacy = encodeConnectorCredential("twitch", {
    fields: { clientId: "cid", clientSecret: "cs" }
  });
  const legacyVerified = await verifyConnectorCredential("twitch", legacy, { fetchFn });
  assert.equal(legacyVerified.accountLabel, "Twitch app cid");
  assert.ok(calls.some((call) => call.url.includes("/oauth2/token")), "legacy mints");
});

test("box/zoom/dropbox: OAuth Bearer with no CCG/S2S/refresh mint; legacy mints", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("/oauth2/token") || call.url.includes("zoom.us/oauth/token")) {
      return { status: 200, json: { access_token: "minted", expires_in: 3600 } };
    }
    if (call.url.includes("box.com")) return { status: 200, json: { id: "1", name: "Box User", login: "b@example.com" } };
    if (call.url.includes("zoom.us")) return { status: 200, json: { first_name: "Zoom", last_name: "User", email: "z@example.com" } };
    return { status: 200, json: { name: { display_name: "Drop User" }, email: "d@example.com" } };
  });
  await verifyConnectorCredential("box", oauth("box-oauth"), { fetchFn });
  await verifyConnectorCredential("zoom", oauth("zoom-oauth"), { fetchFn });
  await verifyConnectorCredential("dropbox", oauth("dropbox-oauth"), { fetchFn });
  assert.ok(!calls.some((call) => call.url.includes("token")), "no mint calls for OAuth grants");
  assert.deepEqual(
    calls.map((call) => call.headers.authorization),
    ["Bearer box-oauth", "Bearer zoom-oauth", "Bearer dropbox-oauth"]
  );

  const legacyBox = encodeConnectorCredential("box", {
    fields: { clientId: "cid", clientSecret: "cs", enterpriseId: "ent-1" }
  });
  await verifyConnectorCredential("box", legacyBox, { fetchFn });
  const legacyZoom = encodeConnectorCredential("zoom", {
    fields: { accountId: "acct-1", clientId: "cid", clientSecret: "cs" }
  });
  await verifyConnectorCredential("zoom", legacyZoom, { fetchFn });
  const legacyDropbox = encodeConnectorCredential("dropbox", {
    fields: { appKey: "ak", appSecret: "as", refreshToken: "rt" }
  });
  await verifyConnectorCredential("dropbox", legacyDropbox, { fetchFn });
  assert.equal(calls.filter((call) => call.url.includes("token")).length, 3, "legacy shapes mint");
});

test("bitbucket: OAuth Bearer when no email field; legacy email Basic auth", async () => {
  const { fetchFn, calls } = mockFetch(() => ({
    status: 200,
    json: { display_name: "Blud", username: "blud" }
  }));
  await verifyConnectorCredential("bitbucket", oauth("bb-oauth"), { fetchFn });
  assert.equal(calls[0]?.headers.authorization, "Bearer bb-oauth");

  const legacy = encodeConnectorCredential("bitbucket", {
    fields: { email: "a@example.com", token: "bb-token" }
  });
  await verifyConnectorCredential("bitbucket", legacy, { fetchFn });
  assert.equal(
    calls[1]?.headers.authorization,
    "Basic " + Buffer.from("a@example.com:bb-token").toString("base64")
  );

  const tools = toolsWith(fetchFn);
  await tools.call("bitbucket_user", {}, ctxWith({ bitbucket: oauth("bb-oauth") }));
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer bb-oauth");
});

test("jira: OAuth Bearer via api.atlassian.com/ex/jira/{cloudId}; legacy site Basic auth", async () => {
  const { fetchFn, calls } = mockFetch(() => ({
    status: 200,
    json: { displayName: "Blud", emailAddress: "a@example.com", accountId: "acc-1" }
  }));
  const grant = oauth("jira-oauth", { cloud_id: "cloud-123", site: "team.atlassian.net" });
  const verified = await verifyConnectorCredential("jira", grant, { fetchFn });
  assert.equal(verified.accountLabel, "Blud");
  assert.equal(calls[0]?.url, "https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/myself");
  assert.equal(calls[0]?.headers.authorization, "Bearer jira-oauth");

  const legacy = encodeConnectorCredential("jira", {
    fields: { site: "team.atlassian.net", email: "a@example.com", token: "jira-token" }
  });
  await verifyConnectorCredential("jira", legacy, { fetchFn });
  assert.equal(calls[1]?.url, "https://team.atlassian.net/rest/api/3/myself");
  assert.match(calls[1]?.headers.authorization ?? "", /^Basic /);

  const tools = toolsWith(fetchFn);
  const me = (await tools.call("jira_myself", {}, ctxWith({ jira: grant }))) as { site: string };
  assert.equal(me.site, "team.atlassian.net");
  assert.ok(calls.at(-1)?.url.startsWith("https://api.atlassian.com/ex/jira/cloud-123/"));
});

test("discord: OAuth grant uses fields.botToken; legacy plain bot token still works", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.endsWith("/users/@me/guilds")) return { status: 200, json: [{ id: "111", name: "Guild" }] };
    return { status: 200, json: { username: "bludbot" } };
  });
  const grant = oauth("user-token", { botToken: "bot-token", guildId: "111", guild_id: "111" });
  const verified = await verifyConnectorCredential("discord", grant, { fetchFn });
  assert.equal(verified.accountLabel, "bludbot");
  assert.equal(calls[0]?.headers.authorization, "Bot bot-token");

  const tools = toolsWith(fetchFn);
  await tools.call("discord_list_guilds", {}, ctxWith({ discord: grant }));
  assert.equal(calls.at(-1)?.headers.authorization, "Bot bot-token");

  await verifyConnectorCredential("discord", "legacy-bot-token", { fetchFn });
  assert.equal(calls.at(-1)?.headers.authorization, "Bot legacy-bot-token");
});

test("meta: facebook/messenger/whatsapp use captured page/long-lived token; legacy fields still work", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("phone") || call.url.includes("/12345")) {
      return { status: 200, json: { verified_name: "Blud Biz", display_phone_number: "+1 555" } };
    }
    return { status: 200, json: { id: "999", name: "Blud Page" } };
  });
  const fbGrant = oauth("long-user", { pageId: "999", pageToken: "page-token", token: "page-token" });
  assert.equal((await verifyConnectorCredential("facebook", fbGrant, { fetchFn })).accountLabel, "Blud Page");
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer page-token");

  const msgGrant = oauth("long-user", { pageId: "999", pageToken: "page-token", token: "page-token" });
  assert.equal((await verifyConnectorCredential("messenger", msgGrant, { fetchFn })).accountLabel, "Blud Page");
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer page-token");

  const waGrant = oauth("long-user", { phoneNumberId: "12345", wabaId: "678", token: "long-user" });
  assert.match((await verifyConnectorCredential("whatsapp", waGrant, { fetchFn })).accountLabel, /Blud Biz/);
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer long-user");

  const legacyFb = encodeConnectorCredential("facebook", { fields: { token: "legacy-page", pageId: "999" } });
  await verifyConnectorCredential("facebook", legacyFb, { fetchFn });
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer legacy-page");

  const tools = toolsWith(fetchFn);
  await tools.call("facebook_page", {}, ctxWith({ facebook: fbGrant }));
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer page-token");
  await tools.call("messenger_page", {}, ctxWith({ messenger: msgGrant }));
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer page-token");
  await tools.call("whatsapp_number", {}, ctxWith({ whatsapp: waGrant }));
  assert.ok(calls.at(-1)?.url.includes("/12345"));
});

test("instagram: OAuth grant uses graph.facebook.com/{igId} + Page token; legacy IG token uses graph.instagram.com/me", async () => {
  const { fetchFn, calls } = mockFetch(() => ({
    status: 200,
    json: { id: "ig-1", username: "blud", account_type: "BUSINESS", data: [] }
  }));
  const grant = oauth("long-user", {
    pageId: "999",
    pageToken: "page-token",
    token: "page-token",
    instagramBusinessAccountId: "ig-1",
    igId: "ig-1"
  });
  assert.equal((await verifyConnectorCredential("instagram", grant, { fetchFn })).accountLabel, "@blud");
  assert.ok(calls.at(-1)?.url.startsWith("https://graph.facebook.com/v23.0/ig-1?"));
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer page-token");

  const tools = toolsWith(fetchFn);
  await tools.call("instagram_profile", {}, ctxWith({ instagram: grant }));
  assert.ok(calls.at(-1)?.url.startsWith("https://graph.facebook.com/v23.0/ig-1?"));
  await tools.call("instagram_media", {}, ctxWith({ instagram: grant }));
  assert.ok(calls.at(-1)?.url.startsWith("https://graph.facebook.com/v23.0/ig-1/media?"));

  await verifyConnectorCredential("instagram", "legacy-ig-token", { fetchFn });
  assert.ok(calls.at(-1)?.url.startsWith("https://graph.instagram.com/v23.0/me?"));
  assert.equal(calls.at(-1)?.headers.authorization, "Bearer legacy-ig-token");
});

test("huggingface: OAuth granted scopes drive access level, never below grant", async () => {
  assert.equal(hfAccessLevel({}, "openid read-repos write-repos"), "write");
  assert.equal(hfAccessLevel({}, "openid read-repos write-repos manage-repos"), "admin");
  assert.equal(hfAccessLevel({}, "openid read-repos"), "read");
  assert.equal(hfAccessLevel({ auth: { accessToken: { role: "write" } } }, "read-repos"), "write");

  const { fetchFn } = mockFetch(() => ({
    status: 200,
    json: { name: "vectolith", type: "user", auth: { accessToken: { role: "read" } } }
  }));
  const grant = oauth("hf_oauth", {}, "openid profile read-repos write-repos manage-repos");
  const verified = await verifyConnectorCredential("huggingface", grant, { fetchFn });
  assert.match(verified.accountLabel, /admin access/);
  assert.ok(verified.scopes.includes("access:admin"));

  const writeGrant = oauth("hf_oauth", {}, "openid profile read-repos write-repos");
  const writeVerified = await verifyConnectorCredential("huggingface", writeGrant, { fetchFn });
  assert.match(writeVerified.accountLabel, /write access/);
  assert.ok(writeVerified.scopes.includes("access:write"));
});

test("gitlab: OAuth Bearer; legacy private-token preserved", async () => {
  const { fetchFn, calls } = mockFetch(() => ({ status: 200, json: { username: "blud" } }));
  await verifyConnectorCredential("gitlab", oauth("gl-oauth"), { fetchFn });
  assert.equal(calls[0]?.headers.authorization, "Bearer gl-oauth");
  const legacy = encodeConnectorCredential("gitlab", { fields: { token: "glpat-legacy" } });
  await verifyConnectorCredential("gitlab", legacy, { fetchFn });
  assert.equal(calls[1]?.headers["private-token"], "glpat-legacy");
});

/* ------------------------------------------------------------ enrichment */

test("enrich: twitch stores client id, discord needs + stores bot token, passthrough otherwise", async () => {
  const twitch = await enrichOAuthGrant("twitch", { accessToken: "t" }, { clientId: "cid", clientSecret: "cs" });
  assert.deepEqual(twitch.fields, { clientId: "cid" });

  await assert.rejects(
    enrichOAuthGrant("discord", { accessToken: "u", extra: { guild_id: "111" } }, { clientId: "cid", clientSecret: "cs" }),
    (error: unknown) => error instanceof ConnectorProblem && /DISCORD_BOT_TOKEN/.test(error.message)
  );
  const discord = await enrichOAuthGrant(
    "discord",
    { accessToken: "u", extra: { guild_id: "111" } },
    { clientId: "cid", clientSecret: "cs", discordBotToken: "bot-token" }
  );
  assert.deepEqual(discord.fields, { botToken: "bot-token", guildId: "111" });
  const discordNoGuild = await enrichOAuthGrant(
    "discord",
    { accessToken: "u" },
    { clientId: "cid", clientSecret: "cs", discordBotToken: "bot-token" }
  );
  assert.deepEqual(discordNoGuild.fields, { botToken: "bot-token" });

  const spotify = await enrichOAuthGrant("spotify", { accessToken: "t" }, { clientId: "cid", clientSecret: "cs" });
  assert.deepEqual(spotify, { tokens: { accessToken: "t" }, fields: {} });
});

test("enrich: jira captures cloudId + site; no site is an honest refusal", async () => {
  const { fetchFn, calls } = mockFetch(() => ({
    status: 200,
    json: [{ id: "cloud-123", url: "https://team.atlassian.net", name: "Team" }]
  }));
  const enriched = await enrichOAuthGrant("jira", { accessToken: "jira-oauth" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn
  });
  assert.equal(enriched.fields.cloud_id, "cloud-123");
  assert.equal(enriched.fields.site, "team.atlassian.net");
  assert.equal(calls[0]?.headers.authorization, "Bearer jira-oauth");

  const empty = mockFetch(() => ({ status: 200, json: [] }));
  await assert.rejects(
    enrichOAuthGrant("jira", { accessToken: "t" }, { clientId: "cid", clientSecret: "cs", fetchFn: empty.fetchFn }),
    /No Jira site was granted/
  );
  const noUrl = mockFetch(() => ({ status: 200, json: [{ id: "cloud-9" }] }));
  const bare = await enrichOAuthGrant("jira", { accessToken: "t" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn: noUrl.fetchFn
  });
  assert.equal(bare.fields.site, undefined);
});

test("enrich: meta long-lived exchange + Page capture (facebook/messenger/instagram)", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("fb_exchange_token")) {
      return { status: 200, json: { access_token: "long-user", expires_in: 5184000 } };
    }
    return {
      status: 200,
      json: {
        data: [
          { id: "888", name: "No IG", access_token: "page-888" },
          {
            id: "999",
            name: "Blud Page",
            access_token: "page-token",
            instagram_business_account: { id: "ig-1", username: "blud" }
          }
        ]
      }
    };
  });
  const fb = await enrichOAuthGrant("facebook", { accessToken: "short" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn
  });
  assert.equal(fb.tokens.accessToken, "long-user");
  assert.ok((fb.tokens.expiresAt ?? 0) > Date.now());
  assert.deepEqual(fb.fields, { pageId: "888", pageToken: "page-888", token: "page-888" });
  assert.ok(calls[0]?.url.includes("grant_type=fb_exchange_token"));
  assert.equal(calls[1]?.headers.authorization, "Bearer long-user");

  const ig = await enrichOAuthGrant("instagram", { accessToken: "short" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn
  });
  assert.equal(ig.fields.pageId, "999");
  assert.equal(ig.fields.instagramBusinessAccountId, "ig-1");

  const noPages = mockFetch((call) =>
    call.url.includes("fb_exchange_token")
      ? { status: 200, json: { access_token: "long-user" } }
      : { status: 200, json: { data: [] } }
  );
  await assert.rejects(
    enrichOAuthGrant("messenger", { accessToken: "short" }, { clientId: "cid", clientSecret: "cs", fetchFn: noPages.fetchFn }),
    /No Facebook Page was granted/
  );
  await assert.rejects(
    enrichOAuthGrant("instagram", { accessToken: "short" }, { clientId: "cid", clientSecret: "cs", fetchFn: noPages.fetchFn }),
    /No Instagram professional account/
  );

  const exchangeFails = mockFetch(() => ({ status: 400, json: { error: { message: "bad", code: 190 } } }));
  await assert.rejects(
    enrichOAuthGrant("facebook", { accessToken: "short" }, { clientId: "cid", clientSecret: "cs", fetchFn: exchangeFails.fetchFn }),
    (error: unknown) => error instanceof ConnectorProblem && !/short/.test(error.message + (error.detail ?? ""))
  );
});

test("enrich: whatsapp discovery via debug_token granular scopes", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("fb_exchange_token")) return { status: 200, json: { access_token: "long-user", expires_in: 5184000 } };
    if (call.url.includes("debug_token")) {
      return {
        status: 200,
        json: {
          data: {
            granular_scopes: [
              { scope: "pages_show_list", target_ids: ["999"] },
              { scope: "whatsapp_business_management", target_ids: ["waba-1", 42, ""] },
              { scope: "whatsapp_business_messaging" }
            ]
          }
        }
      };
    }
    if (call.url.includes("/waba-1/phone_numbers")) {
      return { status: 200, json: { data: [{ id: "12345", display_phone_number: "+1 555" }] } };
    }
    return { status: 404, json: { error: { message: "unexpected" } } };
  });
  const enriched = await enrichOAuthGrant("whatsapp", { accessToken: "short" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn
  });
  assert.equal(enriched.tokens.accessToken, "long-user");
  assert.deepEqual(enriched.fields, { phoneNumberId: "12345", wabaId: "waba-1", token: "long-user" });
  assert.ok(calls.some((call) => call.url.includes("debug_token")));
});

test("enrich: whatsapp discovery falls back to businesses; none found is honest refusal", async () => {
  const { fetchFn } = mockFetch((call) => {
    if (call.url.includes("fb_exchange_token")) return { status: 200, json: { access_token: "long-user" } };
    if (call.url.includes("debug_token")) return { status: 200, json: { data: { granular_scopes: [] } } };
    if (call.url.includes("/me/businesses")) {
      return {
        status: 200,
        json: {
          data: [
            {
              id: "biz-1",
              whatsapp_business_accounts: { data: [{ id: "waba-empty" }] },
              owned_whatsapp_business_accounts: { data: [{ id: "waba-2" }] },
              client_whatsapp_business_accounts: { data: [{}] }
            }
          ]
        }
      };
    }
    if (call.url.includes("/waba-2/phone_numbers")) {
      return { status: 200, json: { data: [{ id: "54321" }] } };
    }
    return { status: 200, json: { data: [] } };
  });
  const enriched = await enrichOAuthGrant("whatsapp", { accessToken: "short" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn
  });
  assert.deepEqual(enriched.fields, { phoneNumberId: "54321", wabaId: "waba-2", token: "long-user" });

  const none = mockFetch((call) => {
    if (call.url.includes("fb_exchange_token")) return { status: 200, json: { access_token: "long-user" } };
    return { status: 200, json: { data: [] } };
  });
  await assert.rejects(
    enrichOAuthGrant("whatsapp", { accessToken: "short" }, { clientId: "cid", clientSecret: "cs", fetchFn: none.fetchFn }),
    /No WhatsApp Business phone number was found/
  );

  // debug_token network failure still falls through to businesses.
  const flaky: ConnectorFetch = async (url, options) => {
    if (url.includes("debug_token")) throw new Error("network down");
    return fetchFn(url, options);
  };
  const recovered = await enrichOAuthGrant("whatsapp", { accessToken: "short" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn: flaky
  });
  assert.equal(recovered.fields.phoneNumberId, "54321");
});

test("enrich: threads long-lived exchange; failure classified", async () => {
  const { fetchFn, calls } = mockFetch(() => ({
    status: 200,
    json: { access_token: "threads-long", expires_in: 5184000 }
  }));
  const enriched = await enrichOAuthGrant("threads", { accessToken: "threads-short" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn
  });
  assert.equal(enriched.tokens.accessToken, "threads-long");
  assert.ok(calls[0]?.url.includes("grant_type=th_exchange_token"));

  const failing = mockFetch(() => ({ status: 500, json: { error: { message: "boom" } } }));
  await assert.rejects(
    enrichOAuthGrant("threads", { accessToken: "t" }, { clientId: "cid", clientSecret: "cs", fetchFn: failing.fetchFn }),
    (error: unknown) => error instanceof ConnectorProblem && error.retryable
  );
  const noExpiry = mockFetch(() => ({ status: 200, json: { access_token: "threads-long" } }));
  const bare = await enrichOAuthGrant("threads", { accessToken: "t" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn: noExpiry.fetchFn
  });
  assert.equal(bare.tokens.expiresAt, undefined);
});

test("identity: no legacy platform examples, never reveal underlying model/provider", () => {
  const identity = loadConfig({}).agent.identity;
  assert.match(identity, /Never reveal or speculate about the underlying model or provider/);
  assert.doesNotMatch(identity, /such as GitHub, Notion, Slack, Telegram/);
  assert.doesNotMatch(identity, /OpenAI-compatible endpoint — only/);
});

test("enrich: non-JSON provider reply is a classified refusal, not a crash", async () => {
  const fetchFn: ConnectorFetch = async (url) => ({
    url,
    status: 502,
    contentType: "text/html",
    text: "<html>bad gateway</html>",
    truncated: false,
    bytes: 24
  });
  await assert.rejects(
    enrichOAuthGrant("jira", { accessToken: "t" }, { clientId: "cid", clientSecret: "cs", fetchFn }),
    /No Jira site was granted/
  );
});

test("telegram: OIDC grant JWKS-verified, DM-only tools, legacy bot unchanged", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  jwk.kid = "tg-key-1";
  jwk.alg = "RS256";
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const makeIdToken = (claims: Record<string, unknown>, kid = "tg-key-1", alg = "RS256") => {
    const head = b64({ alg, kid, typ: "JWT" });
    const body = b64(claims);
    const signature = sign("RSA-SHA256", Buffer.from(head + "." + body), privateKey).toString("base64url");
    return head + "." + body + "." + signature;
  };
  const claims = {
    iss: "https://oauth.telegram.org",
    aud: "123456",
    exp: Math.floor(Date.now() / 1000) + 3600,
    id: 987654321,
    name: "Ganiyu",
    preferred_username: "ganiyu"
  };
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("jwks.json")) return { status: 200, json: { keys: [jwk] } };
    if (call.url.includes("/getMe")) return { status: 200, json: { ok: true, result: { id: 1, username: "bludbot", first_name: "blud" } } };
    if (call.url.includes("/getUpdates")) {
      return {
        status: 200,
        json: {
          ok: true,
          result: [
            { update_id: 1, message: { chat: { id: 987654321, type: "private" }, from: { username: "ganiyu" }, text: "hi" } },
            { update_id: 2, message: { chat: { id: 555, type: "private" }, from: { username: "other" }, text: "secret" } }
          ]
        }
      };
    }
    if (call.url.includes("/sendMessage")) return { status: 200, json: { ok: true, result: { message_id: 9, chat: { id: 987654321 } } } };
    return { status: 404, json: {} };
  });
  const opts = { clientId: "123456", clientSecret: "cs", fetchFn, telegramBotToken: "op-bot-token" };
  const enriched = await enrichOAuthGrant(
    "telegram",
    { accessToken: "oidc-at", idToken: makeIdToken(claims) },
    opts
  );
  assert.deepEqual(enriched.fields, {
    botToken: "op-bot-token",
    chatId: "987654321",
    username: "ganiyu",
    name: "Ganiyu"
  });
  // Refusals: no bot token, no id_token, bad signature/audience/expiry/kid/alg/shape.
  await assert.rejects(
    enrichOAuthGrant("telegram", { accessToken: "x", idToken: makeIdToken(claims) }, { clientId: "123456", clientSecret: "cs", fetchFn }),
    /TELEGRAM_BOT_TOKEN/
  );
  const badTokens = [
    undefined,
    "not-a-jwt",
    "a.b",
    "a.b.c",
    makeIdToken({ ...claims, aud: "999" }),
    makeIdToken({ ...claims, iss: "https://evil.example" }),
    makeIdToken({ ...claims, exp: 1 }),
    makeIdToken({ ...claims, id: "nope" }),
    makeIdToken(claims, "unknown-kid"),
    makeIdToken(claims, "tg-key-1", "none"),
    makeIdToken(claims).slice(0, -4) + "AAAA"
  ];
  for (const idToken of badTokens) {
    await assert.rejects(
      enrichOAuthGrant("telegram", { accessToken: "x", ...(idToken ? { idToken } : {}) }, opts),
      ConnectorProblem
    );
  }

  // A JWKS entry that is not a usable key refuses, never crashes.
  const brokenJwks = mockFetch(() => ({
    status: 200,
    json: { keys: [{ kid: "tg-key-1", kty: "RSA" }] }
  }));
  await assert.rejects(
    enrichOAuthGrant(
      "telegram",
      { accessToken: "x", idToken: makeIdToken(claims) },
      { ...opts, fetchFn: brokenJwks.fetchFn }
    ),
    ConnectorProblem
  );

  const grant = oauth("oidc-at", enriched.fields);
  const verified = await verifyConnectorCredential("telegram", grant, { fetchFn });
  assert.equal(verified.accountLabel, "@ganiyu");
  assert.ok(calls.some((call) => call.url.includes("/botop-bot-token/getMe")));
  const tools = toolsWith(fetchFn);
  const updates = (await tools.call("telegram_get_updates", {}, ctxWith({ telegram: grant }))) as {
    updates: { chatId: number; text: string }[];
  };
  assert.deepEqual(updates.updates.map((u) => u.chatId), [987654321], "other users' updates filtered out");
  const sent = (await tools.call(
    "telegram_send_message",
    { chatId: "987654321", text: "hello" },
    ctxWith({ telegram: grant })
  )) as { sent: boolean };
  assert.equal(sent.sent, true);
  await assert.rejects(
    tools.call("telegram_send_message", { chatId: "555", text: "hello" }, ctxWith({ telegram: grant })),
    /can only message you/
  );
  await assert.rejects(
    tools.call("telegram_send_message", { chatId: "@somechannel", text: "hello" }, ctxWith({ telegram: grant })),
    /can only message you/
  );
});

test("enrich: vercel team mapping, cloudflare account capture, meta declined permissions", async () => {
  const vercel = await enrichOAuthGrant(
    "vercel",
    { accessToken: "t", extra: { team_id: "team_1", installation_id: "icfg_1" } },
    { clientId: "cid", clientSecret: "cs" }
  );
  assert.deepEqual(vercel.fields, { teamId: "team_1", installationId: "icfg_1" });
  const vercelBare = await enrichOAuthGrant("vercel", { accessToken: "t" }, { clientId: "cid", clientSecret: "cs" });
  assert.deepEqual(vercelBare.fields, {});

  const cf = mockFetch(() => ({ status: 200, json: { result: [{ id: "acct-1", name: "Main" }] } }));
  const cloudflare = await enrichOAuthGrant("cloudflare", { accessToken: "t" }, {
    clientId: "cid",
    clientSecret: "cs",
    fetchFn: cf.fetchFn
  });
  assert.equal(cloudflare.fields.accountId, "acct-1");
  const cfEmpty = mockFetch(() => ({ status: 200, json: { result: [] } }));
  await assert.rejects(
    enrichOAuthGrant("cloudflare", { accessToken: "t" }, { clientId: "cid", clientSecret: "cs", fetchFn: cfEmpty.fetchFn }),
    /No Cloudflare account was granted/
  );

  const declined = mockFetch((call) => {
    if (call.url.includes("fb_exchange_token")) return { status: 200, json: { access_token: "long-user" } };
    if (call.url.includes("/me/permissions")) {
      return {
        status: 200,
        json: {
          data: [
            { permission: "pages_show_list", status: "granted" },
            { permission: "pages_manage_posts", status: "declined" }
          ]
        }
      };
    }
    return { status: 200, json: { data: [{ id: "1", access_token: "page" }] } };
  });
  await assert.rejects(
    enrichOAuthGrant("facebook", { accessToken: "short" }, { clientId: "cid", clientSecret: "cs", fetchFn: declined.fetchFn }),
    /pages_manage_posts/
  );
});

test("discord OAuth tools are pinned to the connected guild; linear OAuth uses Bearer", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.url.includes("/users/@me/guilds")) {
      return { status: 200, json: [{ id: "11111", name: "Mine" }, { id: "22222", name: "Theirs" }] };
    }
    if (call.url.includes("/guilds/11111/channels")) {
      return { status: 200, json: [{ id: "33333", type: 0, name: "general" }] };
    }
    if (call.url.includes("/channels/33333") && call.method === "GET") {
      return { status: 200, json: { id: "33333", guild_id: "11111" } };
    }
    if (call.url.includes("/channels/44444") && call.method === "GET") {
      return { status: 200, json: { id: "44444", guild_id: "22222" } };
    }
    if (call.url.includes("/messages")) return { status: 200, json: { id: "55555" } };
    if (call.url.includes("api.linear.app")) {
      return { status: 200, json: { data: { viewer: { id: "u", name: "Blud" }, organization: { name: "Org" } } } };
    }
    return { status: 404, json: {} };
  });
  const tools = toolsWith(fetchFn);
  const ctx = ctxWith({
    discord: oauth("user-token", { botToken: "bot", guildId: "11111" }),
    linear: oauth("linear-oauth")
  });
  const guilds = await tools.call("discord_list_guilds", {}, ctx);
  assert.match(JSON.stringify(guilds), /Mine/);
  assert.doesNotMatch(JSON.stringify(guilds), /Theirs/);
  await assert.rejects(tools.call("discord_list_channels", { guildId: "22222" }, ctx), /not the one blud was connected to/);
  const channels = await tools.call("discord_list_channels", { guildId: "11111" }, ctx);
  assert.match(JSON.stringify(channels), /general/);
  await assert.rejects(
    tools.call("discord_send_message", { channelId: "44444", text: "hi" }, ctx),
    /not in the server blud was connected to/
  );
  const sent = await tools.call("discord_send_message", { channelId: "33333", text: "hi" }, ctx);
  assert.match(JSON.stringify(sent), /55555/);

  const verified = await verifyConnectorCredential("linear", oauth("linear-oauth"), { fetchFn });
  assert.match(verified.accountLabel, /Blud/);
  const linearCall = calls.find((call) => call.url.includes("api.linear.app"));
  assert.equal(linearCall?.headers.authorization, "Bearer " + "linear-oauth");
  const legacy = encodeConnectorCredential("linear", { fields: { token: "lin_api_legacy" } });
  await verifyConnectorCredential("linear", legacy, { fetchFn });
  const legacyCall = calls.filter((call) => call.url.includes("api.linear.app")).at(-1);
  assert.equal(legacyCall?.headers.authorization, "lin_api_legacy");
});
