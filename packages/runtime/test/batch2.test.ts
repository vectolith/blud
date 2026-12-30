import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
  registerMemoryTools,
  type ModelProvider
} from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import type { ChannelAdapter, InboundMessage } from "@blud/transport";
import { Accounts } from "@blud/runtime/accounts.js";
import {
  channelScopeId,
  parseChannelAllowlist,
  senderAllowed
} from "@blud/runtime/channel-trust.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { Connections, DeviceFlowStore } from "@blud/runtime/connections.js";
import { RateLimiter, TurnGate } from "@blud/runtime/rate-limit.js";
import { createRuntimeServer, type ServerDeps } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

/* ---------------------------------------------------------- rate limiter */

test("rate limiter: fixed window, retry-after, pruning, clear", () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(() => now);
  assert.equal(limiter.hit("a", 2, 60_000).allowed, true);
  assert.equal(limiter.hit("a", 2, 60_000).allowed, true);
  const blocked = limiter.hit("a", 2, 60_000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 60_000);
  now += 30_000;
  assert.equal(limiter.check("a", 2).retryAfterMs, 30_000);
  limiter.clear("a");
  assert.equal(limiter.hit("a", 2, 60_000).allowed, true);
  // Expired keys prune instead of accumulating forever.
  for (let i = 0; i < 50; i += 1) limiter.hit("k" + i, 5, 1000);
  now += 2000;
  assert.equal(limiter.prune(), 1); // only "a" (60s window) remains
});

test("turn gate: per-key and global caps, idempotent release", () => {
  const gate = new TurnGate(2, 1);
  const first = gate.acquire("a");
  assert.ok(first);
  assert.equal(gate.acquire("a"), null); // per-key cap
  const second = gate.acquire("b");
  assert.ok(second);
  assert.equal(gate.acquire("c"), null); // global cap
  first();
  first(); // idempotent
  assert.equal(gate.activeTurns, 1);
  assert.ok(gate.acquire("c"));
});

/* --------------------------------------------------------- channel trust */

test("allowlist parsing: groups, colon-bearing sender ids, slack owner fallback", () => {
  const allowlist = parseChannelAllowlist({
    BLUD_CHANNEL_ALLOWLIST: "slack:U1,U2; ms-teams:29:abc123;whatsapp:+15551234567;"
  });
  assert.deepEqual([...(allowlist.get("slack") ?? [])], ["U1", "U2"]);
  assert.deepEqual([...(allowlist.get("ms-teams") ?? [])], ["29:abc123"]);
  assert.equal(senderAllowed(allowlist, "slack", "U1"), true);
  assert.equal(senderAllowed(allowlist, "slack", "U9"), false);
  assert.equal(senderAllowed(allowlist, "slack", undefined), false);
  // No allowlist configured for a channel: current behavior preserved.
  assert.equal(senderAllowed(allowlist, "discord", "anyone"), true);
  assert.equal(channelScopeId("slack", "U1", "C1"), "channel:slack:U1");
  assert.equal(channelScopeId("linear", undefined, "linear:i1"), "channel:linear:thread:linear:i1");

  const legacy = parseChannelAllowlist({ SLACK_OWNER_USER_ID: "UOWNER" });
  assert.equal(senderAllowed(legacy, "slack", "UOWNER"), true);
  assert.equal(senderAllowed(legacy, "slack", "U1"), false);
  // Explicit config wins over the legacy owner id.
  const explicit = parseChannelAllowlist({
    BLUD_CHANNEL_ALLOWLIST: "slack:U1",
    SLACK_OWNER_USER_ID: "UOWNER"
  });
  assert.equal(senderAllowed(explicit, "slack", "UOWNER"), false);
});

/* --------------------------------------------------------------- accounts */

