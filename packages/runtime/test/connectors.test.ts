import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  Agent,
  EchoModel,
  FileStore,
  ToolRegistry,
  loadConfig,
  registerConnectorTools,
  registerGitHubTools,
  registerMemoryTools,
  type ConnectorFetch
} from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { Connections } from "@blud/runtime/connections.js";
import { createRuntimeServer, type ServerDeps } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

interface Harness {
  base: string;
  root: string;
  connections: Connections;
  calls: { url: string; method: string }[];
  signUp(email: string): Promise<{ token: string; id: string }>;
  setNotionValid(valid: boolean): void;
  close(): Promise<void>;
}

async function harness(options: { env?: Record<string, string> } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-connectors-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      ...(options.env ?? {})
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const calls: { url: string; method: string }[] = [];
  let notionValid = true;
  const connectorFetch: ConnectorFetch = async (url, fetchOptions) => {
    calls.push({ url, method: fetchOptions.method ?? "GET" });
    const reply = (status: number, json: unknown) => ({
      url,
      status,
      contentType: "application/json",
      text: JSON.stringify(json),
      truncated: false,
      bytes: JSON.stringify(json).length
    });
    if (url.startsWith("https://api.notion.com/")) {
      const auth = fetchOptions.headers?.authorization ?? "";
      if (!notionValid || auth !== "Bearer ntn_good") {
        return reply(401, { code: "unauthorized", message: "API token is invalid." });
      }
      return reply(200, { name: "Blud integration" });
    }
    if (url === "https://huggingface.co/api/whoami-v2") {
      const auth = fetchOptions.headers?.authorization ?? "";
      if (auth === "Bearer hf_read") {
        return reply(200, {
          name: "vectolith",
          type: "user",
          auth: { accessToken: { displayName: "blud", role: "read" } }
        });
      }
      if (auth !== "Bearer hf_good") {
        return reply(401, { error: "Invalid username or password." });
      }
      return reply(200, {
        name: "vectolith",
        type: "user",
        auth: {
          accessToken: {
            displayName: "blud",
            role: "fineGrained",
            fineGrained: { scoped: [{ permissions: ["repo.content.read", "repo.write"] }] }
          }
        }
      });
    }
    if (url.startsWith("https://gmail.googleapis.com/")) {
      return reply(200, { emailAddress: "a@example.com" });
    }
    if (url.startsWith("https://demo.myshopify.com/")) {
      const auth = fetchOptions.headers?.["x-shopify-access-token"] ?? "";
      if (auth !== "shpat_good") return reply(401, { errors: "Invalid API key" });
      return reply(200, { data: { shop: { name: "Demo", myshopifyDomain: "demo.myshopify.com",
        currencyCode: "USD", plan: { displayName: "Basic" } } } });
    }
    if (url.startsWith("https://api.example.com/")) {
      return reply(200, { data: [{ id: "model-a" }] });
    }
    return reply(404, { error: "unexpected url in test: " + url });
  };
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  registerGitHubTools(tools);
  registerConnectorTools(tools, connectorFetch);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const connections = new Connections(join(root, "connections.db"));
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
    connections,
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

  const signUp = async (email: string): Promise<{ token: string; id: string }> => {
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
    const body = (await verify.json()) as { token: string; account: { id: string } };
    return { token: body.token, id: body.account.id };
  };
  return {
    base,
    root,
    connections,
    calls,
    signUp,
    setNotionValid(valid: boolean) {
      notionValid = valid;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function signUp(h: Harness, email: string): Promise<{ token: string; id: string }> {
  return h.signUp(email);
}

const auth = (token: string) => ({
  authorization: "Bearer " + token,
  "content-type": "application/json"
});

interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  icon: string;
  auth: string;
  status: string;
  setupSteps: string[];
  accountLabel?: string;
  accessLevel?: string;
  accessWarning?: string;
  tools: string[];
  legacy: boolean;
  connectMethod: string;
  oauth: {
    ready: boolean;
    deviceFlow?: boolean;
    appUrl: string;
    redirectPath: string;
    env: string[];
  } | null;
  stale: boolean;
  needsReconnect: boolean;
}

async function catalog(h: Harness, token: string): Promise<CatalogEntry[]> {
  const response = await fetch(h.base + "/v1/connectors", { headers: auth(token) });
  assert.equal(response.status, 200);
  return ((await response.json()) as { connectors: CatalogEntry[] }).connectors;
}

test("connectors catalog: OAuth-only hiding, configured offers, auth required", async () => {
  const h = await harness();
  try {
    const anon = await fetch(h.base + "/v1/connectors");
    assert.equal(anon.status, 401);

    // No operator OAuth env, nothing connected: the catalog is
    // empty. Unconfigured OAuth and legacyOnly platforms are hidden
    // entirely — no needs_setup entries, no paste forms.
    const account = await signUp(h, "a@example.com");
    assert.deepEqual(await catalog(h, account.token), []);
  } finally {
    await h.close();
  }

  const configured = await harness({
    env: {
      GITHUB_CLIENT_ID: "gh-cid",
      NOTION_OAUTH_CLIENT_ID: "cid",
      NOTION_OAUTH_CLIENT_SECRET: "csecret",
      SPOTIFY_OAUTH_CLIENT_ID: "cid",
      SPOTIFY_OAUTH_CLIENT_SECRET: "csecret"
    }
  });
  try {
    const account = await signUp(configured, "a@example.com");
    const entries = await catalog(configured, account.token);
    // Exactly the configured OAuth connectors; GitHub is ready with
    // the client id alone (device sign-in needs no secret).
    assert.deepEqual(
      entries.map((entry) => entry.id),
      ["github", "notion", "spotify"]
    );
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const entry of entries) {
      assert.ok(entry.name && entry.description && entry.icon, entry.id);
      assert.equal(entry.auth, "oauth", entry.id);
      assert.equal(entry.status, "available", entry.id);
      assert.equal(entry.connectMethod, "oauth", entry.id);
      assert.equal(entry.legacy, false, entry.id);
      assert.equal(entry.oauth?.ready, true, entry.id);
      assert.ok(entry.setupSteps.length >= 1, entry.id);
      assert.match(entry.setupSteps.join(" "), /sign-in/i, entry.id);
      assert.ok(entry.tools.length >= 1, entry.id);
      assert.equal(entry.accountLabel, undefined, entry.id + " not connected, no label");
      assert.equal(entry.stale, false);
      assert.equal("tokenPaste" in entry, false, entry.id + " no paste field");
      assert.equal("credentialFields" in entry, false, entry.id + " no paste form");
    }
    assert.equal(byId.get("github")?.oauth?.deviceFlow, true);
    assert.deepEqual(byId.get("notion")?.tools, ["notion_search", "notion_get_page", "notion_create_page", "notion_append_blocks", "notion_query_database", "notion_create_comment", "notion_list_comments"]);
  } finally {
    await configured.close();
  }
});

test("wired notion: paste refused, stored credential visible/testable, isolation, disconnect", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    // Paste connect is refused (410 oauth_only) and stores nothing,
    // whatever token is supplied.
    for (const token of ["ntn_bad", "ntn_good"]) {
      const rejected = await fetch(h.base + "/v1/connectors/notion/connect", {
        method: "POST",
        headers: auth(a.token),
        body: JSON.stringify({ token })
      });
      assert.equal(rejected.status, 410, token);
      const rejectedBody = (await rejected.json()) as Record<string, unknown>;
      assert.equal(rejectedBody.code, "oauth_only");
      assert.equal(rejectedBody.retryable, false);
      assert.match(String(rejectedBody.message), /OAuth sign-in only/);
      assert.doesNotMatch(JSON.stringify(rejectedBody), new RegExp(token));
      assert.equal(h.connections.get(a.id, "notion"), undefined);
    }

    // An already-stored credential (wired before OAuth-only) stays
    // in the catalog even with no operator env configured.
    h.connections.set(a.id, "notion", "ntn_good", "Blud integration", []);
    const aEntry = (await catalog(h, a.token)).find((entry) => entry.id === "notion");
    assert.equal(aEntry?.status, "connected");
    assert.equal(aEntry?.accountLabel, "Blud integration");
    assert.equal(aEntry?.oauth?.ready, false);
    assert.doesNotMatch(JSON.stringify(aEntry), /ntn_good/);

    // Encrypted at rest: ciphertext in the row, no plaintext in the file.
    const db = new DatabaseSync(join(h.root, "connections.db"), { readOnly: true });
    const row = db
      .prepare("SELECT token FROM connections WHERE account_id = ? AND provider = 'notion'")
      .get(a.id) as { token: string };
    db.close();
    assert.ok(row.token.startsWith("enc:v1:"));
    assert.ok(!(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("ntn_good")));

    // Isolation: B's catalog hides notion, B cannot test A's
    // connection, and B's disconnect does not touch A's row.
    const bEntries = await catalog(h, b.token);
    assert.equal(bEntries.find((entry) => entry.id === "notion"), undefined);
    const bTest = await fetch(h.base + "/v1/connectors/notion/test", {
      method: "POST",
      headers: auth(b.token),
      body: "{}"
    });
    assert.equal(bTest.status, 409);
    const bDisconnect = await fetch(h.base + "/v1/connectors/notion", {
      method: "DELETE",
      headers: auth(b.token)
    });
    const bDisconnectBody = (await bDisconnect.json()) as {
      removed: boolean;
      connector: CatalogEntry;
    };
    assert.equal(bDisconnectBody.removed, false);
    assert.equal(bDisconnectBody.connector.status, "needs_setup", "direct entry stays truthful");
    assert.ok(h.connections.get(a.id, "notion"));

    // Test endpoint: live ok, then provider rejection marks stale.
    const okTest = await fetch(h.base + "/v1/connectors/notion/test", {
      method: "POST",
      headers: auth(a.token),
      body: "{}"
    });
    assert.equal(okTest.status, 200);
    assert.equal(((await okTest.json()) as { ok: boolean }).ok, true);

    h.setNotionValid(false);
    const staleTest = await fetch(h.base + "/v1/connectors/notion/test", {
      method: "POST",
      headers: auth(a.token),
      body: "{}"
    });
    const staleBody = (await staleTest.json()) as Record<string, unknown>;
    assert.equal(staleBody.ok, false);
    assert.equal(staleBody.stale, true);
    assert.equal(staleBody.code, "notion_reconnect");
    assert.equal(staleBody.action, "reconnect_notion");
    const staleEntry = (await catalog(h, a.token)).find((entry) => entry.id === "notion");
    assert.equal(staleEntry?.status, "connected");
    assert.equal(staleEntry?.stale, true);
    assert.equal(staleEntry?.needsReconnect, true);

    // Disconnect deletes the credential; the connector leaves the
    // catalog (no operator env to offer it again).
    const removed = await fetch(h.base + "/v1/connectors/notion", {
      method: "DELETE",
      headers: auth(a.token)
    });
    const removedBody = (await removed.json()) as { removed: boolean; connector: CatalogEntry };
    assert.equal(removedBody.removed, true);
    assert.equal(removedBody.connector.status, "needs_setup");
    assert.equal(h.connections.token(a.id, "notion"), undefined);
    assert.equal(h.connections.get(a.id, "notion"), undefined);
    assert.equal(
      (await catalog(h, a.token)).find((entry) => entry.id === "notion"),
      undefined
    );
  } finally {
    await h.close();
  }
});

