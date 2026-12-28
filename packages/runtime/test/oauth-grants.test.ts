import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ConnectorFetch } from "@blud/core";
import { parseOAuthCredential } from "@blud/core/tools/oauth.js";
import { Connections } from "@blud/runtime/connections.js";
import { ConnectorService, ConnectorServiceError } from "@blud/runtime/connectors.js";

interface Call {
  url: string;
  method: string;
  authorization: string;
}

function reply(url: string, status: number, json: unknown) {
  const text = JSON.stringify(json);
  return { url, status, contentType: "application/json", text, truncated: false, bytes: text.length };
}

function mockFetch(calls: Call[]): ConnectorFetch {
  return async (url, options) => {
    calls.push({
      url,
      method: options.method ?? "GET",
      authorization: options.headers?.authorization ?? ""
    });
    // Code exchanges (POST token endpoints).
    if (url === "https://graph.facebook.com/v22.0/oauth/access_token") {
      return reply(url, 200, { access_token: "meta-short", expires_in: 3600 });
    }
    if (url === "https://discord.com/api/oauth2/token") {
      return reply(url, 200, { access_token: "discord-user", guild: { id: "111" } });
    }
    if (url === "https://id.twitch.tv/oauth2/token") {
      return reply(url, 200, { access_token: "twitch-oauth", expires_in: 3600, scope: ["user:read:email"] });
    }
    if (url === "https://auth.atlassian.com/oauth/token") {
      return reply(url, 200, { access_token: "jira-oauth", refresh_token: "jira-refresh", expires_in: 3600 });
    }
    if (url === "https://huggingface.co/oauth/token") {
      return reply(url, 200, {
        access_token: "hf_oauth",
        expires_in: 3600,
        scope: "openid profile read-repos write-repos manage-repos"
      });
    }
    // Enrichment.
    if (url.startsWith("https://graph.facebook.com/v22.0/oauth/access_token?")) {
      return reply(url, 200, { access_token: "meta-long", expires_in: 5184000 });
    }
    if (url.startsWith("https://graph.facebook.com/v22.0/me/accounts")) {
      return reply(url, 200, {
        data: [
          {
            id: "999",
            name: "Blud Page",
            access_token: "page-token",
            instagram_business_account: { id: "ig-1", username: "blud" }
          }
        ]
      });
    }
    if (url.startsWith("https://graph.facebook.com/v22.0/debug_token")) {
      return reply(url, 200, {
        data: { granular_scopes: [{ scope: "whatsapp_business_management", target_ids: ["waba-1"] }] }
      });
    }
    if (url.startsWith("https://graph.facebook.com/v22.0/waba-1/phone_numbers")) {
      return reply(url, 200, { data: [{ id: "12345", display_phone_number: "+1 555" }] });
    }
    if (url === "https://api.atlassian.com/oauth/token/accessible-resources") {
      return reply(url, 200, [{ id: "cloud-123", url: "https://team.atlassian.net" }]);
    }
    // Verify endpoints.
    if (url.startsWith("https://graph.facebook.com/v23.0/999")) {
      return reply(url, 200, { id: "999", name: "Blud Page" });
    }
    if (url.startsWith("https://graph.facebook.com/v23.0/12345")) {
      return reply(url, 200, { verified_name: "Blud Biz", display_phone_number: "+1 555" });
    }
    if (url.startsWith("https://graph.facebook.com/v23.0/ig-1")) {
      return reply(url, 200, { id: "ig-1", username: "blud" });
    }
    if (url === "https://discord.com/api/v10/users/@me") {
      return reply(url, 200, { username: "bludbot" });
    }
    if (url === "https://id.twitch.tv/oauth2/validate") {
      return reply(url, 200, { client_id: "cid", login: "bludtv" });
    }
    if (url === "https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/myself") {
      return reply(url, 200, { displayName: "Blud" });
    }
    if (url === "https://huggingface.co/api/whoami-v2") {
      return reply(url, 200, { name: "vectolith", type: "user", auth: { accessToken: { role: "read" } } });
    }
    return reply(url, 404, { error: "unexpected url in test: " + url });
  };
}

async function harness(env: Record<string, string | undefined>, fetchOverride?: ConnectorFetch) {
  const root = await mkdtemp(join(tmpdir(), "blud-oauth-grants-"));
  const connections = new Connections(join(root, "connections.db"), { key: Buffer.alloc(32, 9) });
  const calls: Call[] = [];
  const service = new ConnectorService({
    connections,
    env,
    fetchFn: fetchOverride ?? mockFetch(calls),
    verifyGitHubToken: async () => null
  });
  return {
    service,
    connections,
    calls,
    async close() {
      await rm(root, { recursive: true, force: true });
    }
  };
}

const META_ENV = { META_OAUTH_CLIENT_ID: "cid", META_OAUTH_CLIENT_SECRET: "cs" };

async function connect(
  h: Awaited<ReturnType<typeof harness>>,
  id: string
): Promise<ReturnType<ConnectorService["entry"]>> {
  const redirectUri = "https://blud.example.com/v1/connectors/" + id + "/oauth/callback";
  const { authorizeUrl } = h.service.startOAuth("acct", id, { redirectUri });
  const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
  return h.service.handleOAuthCallback(id, { code: "code-1", state, redirectUri });
}

