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
  credentialFields?: { key: string; label: string; secret?: boolean; optional?: boolean }[];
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
  tokenPaste: boolean;
  connectMethod: string;
  oauth: { ready: boolean; appUrl: string; redirectPath: string; env: string[] } | null;
  stale: boolean;
  needsReconnect: boolean;
}

async function catalog(h: Harness, token: string): Promise<CatalogEntry[]> {
  const response = await fetch(h.base + "/v1/connectors", { headers: auth(token) });
  assert.equal(response.status, 200);
  return ((await response.json()) as { connectors: CatalogEntry[] }).connectors;
}

test("connectors catalog: shape, needs_setup honesty, auth required", async () => {
  const h = await harness();
  try {
    const anon = await fetch(h.base + "/v1/connectors");
    assert.equal(anon.status, 401);

    const account = await signUp(h, "a@example.com");
    const entries = await catalog(h, account.token);
    assert.equal(entries.length, 39);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const entry of entries) {
      assert.ok(entry.name && entry.description && entry.icon, entry.id);
      assert.ok(["oauth", "api_key", "token", "bot_token"].includes(entry.auth), entry.id);
      assert.ok(entry.setupSteps.length >= 1, entry.id);
      assert.ok(entry.tools.length >= 1, entry.id);
      assert.equal(entry.accountLabel, undefined, entry.id + " not connected, no label");
      assert.equal(entry.stale, false);
    }
    // Key/bot-only platforms are connectable today; OAuth platforms
    // without operator app env are needs_setup (token fallback stays).
    for (const id of ["telegram", "openai_compatible"]) {
      assert.equal(byId.get(id)?.status, "available", id);
    }
    for (const id of ["github", "notion", "slack", "discord", "huggingface"]) {
      assert.equal(byId.get(id)?.status, "needs_setup", id);
      assert.equal(byId.get(id)?.connectMethod, "oauth", id);
      assert.equal(byId.get(id)?.oauth?.ready, false, id);
      assert.equal(byId.get(id)?.tokenPaste, true, id);
    }
    // Operator OAuth app not configured: needs_setup, never available/connected.
    for (const id of ["spotify", "google_gmail", "google_calendar", "google_drive"]) {
      assert.equal(byId.get(id)?.status, "needs_setup", id);
      assert.match(byId.get(id)?.setupSteps.join(" ") ?? "", /operator/i, id);
    }
    assert.equal(byId.get("notion")?.auth, "token");
    assert.equal(byId.get("slack")?.auth, "bot_token");
    assert.deepEqual(byId.get("notion")?.tools, ["notion_search", "notion_get_page"]);
  } finally {
    await h.close();
  }
});

test("connect/test/disconnect: verified live, encrypted at rest, per-account isolation", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    // A rejected token stores nothing and never shows connected.
    const rejected = await fetch(h.base + "/v1/connectors/notion/connect", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ token: "ntn_bad" })
    });
    assert.equal(rejected.status, 400);
    const rejectedBody = (await rejected.json()) as Record<string, unknown>;
    assert.equal(rejectedBody.code, "notion_reconnect");
    assert.equal(rejectedBody.retryable, false);
    assert.doesNotMatch(JSON.stringify(rejectedBody), /ntn_bad|401/);
    assert.equal(h.connections.get(a.id, "notion"), undefined);

    // Good token: verified, connected, label from the provider.
    const connected = await fetch(h.base + "/v1/connectors/notion/connect", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ token: "ntn_good" })
    });
    assert.equal(connected.status, 200);
    const connectedBody = (await connected.json()) as { connector: CatalogEntry };
    assert.equal(connectedBody.connector.status, "connected");
    assert.equal(connectedBody.connector.accountLabel, "Blud integration");
    assert.doesNotMatch(JSON.stringify(connectedBody), /ntn_good/);

    // Encrypted at rest: ciphertext in the row, no plaintext in the file.
    const db = new DatabaseSync(join(h.root, "connections.db"), { readOnly: true });
    const row = db
      .prepare("SELECT token FROM connections WHERE account_id = ? AND provider = 'notion'")
      .get(a.id) as { token: string };
    db.close();
    assert.ok(row.token.startsWith("enc:v1:"));
    assert.ok(!(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("ntn_good")));

    // Isolation: B sees notion available, cannot test A's connection,
    // and B's disconnect does not touch A's row.
    const bEntries = await catalog(h, b.token);
    assert.equal(bEntries.find((entry) => entry.id === "notion")?.status, "needs_setup");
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
    assert.equal(((await bDisconnect.json()) as { removed: boolean }).removed, false);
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

    // Disconnect deletes the credential; catalog returns to available.
    const removed = await fetch(h.base + "/v1/connectors/notion", {
      method: "DELETE",
      headers: auth(a.token)
    });
    const removedBody = (await removed.json()) as { removed: boolean; connector: CatalogEntry };
    assert.equal(removedBody.removed, true);
    assert.equal(removedBody.connector.status, "needs_setup");
    assert.equal(h.connections.token(a.id, "notion"), undefined);
    assert.equal(h.connections.get(a.id, "notion"), undefined);
  } finally {
    await h.close();
  }
});