test("github/gmail wired stay visible; token paste routes refuse with 410", async () => {
  const h = await harness();
  try {
    const account = await signUp(h, "a@example.com");

    const paste = await fetch(h.base + "/v1/connectors/github/connect", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ token: "ghp_good" })
    });
    assert.equal(paste.status, 410);
    assert.equal(((await paste.json()) as Record<string, unknown>).code, "oauth_only");
    assert.equal(h.connections.get(account.id, "github"), undefined);

    // The legacy GitHub token route refuses the same way (device
    // sign-in stays); anonymous still gets 401 first.
    const anonToken = await fetch(h.base + "/v1/connections/github/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "ghp_good" })
    });
    assert.equal(anonToken.status, 401);
    const tokenRoute = await fetch(h.base + "/v1/connections/github/token", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ token: "ghp_good" })
    });
    assert.equal(tokenRoute.status, 410);
    const tokenBody = (await tokenRoute.json()) as Record<string, unknown>;
    assert.equal(tokenBody.code, "oauth_only");
    assert.equal(tokenBody.action, "connect_github");
    assert.doesNotMatch(JSON.stringify(tokenBody), /ghp_good/);
    assert.equal(h.connections.get(account.id, "github"), undefined);

    // Already-wired GitHub + Gmail credentials stay in the catalog
    // and keep verifying, with no operator env at all.
    h.connections.set(account.id, "github", "ghp_good", "octo", ["repo"]);
    h.connections.set(account.id, "google_gmail", "ya29.pasted", "a@example.com", []);
    assert.deepEqual(
      [...h.connections.connectedProviderIds(account.id)].sort(),
      ["github", "google_gmail"]
    );
    assert.deepEqual(h.connections.connectedProviderIds("no-such-account"), []);
    const entries = await catalog(h, account.token);
    const githubEntry = entries.find((entry) => entry.id === "github");
    assert.equal(githubEntry?.status, "connected");
    assert.equal(githubEntry?.accountLabel, "octo");
    assert.ok(githubEntry?.tools.includes("github_whoami"));
    const gmailEntry = entries.find((entry) => entry.id === "google_gmail");
    assert.equal(gmailEntry?.status, "connected");
    assert.equal(gmailEntry?.accountLabel, "a@example.com");

    // Legacy connections status still reports github (existing clients).
    const legacy = await fetch(h.base + "/v1/connections", { headers: auth(account.token) });
    const providers = ((await legacy.json()) as { providers: { provider: string; connected: boolean }[] })
      .providers;
    assert.equal(providers.length, 1);
    assert.equal(providers[0]?.provider, "github");
    assert.equal(typeof (providers[0] as { lastVerifiedAt?: unknown }).lastVerifiedAt, "string");
    const { lastVerifiedAt: _verifiedAt, ...providerRest } = providers[0] as Record<string, unknown>;
    assert.deepEqual(providerRest, {
      provider: "github",
      connected: true,
      login: "octo",
      stale: false,
      needsReconnect: false
    });

    const gmailTest = await fetch(h.base + "/v1/connectors/google_gmail/test", {
      method: "POST",
      headers: auth(account.token),
      body: "{}"
    });
    assert.equal(((await gmailTest.json()) as { ok: boolean }).ok, true);
  } finally {
    await h.close();
  }
});