async function withAccounts(fn: (accounts: Accounts, path: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "blud-accounts-"));
  try {
    await fn(new Accounts(join(root, "accounts.db")), join(root, "accounts.db"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("google sign-in to an unverified account wipes the pre-registered password", async () => {
  await withAccounts(async (accounts) => {
    // Attacker pre-registers the victim's email with their own password.
    await accounts.register("victim@example.com", "attacker password");
    const session = accounts.signInWithGoogle("victim@example.com", "google-sub-1");
    assert.ok(session);
    // The attacker's password no longer works; the account is Google-only.
    assert.deepEqual(await accounts.login("victim@example.com", "attacker password"), {
      ok: false,
      reason: "invalid"
    });
    // Same Google identity signs in again; a different one is refused.
    assert.ok(accounts.signInWithGoogle("victim@example.com", "google-sub-1"));
    assert.equal(accounts.signInWithGoogle("victim@example.com", "google-sub-2"), null);
  });
});

test("google sign-in to a verified account keeps its password and binds sub", async () => {
  await withAccounts(async (accounts) => {
    await accounts.register("user@example.com", "correct horse battery");
    const started = accounts.startVerification("user@example.com");
    assert.ok(started.ok);
    assert.ok(accounts.verifyCode("user@example.com", started.code).ok);
    // Verification wiped the pre-verification password; the owner
    // sets a real one via reset, and Google sign-in then keeps it.
    const resetCode = accounts.startPasswordReset("user@example.com");
    assert.ok(resetCode);
    assert.equal(await accounts.resetPassword("user@example.com", resetCode, "correct horse battery"), true);
    assert.ok(accounts.signInWithGoogle("user@example.com", "sub-9"));
    assert.ok((await accounts.login("user@example.com", "correct horse battery")).ok);
    assert.equal(accounts.signInWithGoogle("user@example.com", "sub-other"), null);
    // Fresh Google account: created verified, no password login.
    assert.ok(accounts.signInWithGoogle("fresh@example.com", "sub-fresh"));
    assert.equal((await accounts.login("fresh@example.com", "whatever password")).ok, false);
    assert.equal((await accounts.login("nobody@example.com", "whatever password")).ok, false);
  });
});

test("verification codes are stored salted; legacy hashes still verify", async () => {
  await withAccounts(async (accounts, path) => {
    await accounts.register("code@example.com", "correct horse battery");
    const started = accounts.startVerification("code@example.com");
    assert.ok(started.ok);
    const db = new DatabaseSync(path);
    const row = db
      .prepare("SELECT verify_code_hash FROM accounts WHERE email = ?")
      .get("code@example.com") as unknown as { verify_code_hash: string };
    // Salted format, and not the old unsalted sha256(email:code).
    assert.match(row.verify_code_hash, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
    const legacy = createHash("sha256").update("code@example.com:" + started.code).digest("hex");
    assert.notEqual(row.verify_code_hash, legacy);
    assert.ok(accounts.verifyCode("code@example.com", started.code).ok);

    // A code issued before salting (legacy stored format) still verifies.
    await accounts.register("legacy@example.com", "correct horse battery");
    const legacyCode = "123456";
    db.prepare(
      "UPDATE accounts SET verify_code_hash = ?, verify_expires_at = ? WHERE email = ?"
    ).run(
      createHash("sha256").update("legacy@example.com:" + legacyCode).digest("hex"),
      new Date(Date.now() + 60_000).toISOString(),
      "legacy@example.com"
    );
    db.close();
    assert.ok(accounts.verifyCode("legacy@example.com", legacyCode).ok);
  });
});

/* ------------------------------------------------------------ device flow */

test("device flow store: bound to account, expires, consumed, pruned", () => {
  let now = 0;
  const store = new DeviceFlowStore(() => now);
  const flowId = store.create("account-a", "device-code", 900);
  assert.equal(store.lookup(flowId, "account-a"), "device-code");
  assert.equal(store.lookup(flowId, "account-b"), undefined);
  store.consume(flowId);
  assert.equal(store.lookup(flowId, "account-a"), undefined);
  const expiring = store.create("account-a", "code-2", 10);
  now += 11_000;
  assert.equal(store.lookup(expiring, "account-a"), undefined);
  assert.equal(store.size, 0);
});

/* ------------------------------------------------------- server harness */

interface Harness {
  base: string;
  root: string;
  store: FileStore;
  agent: Agent;
  sent: { email: string; code: string }[];
  logs: string[];
  drainWebhooks(): Promise<void>;
  close(): Promise<void>;
}

async function harness(options: {
  env?: Record<string, string>;
  provider?: ModelProvider;
  adapters?: Map<string, ChannelAdapter>;
  channelAllowlist?: ServerDeps["channelAllowlist"];
  github?: ServerDeps["github"];
  connections?: Connections;
}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-batch2-"));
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
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const skills = new SkillRegistry([]);
  const agent = new Agent({
    config,
    store,
    tools,
    provider: options.provider ?? new EchoModel(),
    skills
  });
  const sent: { email: string; code: string }[] = [];
  const logs: string[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: options.adapters ?? new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: (message) => logs.push(message),
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    },
    ...(options.channelAllowlist ? { channelAllowlist: options.channelAllowlist } : {}),
    ...(options.github ? { github: options.github } : {}),
    ...(options.connections ? { connections: options.connections } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    root,
    store,
    agent,
    sent,
    logs,
    drainWebhooks: () => server.drainWebhooks(),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function signUp(h: Harness, email: string): Promise<{ token: string; id: string }> {
  const register = await fetch(h.base + "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" })
  });
  assert.equal(register.status, 202);
  const verify = await fetch(h.base + "/v1/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code: h.sent.at(-1)?.code ?? "" })
  });
  assert.equal(verify.status, 200);
  const body = (await verify.json()) as { token: string; account: { id: string } };
  return { token: body.token, id: body.account.id };
}

const jsonHeaders = (token: string) => ({
  authorization: "Bearer " + token,
  "content-type": "application/json"
});

test("channel webhook: allowlist drops unlisted senders, scopes isolate listed ones", async () => {
  const replies: { replyTo: string; text: string }[] = [];
  const adapter: ChannelAdapter = {
    id: "slack",
    async verify() {},
    async parse(_headers, rawBody) {
      return JSON.parse(rawBody) as InboundMessage[];
    },
    async send(replyTo, text) {
      replies.push({ replyTo, text });
    }
  };
  const h = await harness({
    adapters: new Map([["slack", adapter]]),
    channelAllowlist: parseChannelAllowlist({ BLUD_CHANNEL_ALLOWLIST: "slack:U1,U2" })
  });
  try {
    const post = (messages: InboundMessage[]) =>
      fetch(h.base + "/v1/webhooks/slack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(messages)
      });
    const message = (userId: string): InboundMessage => ({
      channel: "slack",
      externalId: "C1",
      replyTo: "C1",
      userId,
      text: "hello from " + userId
    });

    const dropped = await post([message("U9")]);
    assert.deepEqual(await dropped.json(), { accepted: 0, dropped: 1, duplicates: 0 });
    assert.equal(replies.length, 0);
    assert.equal((await h.agent.listSessions()).length, 0);

    assert.deepEqual(await (await post([message("U1")])).json(), { accepted: 1, dropped: 0, duplicates: 0 });
    assert.deepEqual(await (await post([message("U2")])).json(), { accepted: 1, dropped: 0, duplicates: 0 });
    // Ack-first: turns run after the 200; drain before asserting replies.
    await h.drainWebhooks();
    assert.equal(replies.length, 2);
    // Same thread, different senders: separate sessions in separate scopes.
    const sessions = await h.agent.listSessions();
    assert.equal(sessions.length, 2);
    assert.deepEqual(
      new Set(sessions.map((session) => session.accountId)),
      new Set(["channel:slack:U1", "channel:slack:U2"])
    );
    // Channel sessions are not visible to a signed-in account.
    const account = await signUp(h, "viewer@example.com");
    const list = await fetch(h.base + "/v1/sessions", {
      headers: { authorization: "Bearer " + account.token }
    });
    assert.deepEqual(((await list.json()) as { sessions: unknown[] }).sessions, []);
  } finally {
    await h.close();
  }
});

test("github device flow: device code never leaves the server, poll is account-bound", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-connections-"));
  const connections = new Connections(join(root, "connections.db"));
  const h = await harness({
    env: { GITHUB_CLIENT_ID: "client-1" },
    connections,
    github: {
      async startDeviceFlow(_clientId, scope) {
        assert.equal(scope, "repo workflow read:org write:org user gist notifications delete_repo project read:packages");
        return {
          deviceCode: "secret-device-code",
          userCode: "ABCD-1234",
          verificationUri: "https://github.com/login/device",
          expiresIn: 900,
          interval: 5
        };
      },
      async pollDeviceFlow(_clientId, deviceCode) {
        assert.equal(deviceCode, "secret-device-code");
        return {
          state: "connected",
          token: "gho_token",
          scopes: ["repo", "read:user"],
          refreshToken: "ghr_refresh",
          expiresAt: 1893456000000
        };
      },
      async verifyToken(token) {
        return token === "gho_token" || token === "ghp_pat"
          ? { login: "octo", scopes: ["repo"] }
          : null;
      }
    }
  });
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");
    const start = await fetch(h.base + "/v1/connections/github/device/start", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: "{}"
    });
    assert.equal(start.status, 200);
    const started = (await start.json()) as Record<string, unknown>;
    assert.equal(started.deviceCode, undefined);
    assert.equal(started.userCode, "ABCD-1234");
    const flowId = started.flowId as string;
    assert.ok(flowId.length >= 32);

    // Another account cannot harvest the flow.
    const stolen = await fetch(h.base + "/v1/connections/github/device/poll", {
      method: "POST",
      headers: jsonHeaders(b.token),
      body: JSON.stringify({ flowId })
    });
    assert.equal(stolen.status, 400);
    assert.equal(connections.get(b.id, "github"), undefined);

    const polled = await fetch(h.base + "/v1/connections/github/device/poll", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ flowId })
    });
    assert.equal(polled.status, 200);
    assert.deepEqual(connections.get(a.id, "github")?.scopes, ["repo", "read:user"]);
    // Expiring-token app: refresh token persisted in OAuth envelope,
    // so the connection renews instead of dying at expiry.
    const envelope = JSON.parse(connections.token(a.id, "github") ?? "{}") as {
      oauth?: { accessToken?: string; refreshToken?: string; expiresAt?: number };
    };
    assert.equal(envelope.oauth?.accessToken, "gho_token");
    assert.equal(envelope.oauth?.refreshToken, "ghr_refresh");
    assert.equal(envelope.oauth?.expiresAt, 1893456000000);

    // Consumed: polling again fails.
    const again = await fetch(h.base + "/v1/connections/github/device/poll", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ flowId })
    });
    assert.equal(again.status, 400);

    // Pasted-token connect is gone (OAuth only): 410 oauth_only,
    // nothing stored, whatever token is supplied.
    for (const token of ["ghp_pat", "ghp_dead"]) {
      const pat = await fetch(h.base + "/v1/connections/github/token", {
        method: "POST",
        headers: jsonHeaders(b.token),
        body: JSON.stringify({ token })
      });
      assert.equal(pat.status, 410, token);
      const patBody = (await pat.json()) as Record<string, unknown>;
      assert.equal(patBody.code, "oauth_only");
      assert.equal(patBody.action, "connect_github");
      assert.equal(patBody.retryable, false);
      assert.doesNotMatch(JSON.stringify(patBody), new RegExp(token));
      assert.equal(connections.get(b.id, "github"), undefined);
    }
    // An already-wired credential (stored before OAuth-only) is
    // what the stale-status check below exercises.
    connections.set(b.id, "github", "ghp_pat", "octo", ["repo"]);
    assert.deepEqual(connections.get(b.id, "github")?.scopes, ["repo"]);

    // Once the stored token is marked stale (GitHub 401 in a turn),
    // connection status says needsReconnect instead of healthy.
    connections.markStale(b.id, "github");
    const status = await fetch(h.base + "/v1/connections", {
      headers: { authorization: "Bearer " + b.token }
    });
    assert.equal(status.status, 200);
    const providers = ((await status.json()) as { providers: Record<string, unknown>[] }).providers;
    assert.equal(providers.length, 1);
    assert.equal(typeof providers[0]?.lastVerifiedAt, "string");
    const { lastVerifiedAt: _lastVerifiedAt, ...providerRest } = providers[0] as Record<
      string,
      unknown
    >;
    assert.deepEqual(providerRest, {
      provider: "github",
      connected: true,
      login: "octo",
      stale: true,
      needsReconnect: true
    });
  } finally {
    await h.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("rate limits: chat per account, register and google per IP, resend daily cap", async () => {
  const h = await harness({
    env: {
      BLUD_RATE_CHAT_PER_MINUTE: "2",
      BLUD_RATE_REGISTER_PER_HOUR: "2",
      BLUD_RATE_GOOGLE_PER_15_MINUTES: "1",
      BLUD_RATE_RESEND_PER_DAY: "1"
    }
  });
  try {
    const account = await signUp(h, "chatty@example.com");
    const chat = () =>
      fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: jsonHeaders(account.token),
        body: JSON.stringify({ text: "hi" })
      });
    assert.equal((await chat()).status, 200);
    assert.equal((await chat()).status, 200);
    const limited = await chat();
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);

    // Register: signUp used 1 of 2; one more ok, then 429.
    const register = (email: string) =>
      fetch(h.base + "/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery" })
      });
    assert.equal((await register("second@example.com")).status, 202);
    assert.equal((await register("third@example.com")).status, 429);

    // Google: first attempt reaches verification (401), second is limited.
    const google = () =>
      fetch(h.base + "/v1/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "not-a-token" })
      });
    assert.equal((await google()).status, 401);
    assert.equal((await google()).status, 429);

    // Resend daily cap: backdate the cooldown, resend once (sends), then
    // the cap answers generically without sending another code.
    const db = new DatabaseSync(join(h.root, "accounts.db"));
    const backdate = () =>
      db
        .prepare("UPDATE accounts SET verify_sent_at = ? WHERE email = ?")
        .run(new Date(Date.now() - 120_000).toISOString(), "second@example.com");
    backdate();
    const sentBefore = h.sent.length;
    const resend = () =>
      fetch(h.base + "/v1/auth/resend", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "second@example.com" })
      });
    assert.equal((await resend()).status, 200);
    assert.equal(h.sent.length, sentBefore + 1);
    backdate();
    db.close();
    assert.equal((await resend()).status, 200);
    assert.equal(h.sent.length, sentBefore + 1);
  } finally {
    await h.close();
  }
});