test("github surfaces in the catalog; google token paste connects despite needs_setup", async () => {
  const h = await harness();
  try {
    const account = await signUp(h, "a@example.com");
    const github = await fetch(h.base + "/v1/connectors/github/connect", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ token: "ghp_good" })
    });
    assert.equal(github.status, 200);
    const githubEntry = ((await github.json()) as { connector: CatalogEntry }).connector;
    assert.equal(githubEntry.status, "connected");
    assert.equal(githubEntry.accountLabel, "octo");
    assert.ok(githubEntry.tools.includes("github_whoami"));

    // Legacy connections status still reports github (existing clients).
    const legacy = await fetch(h.base + "/v1/connections", { headers: auth(account.token) });
    const providers = ((await legacy.json()) as { providers: { provider: string; connected: boolean }[] })
      .providers;
    assert.deepEqual(providers, [
      { provider: "github", connected: true, login: "octo", stale: false, needsReconnect: false }
    ]);

    // Gmail is needs_setup for durable OAuth, but a pasted access
    // token verified live connects (and says so honestly).
    const gmail = await fetch(h.base + "/v1/connectors/google_gmail/connect", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ token: "ya29.pasted" })
    });
    assert.equal(gmail.status, 200);
    const gmailEntry = ((await gmail.json()) as { connector: CatalogEntry }).connector;
    assert.equal(gmailEntry.status, "connected");
    assert.equal(gmailEntry.accountLabel, "a@example.com");
  } finally {
    await h.close();
  }
});

test("openai-compatible connect: SSRF endpoints rejected, public endpoint connects", async () => {
  const h = await harness();
  try {
    const account = await signUp(h, "a@example.com");
    for (const baseUrl of [
      "https://127.0.0.1/v1",
      "https://169.254.169.254/latest",
      "http://api.example.com/v1",
      "https://localhost/v1"
    ]) {
      const response = await fetch(h.base + "/v1/connectors/openai_compatible/connect", {
        method: "POST",
        headers: auth(account.token),
        body: JSON.stringify({ baseUrl, apiKey: "sk-test" })
      });
      assert.equal(response.status, 400, baseUrl);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.code, "connector_endpoint_blocked", baseUrl);
      assert.equal(h.connections.get(account.id, "openai_compatible"), undefined);
    }
    assert.equal(
      h.calls.filter((call) => call.url.includes("127.0.0.1")).length,
      0,
      "no fetch to a blocked endpoint"
    );

    const ok = await fetch(h.base + "/v1/connectors/openai_compatible/connect", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ baseUrl: "https://api.example.com/v1", apiKey: "sk-test" })
    });
    assert.equal(ok.status, 200);
    const entry = ((await ok.json()) as { connector: CatalogEntry }).connector;
    assert.equal(entry.status, "connected");
    assert.equal(entry.accountLabel, "api.example.com (1 models)");
    assert.doesNotMatch(JSON.stringify(entry), /sk-test/);
    // Key + base URL are inside the encrypted blob, not plaintext.
    assert.ok(
      !(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("sk-test"))
    );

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

    await fetch(h.base + "/v1/connectors/notion/connect", {
      method: "POST",
      headers: auth(account.token),
      body: JSON.stringify({ token: "ntn_good" })
    });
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

test("connector errors: missing credential, unknown id, bad github token", async () => {
  const h = await harness();
  try {
    const account = await signUp(h, "a@example.com");
    const missing = await fetch(h.base + "/v1/connectors/slack/connect", {
      method: "POST",
      headers: auth(account.token),
      body: "{}"
    });
    assert.equal(missing.status, 400);
    assert.equal(
      ((await missing.json()) as Record<string, unknown>).code,
      "connector_credential_required"
    );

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
    assert.equal(badGithub.status, 400);
    const badBody = (await badGithub.json()) as Record<string, unknown>;
    assert.equal(badBody.code, "github_reconnect");
    assert.doesNotMatch(JSON.stringify(badBody), /ghp_bad/);
    assert.equal(h.connections.get(account.id, "github"), undefined);
  } finally {
    await h.close();
  }
});