test("legacy openai-compatible: paste refused, wired endpoint stays and verifies", async () => {
  const h = await harness();
  try {
    const account = await signUp(h, "a@example.com");
    // No new connections at all — SSRF-shaped or public alike.
    for (const baseUrl of [
      "https://127.0.0.1/v1",
      "https://169.254.169.254/latest",
      "http://api.example.com/v1",
      "https://api.example.com/v1"
    ]) {
      const response = await fetch(h.base + "/v1/connectors/openai_compatible/connect", {
        method: "POST",
        headers: auth(account.token),
        body: JSON.stringify({ baseUrl, apiKey: "sk-test" })
      });
      assert.equal(response.status, 410, baseUrl);
      assert.equal(((await response.json()) as Record<string, unknown>).code, "oauth_only");
      assert.equal(h.connections.get(account.id, "openai_compatible"), undefined);
    }
    assert.equal(
      h.calls.filter((call) => call.url.includes("127.0.0.1")).length,
      0,
      "no fetch to a blocked endpoint"
    );

    // The already-wired endpoint stays visible as legacy, verifies
    // live through test, and its key stays inside the encrypted blob.
    h.connections.set(
      account.id,
      "openai_compatible",
      JSON.stringify({ v: 1, baseUrl: "https://api.example.com/v1", apiKey: "sk-test" }),
      "api.example.com (1 models)",
      []
    );
    const entry = (await catalog(h, account.token)).find(
      (item) => item.id === "openai_compatible"
    );
    assert.equal(entry?.status, "connected");
    assert.equal(entry?.legacy, true);
    assert.equal(entry?.connectMethod, "legacy");
    assert.equal(entry?.oauth, null);
    assert.equal(entry?.accountLabel, "api.example.com (1 models)");
    assert.doesNotMatch(JSON.stringify(entry), /sk-test/);
    assert.ok(
      !(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("sk-test"))
    );
    const tested = await fetch(h.base + "/v1/connectors/openai_compatible/test", {
      method: "POST",
      headers: auth(account.token),
      body: "{}"
    });
    assert.equal(((await tested.json()) as { ok: boolean }).ok, true);

    const unknown = await fetch(h.base + "/v1/connectors/nope/connect", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ token: "x" })
    });
    assert.equal(unknown.status, 404);
  } finally {
    await h.close();
  }
});