test("concurrent turns per account are capped; SSE disconnect aborts the turn", async () => {
  let aborted = false;
  const slow: ModelProvider = {
    name: "slow",
    complete(request) {
      // An abort that landed before the provider was called is visible
      // in the signal state even though no abort event will fire.
      if (request.signal?.aborted) {
        aborted = true;
        return Promise.reject(new Error("aborted"));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => resolve({ content: "slow reply", toolCalls: [] }),
          400
        );
        request.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true }
        );
      });
    }
  };
  const h = await harness({
    env: { BLUD_MAX_CONCURRENT_TURNS_PER_ACCOUNT: "1" },
    provider: slow
  });
  try {
    const account = await signUp(h, "parallel@example.com");
    const chat = () =>
      fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: jsonHeaders(account.token),
        body: JSON.stringify({ text: "hi" })
      });
    const [first, second] = await Promise.all([chat(), chat()]);
    assert.deepEqual([first.status, second.status].sort(), [200, 429]);
    await first.text();
    await second.text();

    // Disconnecting an SSE stream aborts the in-flight turn.
    const controller = new AbortController();
    const stream = await fetch(h.base + "/v1/chat", {
      method: "POST",
      headers: { ...jsonHeaders(account.token), accept: "text/event-stream" },
      body: JSON.stringify({ text: "hi again" }),
      signal: controller.signal
    });
    assert.equal(stream.status, 200);
    controller.abort();
    await stream.text().catch(() => "");
    // The abort may land before the provider is even called (the agent
    // checks signal state around each step), in which case the provider
    // never sees an abort event. Either way the turn must stop: wait
    // past the provider's 400ms reply and assert it never landed.
    const deadline = Date.now() + 3000;
    while (!aborted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const sessions = await h.agent.listSessions();
      const last = sessions[0];
      if (last && last.messages.some((m) => m.role === "user" && m.content === "hi again")) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
    const sessions = await h.agent.listSessions();
    const disconnected = sessions.find((session) =>
      session.messages.some((m) => m.role === "user" && m.content === "hi again")
    );
    assert.ok(disconnected);
    assert.equal(
      disconnected.messages.some((m) => m.role === "assistant"),
      false,
      "disconnected turn must not record a reply"
    );
  } finally {
    await h.close();
  }
});