test("huggingface: whoami-verified connect, encrypted at rest, isolation, test/disconnect", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    const entry = (await catalog(h, a.token)).find((item) => item.id === "huggingface");
    assert.equal(entry?.status, "needs_setup");
    assert.equal(entry?.auth, "token");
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

    // Wrong-shaped and rejected tokens store nothing, leak nothing.
    for (const token of ["not-a-token", "hf_bad"]) {
      const rejected = await fetch(h.base + "/v1/connectors/huggingface/connect", {
        method: "POST",
        headers: auth(a.token),
        body: JSON.stringify({ token })
      });
      assert.equal(rejected.status, 400, token);
      assert.doesNotMatch(JSON.stringify(await rejected.json()), new RegExp(token));
      assert.equal(h.connections.get(a.id, "huggingface"), undefined);
    }

    const connected = await fetch(h.base + "/v1/connectors/huggingface/connect", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ token: "hf_good" })
    });
    assert.equal(connected.status, 200);
    const connectedEntry = ((await connected.json()) as { connector: CatalogEntry }).connector;
    assert.equal(connectedEntry.status, "connected");
    assert.equal(connectedEntry.accountLabel, "vectolith (user) · write access");
    assert.equal(connectedEntry.accessLevel, "write");
    assert.equal(connectedEntry.accessWarning, undefined);
    assert.doesNotMatch(JSON.stringify(connectedEntry), /hf_good/);

    // Encrypted at rest; plaintext absent from the database file.
    const db = new DatabaseSync(join(h.root, "connections.db"), { readOnly: true });
    const row = db
      .prepare("SELECT token FROM connections WHERE account_id = ? AND provider = 'huggingface'")
      .get(a.id) as { token: string };
    db.close();
    assert.ok(row.token.startsWith("enc:v1:"));
    assert.ok(!(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("hf_good")));

    // Isolation + tool listing follow the connection, per account.
    const bEntry = (await catalog(h, b.token)).find((item) => item.id === "huggingface");
    assert.equal(bEntry?.status, "needs_setup");
    assert.equal(bEntry?.accountLabel, undefined);
    const toolsA = ((await (await fetch(h.base + "/v1/tools", { headers: auth(a.token) })).json()) as {
      tools: { name: string }[];
    }).tools.map((tool) => tool.name);
    assert.ok(toolsA.includes("hf_search_models") && !toolsA.includes("hf_" + "chat"));
    const toolsB = ((await (await fetch(h.base + "/v1/tools", { headers: auth(b.token) })).json()) as {
      tools: { name: string }[];
    }).tools.map((tool) => tool.name);
    assert.ok(!toolsB.includes("hf_search_models"));

    // Read-only token connects but is plainly warned.
    const readConnected = await fetch(h.base + "/v1/connectors/huggingface/connect", {
      method: "POST",
      headers: auth(b.token),
      body: JSON.stringify({ token: "hf_" + "read" })
    });
    assert.equal(readConnected.status, 200);
    const readEntry = ((await readConnected.json()) as { connector: CatalogEntry }).connector;
    assert.equal(readEntry.accessLevel, "read");
    assert.match(readEntry.accessWarning ?? "", /read-only/);
    assert.match(readEntry.accountLabel ?? "", /read access/);
    await fetch(h.base + "/v1/connectors/huggingface", {
      method: "DELETE",
      headers: auth(b.token)
    });

    // Test re-verifies live; disconnect deletes the credential.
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
      (await catalog(h, a.token)).find((item) => item.id === "huggingface")?.status,
      "needs_setup"
    );
  } finally {
    await h.close();
  }
});

test("multi-field connect: shopify fields verified, encrypted, isolated, catalog form exposed", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");
    const entries = await catalog(h, a.token);
    const shopify = entries.find((entry) => entry.id === "shopify");
    assert.ok(shopify, "shopify in catalog");
    assert.deepEqual(
      shopify.credentialFields?.map((field) => field.key),
      ["shop", "token"]
    );
    assert.equal(shopify.status, "needs_setup");
    // Missing a required field stores nothing.
    const missing = await fetch(h.base + "/v1/connectors/shopify/connect", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ fields: { shop: "demo.myshopify.com" } })
    });
    assert.equal(missing.status, 400);
    assert.equal(h.connections.get(a.id, "shopify"), undefined);
    // Bad token: verified live, rejected, nothing stored.
    const bad = await fetch(h.base + "/v1/connectors/shopify/connect", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ fields: { shop: "demo.myshopify.com", token: "shpat_bad" } })
    });
    assert.notEqual(bad.status, 200);
    assert.equal(h.connections.get(a.id, "shopify"), undefined);
    // Good fields connect; label is real; secrets never echoed or plaintext.
    const ok = await fetch(h.base + "/v1/connectors/shopify/connect", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ fields: { shop: "demo.myshopify.com", token: "shpat_good" } })
    });
    assert.equal(ok.status, 200);
    const entry = ((await ok.json()) as { connector: CatalogEntry }).connector;
    assert.equal(entry.status, "connected");
    assert.match(entry.accountLabel ?? "", /Demo/);
    assert.doesNotMatch(JSON.stringify(entry), /shpat_good/);
    assert.ok(
      !(await readFile(join(h.root, "connections.db"))).includes(Buffer.from("shpat_good")),
      "multi-field secret encrypted at rest"
    );
    // Per-account isolation: B still sees shopify as available.
    const bEntries = await catalog(h, b.token);
    assert.equal(bEntries.find((e) => e.id === "shopify")?.status, "needs_setup");
    // Test + disconnect lifecycle.
    const tested = await fetch(h.base + "/v1/connectors/shopify/test", {
      method: "POST",
      headers: auth(a.token),
      body: "{}"
    });
    assert.equal(tested.status, 200);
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