test("reality surfaces: /v1/tools and /v1/channels claim only what exists", async () => {
  const h = await harness();
  try {
    const account = await signUp(h, "a@example.com");

    // No connections: no connector tools in the capability list.
    const toolsBefore = await fetch(h.base + "/v1/tools", { headers: auth(account.token) });
    const namesBefore = ((await toolsBefore.json()) as { tools: { name: string }[] }).tools.map(
      (tool) => tool.name
    );
    assert.ok(!namesBefore.includes("notion_search"));
    assert.ok(!namesBefore.includes("github_whoami"));

    h.connections.set(account.id, "notion", "ntn_good", "Blud integration", []);
    const toolsAfter = await fetch(h.base + "/v1/tools", { headers: auth(account.token) });
    const namesAfter = ((await toolsAfter.json()) as { tools: { name: string }[] }).tools.map(
      (tool) => tool.name
    );
    assert.ok(namesAfter.includes("notion_search"), "connected connector tool listed");
    assert.ok(!namesAfter.includes("slack_list_channels"), "unconnected stays unlisted");

    // Channels: no adapters configured in this harness, so external
    // channels are configured:false, enabled:false, no capabilities.
    const channelsResponse = await fetch(h.base + "/v1/channels", {
      headers: auth(account.token)
    });
    const channels = (
      (await channelsResponse.json()) as {
        channels: {
          id: string;
          configured: boolean;
          enabled: boolean;
          capabilities: string[];
        }[];
      }
    ).channels;
    const slack = channels.find((channel) => channel.id === "slack");
    assert.equal(slack?.configured, false);
    assert.equal(slack?.enabled, false);
    assert.deepEqual(slack?.capabilities, []);
    const webChat = channels.find((channel) => channel.id === "web-chat");
    assert.equal(webChat?.configured, true);
    assert.equal(webChat?.enabled, true);
  } finally {
    await h.close();
  }
});