test("runtime: facebook/instagram/whatsapp callbacks store long-lived + captured fields, verified before store", async () => {
  const h = await harness({ ...META_ENV });
  try {
    const fb = await connect(h, "facebook");
    assert.equal(fb.status, "connected");
    assert.equal(fb.accountLabel, "Blud Page");
    const fbStored = parseOAuthCredential(h.connections.token("acct", "facebook") ?? "");
    assert.equal(fbStored?.accessToken, "meta-long");
    assert.equal(fbStored?.fields.pageId, "999");
    assert.equal(fbStored?.fields.pageToken, "page-token");
    // Verify ran with the Page token, not the dialog/long-lived user token.
    assert.ok(
      h.calls.some(
        (call) => call.url.startsWith("https://graph.facebook.com/v23.0/999") && call.authorization === "Bearer page-token"
      )
    );

    const ig = await connect(h, "instagram");
    assert.equal(ig.accountLabel, "@blud");
    const igStored = parseOAuthCredential(h.connections.token("acct", "instagram") ?? "");
    assert.equal(igStored?.fields.instagramBusinessAccountId, "ig-1");
    assert.equal(igStored?.fields.pageToken, "page-token");

    const wa = await connect(h, "whatsapp");
    assert.match(wa.accountLabel ?? "", /Blud Biz/);
    const waStored = parseOAuthCredential(h.connections.token("acct", "whatsapp") ?? "");
    assert.equal(waStored?.accessToken, "meta-long");
    assert.equal(waStored?.fields.phoneNumberId, "12345");
    assert.equal(waStored?.fields.wabaId, "waba-1");
  } finally {
    await h.close();
  }
});

test("runtime: discord hidden without DISCORD_BOT_TOKEN, ready + bot token stored with it", async () => {
  const env: Record<string, string | undefined> = {
    DISCORD_OAUTH_CLIENT_ID: "cid",
    DISCORD_OAUTH_CLIENT_SECRET: "cs"
  };
  const h = await harness(env);
  try {
    const hidden = h.service.entry("acct", "discord");
    assert.equal(hidden.oauth?.ready, false);
    assert.deepEqual(hidden.oauth?.env, ["DISCORD_OAUTH_CLIENT_ID", "DISCORD_OAUTH_CLIENT_SECRET", "DISCORD_BOT_TOKEN"]);
    assert.equal(
      h.service.catalog("acct").some((entry) => entry.id === "discord"),
      false,
      "hidden, not a dead Connect"
    );
    assert.throws(
      () => h.service.startOAuth("acct", "discord", { redirectUri: "https://blud.example.com/cb" }),
      (error: unknown) =>
        error instanceof ConnectorServiceError &&
        error.code === "oauth_not_configured" &&
        /DISCORD_BOT_TOKEN/.test(error.message)
    );

    env.DISCORD_BOT_TOKEN = "bot-token";
    assert.equal(h.service.entry("acct", "discord").oauth?.ready, true);
    const entry = await connect(h, "discord");
    assert.equal(entry.accountLabel, "bludbot");
    const stored = parseOAuthCredential(h.connections.token("acct", "discord") ?? "");
    assert.equal(stored?.accessToken, "discord-user");
    assert.equal(stored?.fields.botToken, "bot-token");
    assert.equal(stored?.fields.guild_id, "111");
    assert.ok(
      h.calls.some((call) => call.url.endsWith("/users/@me") && call.authorization === "Bot bot-token"),
      "verify used the bot token"
    );
  } finally {
    await h.close();
  }
});

test("runtime: twitch stores client id, jira stores cloudId, HF access scope survives beside granted scopes", async () => {
  const h = await harness({
    TWITCH_OAUTH_CLIENT_ID: "cid",
    TWITCH_OAUTH_CLIENT_SECRET: "cs",
    JIRA_OAUTH_CLIENT_ID: "cid",
    JIRA_OAUTH_CLIENT_SECRET: "cs",
    HUGGINGFACE_OAUTH_CLIENT_ID: "cid",
    HUGGINGFACE_OAUTH_CLIENT_SECRET: "cs"
  });
  try {
    const twitch = await connect(h, "twitch");
    assert.equal(twitch.accountLabel, "@bludtv");
    assert.equal(
      parseOAuthCredential(h.connections.token("acct", "twitch") ?? "")?.fields.clientId,
      "cid"
    );

    const jira = await connect(h, "jira");
    assert.equal(jira.accountLabel, "Blud");
    const jiraStored = parseOAuthCredential(h.connections.token("acct", "jira") ?? "");
    assert.equal(jiraStored?.fields.cloud_id, "cloud-123");
    assert.equal(jiraStored?.fields.site, "team.atlassian.net");

    const hf = await connect(h, "huggingface");
    assert.equal(hf.accessLevel, "admin", "manage-repos grant reports admin, not read");
    assert.equal(hf.accessWarning, undefined);
    const scopes = h.connections.get("acct", "huggingface")?.scopes ?? [];
    assert.ok(scopes.includes("access:admin"));
    assert.ok(scopes.includes("manage-repos"));
  } finally {
    await h.close();
  }
});

test("runtime: enrichment failure (no Page granted) fails connect honestly and stores nothing", async () => {
  const fetchFn: ConnectorFetch = async (url) => {
    if (url === "https://graph.facebook.com/v22.0/oauth/access_token") {
      return reply(url, 200, { access_token: "meta-short" });
    }
    if (url.startsWith("https://graph.facebook.com/v22.0/oauth/access_token?")) {
      return reply(url, 200, { access_token: "meta-long" });
    }
    return reply(url, 200, { data: [] });
  };
  const h = await harness({ ...META_ENV }, fetchFn);
  try {
    await assert.rejects(
      connect(h, "facebook"),
      (error: unknown) =>
        error instanceof ConnectorServiceError &&
        error.status === 400 &&
        error.code === "facebook_oauth_failed" &&
        /No Facebook Page was granted/.test(error.message)
    );
    assert.equal(h.connections.get("acct", "facebook"), undefined, "nothing stored");
  } finally {
    await h.close();
  }
});