test("connector errors: paste refused, unknown id classified", async () => {
  const h = await harness();
  try {
    const account = await signUp(h, "a@example.com");
    const missing = await fetch(h.base + "/v1/connectors/slack/connect", {
      method: "POST",
      headers: auth(account.token),
      body: "{}"
    });
    assert.equal(missing.status, 410);
    assert.equal(((await missing.json()) as Record<string, unknown>).code, "oauth_only");

    const unknownTest = await fetch(h.base + "/v1/connectors/nope/test", {
      method: "POST",
      headers: auth(account.token),
      body: "{}"
    });
    assert.equal(unknownTest.status, 404);

    const badGithub = await fetch(h.base + "/v1/connectors/github/connect", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ token: "ghp_bad" })
    });
    assert.equal(badGithub.status, 410);
    const badBody = (await badGithub.json()) as Record<string, unknown>;
    assert.equal(badBody.code, "oauth_only");
    assert.doesNotMatch(JSON.stringify(badBody), /ghp_bad/);
    assert.equal(h.connections.get(account.id, "github"), undefined);
  } finally {
    await h.close();
  }
});

test("huggingface: OAuth-only, wired access levels, isolation, test/disconnect", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    // Unconfigured and unconnected: hidden from the catalog.
    assert.equal(
      (await catalog(h, a.token)).find((item) => item.id === "huggingface"),
      undefined
    );

    // Paste is refused and stores nothing, shaped or not.
    for (const token of ["not-a-token", "hf_bad", "hf_good"]) {
      const rejected = await fetch(h.base + "/v1/connectors/huggingface/connect", {
        method: "POST",
        headers: auth(a.token),
        body: JSON.stringify({ token })
      });
      assert.equal(rejected.status, 410, token);
      assert.doesNotMatch(JSON.stringify(await rejected.json()), new RegExp(token));
      assert.equal(h.connections.get(a.id, "huggingface"), undefined);
    }

    // Already-wired write access stays visible with its real level.
    h.connections.set(a.id, "huggingface", "hf_good", "vectolith (user) · write access", [
      "access:write"
    ]);
    const entry = (await catalog(h, a.token)).find((item) => item.id === "huggingface");
    assert.equal(entry?.status, "connected");
    assert.equal(entry?.auth, "oauth");
    assert.equal(entry?.accountLabel, "vectolith (user) · write access");
    assert.equal(entry?.accessLevel, "write");
    assert.equal(entry?.accessWarning, undefined);
    assert.doesNotMatch(JSON.stringify(entry), /hf_good/);
    assert.deepEqual(entry?.tools, [
      "hf_search_models",
      "hf_model_info",
      "hf_search_datasets",
      "hf_dataset_info",
      "hf_search_spaces",
      "hf_create_repo",
      "hf_upload_file",
      "hf_update_repo_settings",
      "hf_delete_file",
      "hf_delete_repo",
      "hf_search_papers",
      "hf_paper_info",
      "hf_search_collections",
      "hf_collection_info",
      "hf_create_collection",
      "hf_add_collection_item",
      "hf_remove_collection_item",
      "hf_delete_collection",
      "hf_move_repo",
      "hf_duplicate_repo",
      "hf_list_files",
      "hf_read_file",
      "hf_list_refs",
      "hf_create_branch",
      "hf_delete_branch",
      "hf_create_tag",
      "hf_delete_tag",
      "hf_list_discussions",
      "hf_create_discussion",
      "hf_comment_discussion",
      "hf_close_discussion",
      "hf_merge_discussion",
      "hf_list_access_requests",
      "hf_handle_access_request",
      "hf_like_repo",
      "hf_follow",
      "hf_space_runtime",
      "hf_restart_space",
      "hf_pause_space",
      "hf_space_variables",
      "hf_space_secrets",
      "hf_org_members",
      "hf_org_member_role"
    ]);
    // Write/admin guidance, no inference/credits/PRO claims.
    assert.match(entry?.setupSteps.join(" ") ?? "", /write \(or admin\)/);
    assert.doesNotMatch(
      (entry?.description ?? "") + " " + (entry?.setupSteps.join(" ") ?? ""),
      new RegExp(["infer" + "ence", "credit", "\\bPRO\\b"].join("|"), "i")
    );

    // Encrypted at rest; plaintext absent from the database file.
    const db = new DatabaseSync(join(h.root, "connections.db"), { readOnly: true });
    const row = db
      .prepare("SELECT token FROM connections WHERE account_id = ? AND provider = 'huggingface'")
      .get(a.id) as { token: string };
    db.close();
    assert.ok(row.token.startsWith("enc:v1:"));
    assert.ok(!(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("hf_good")));

    // Isolation + tool listing follow the connection, per account.
    assert.equal(
      (await catalog(h, b.token)).find((item) => item.id === "huggingface"),
      undefined
    );
    const toolsA = ((await (await fetch(h.base + "/v1/tools", { headers: auth(a.token) })).json()) as {
      tools: { name: string }[];
    }).tools.map((tool) => tool.name);
    assert.ok(toolsA.includes("hf_search_models") && !toolsA.includes("hf_" + "chat"));
    const toolsB = ((await (await fetch(h.base + "/v1/tools", { headers: auth(b.token) })).json()) as {
      tools: { name: string }[];
    }).tools.map((tool) => tool.name);
    assert.ok(!toolsB.includes("hf_search_models"));

    // A wired read-only connection is plainly warned, with OAuth
    // reconnect copy (never "reconnect with a write token").
    h.connections.set(b.id, "huggingface", "hf_read", "vectolith (user) · read access", [
      "access:read"
    ]);
    const readEntry = (await catalog(h, b.token)).find((item) => item.id === "huggingface");
    assert.equal(readEntry?.accessLevel, "read");
    assert.match(readEntry?.accessWarning ?? "", /read-only/);
    assert.match(readEntry?.accessWarning ?? "", /Reconnect via OAuth granting write\/admin/);
    assert.match(readEntry?.accountLabel ?? "", /read access/);
    await fetch(h.base + "/v1/connectors/huggingface", {
      method: "DELETE",
      headers: auth(b.token)
    });

    // Test re-verifies live; disconnect deletes the credential and
    // the connector leaves the catalog.
    const okTest = await fetch(h.base + "/v1/connectors/huggingface/test", {
      method: "POST",
      headers: auth(a.token),
      body: "{}"
    });
    assert.equal(((await okTest.json()) as { ok: boolean }).ok, true);
    const removed = await fetch(h.base + "/v1/connectors/huggingface", {
      method: "DELETE",
      headers: auth(a.token)
    });
    assert.equal(((await removed.json()) as { removed: boolean }).removed, true);
    assert.equal(h.connections.token(a.id, "huggingface"), undefined);
    assert.equal(
      (await catalog(h, a.token)).find((item) => item.id === "huggingface"),
      undefined
    );
  } finally {
    await h.close();
  }
});

test("wired multi-field shopify: paste refused, stored fields verify, isolated", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");
    // Hidden while unconfigured and unconnected; no form fields exposed.
    assert.equal(
      (await catalog(h, a.token)).find((entry) => entry.id === "shopify"),
      undefined
    );
    for (const fields of [
      { shop: "demo.myshopify.com" },
      { shop: "demo.myshopify.com", token: "shpat_bad" },
      { shop: "demo.myshopify.com", token: "shpat_good" }
    ]) {
      const rejected = await fetch(h.base + "/v1/connectors/shopify/connect", {
        method: "POST",
        headers: auth(a.token),
        body: JSON.stringify({ fields })
      });
      assert.equal(rejected.status, 410);
      assert.equal(h.connections.get(a.id, "shopify"), undefined);
    }
    // Already-stored multi-field credential stays visible and
    // verifies; secrets never echoed or plaintext.
    h.connections.set(
      a.id,
      "shopify",
      JSON.stringify({ v: 2, fields: { shop: "demo.myshopify.com", token: "shpat_good" } }),
      "Demo (demo.myshopify.com)",
      []
    );
    const entry = (await catalog(h, a.token)).find((item) => item.id === "shopify");
    assert.equal(entry?.status, "connected");
    assert.match(entry?.accountLabel ?? "", /Demo/);
    assert.equal("credentialFields" in (entry ?? {}), false);
    assert.doesNotMatch(JSON.stringify(entry), /shpat_good/);
    assert.ok(
      !(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("shpat_good")),
      "multi-field secret encrypted at rest"
    );
    // Per-account isolation: B's catalog hides shopify.
    assert.equal(
      (await catalog(h, b.token)).find((item) => item.id === "shopify"),
      undefined
    );
    // Test + disconnect lifecycle.
    const tested = await fetch(h.base + "/v1/connectors/shopify/test", {
      method: "POST",
      headers: auth(a.token),
      body: "{}"
    });
    assert.equal(tested.status, 200);
    assert.equal(((await tested.json()) as { ok: boolean }).ok, true);
    const removed = await fetch(h.base + "/v1/connectors/shopify", {
      method: "DELETE",
      headers: auth(a.token)
    });
    assert.equal(removed.status, 200);
    assert.equal(h.connections.get(a.id, "shopify"), undefined);
  } finally {
    await h.close();
  }
});
