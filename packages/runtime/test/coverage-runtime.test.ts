/**
 * Behaviour tests for runtime modules that previously had thin coverage:
 * the SMTP client (against a scripted fake server, including a real
 * STARTTLS upgrade), GitHub connection helpers, Supabase ES256/JWKS
 * verification, Web Push delivery, dedupe/rate-limit persistence, and
 * the small pure helpers (metrics, sharing, channel trust, heartbeat).
 *
 * Everything is hermetic: local servers on port 0, temp dirs, stubbed
 * global fetch for the hardcoded GitHub endpoints, injected clocks.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  createECDH,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject
} from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createSecureContext, TLSSocket } from "node:tls";
import { promisify } from "node:util";

import type { Agent, AgentEvent } from "@blud/core/agent.js";
import type { Store } from "@blud/core/store.js";
import {
  channelScopeId,
  isChannelScope,
  parseChannelAllowlist,
  senderAllowed
} from "@blud/runtime/channel-trust.js";
import {
  Connections,
  DeviceFlowStore,
  GITHUB_DEFAULT_SCOPE,
  pollGitHubDeviceFlow,
  startGitHubDeviceFlow,
  verifyGitHubToken
} from "@blud/runtime/connections.js";
import { DedupeStore, type DedupeEntry } from "@blud/runtime/dedupe.js";
import { heartbeatCandidates, heartbeatMinutes, runHeartbeat } from "@blud/runtime/heartbeat.js";
import { countedRun, createMetricsCounters } from "@blud/runtime/metrics.js";
import {
  RUNTIME_STATE_TABLE,
  StateWriter,
  stateKeyId,
  storeStateBackend,
  type StateBackend
} from "@blud/runtime/persistent-state.js";
import {
  PUSH_SUBSCRIPTIONS_TABLE,
  PUSH_VAPID_TABLE,
  encryptPushPayload,
  ensureVapidKeys,
  notifyAccount,
  pushSubject,
  subscriptionId,
  subscriptionProblem,
  type PushSubscriptionRecord
} from "@blud/runtime/push.js";
import { RateLimiter, TurnGate, envLimit, type RateLimitEntry } from "@blud/runtime/rate-limit.js";
import { appendShare, deleteSharesForAccount, sharesPath } from "@blud/runtime/sharing.js";
import { sendMail, type SmtpConfig } from "@blud/runtime/smtp.js";
import { verifySupabaseToken } from "@blud/runtime/supabase.js";

const execFileAsync = promisify(execFile);

/** Minimal in-memory Store for push/heartbeat/persistent-state tests. */
function fakeStore(backing = new Map<string, Map<string, { id: string }>>()): {
  store: Store;
  backing: Map<string, Map<string, { id: string }>>;
} {
  const table = (name: string): Map<string, { id: string }> => {
    let rows = backing.get(name);
    if (!rows) {
      rows = new Map();
      backing.set(name, rows);
    }
    return rows;
  };
  const store = {
    init: async () => undefined,
    put: async (name: string, value: { id: string }) => {
      table(name).set(value.id, value);
      return value;
    },
    get: async (name: string, id: string) => table(name).get(id),
    list: async (name: string) => [...table(name).values()],
    remove: async (name: string, id: string) => table(name).delete(id),
    compact: async () => 0,
    drop: async (name: string) => void backing.delete(name),
    close: async () => undefined
  };
  return { store: store as unknown as Store, backing };
}

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/* ------------------------------------------------------------------ SMTP */

/**
 * Scripted fake SMTP server. The handler receives each command line and
 * returns the reply to send, "UPGRADE" (reply 220 then wrap in TLS),
 * "CLOSE", or null (say nothing). DATA payload lines are collected in
 * `dataLines` and the terminating "." is handed to the handler.
 */
interface SmtpSession {
  commands: string[];
  dataLines: string[];
  authStep: number;
  ehloCount: number;
}

type SmtpHandler = (line: string, session: SmtpSession) => string | null;

interface FakeSmtp {
  port: number;
  session: SmtpSession;
  close(): Promise<void>;
}

async function startFakeSmtp(options: {
  greeting?: string | null;
  handler: SmtpHandler;
  tls?: { key: string; cert: string };
  port?: number;
}): Promise<FakeSmtp> {
  const session: SmtpSession = { commands: [], dataLines: [], authStep: 0, ehloCount: 0 };
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = "";
    let inData = false;
    const attach = (stream: Socket | TLSSocket): void => {
      stream.setEncoding("utf8");
      stream.on("error", () => undefined);
      stream.on("data", (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf("\n");
          if (inData && line !== ".") {
            session.dataLines.push(line);
            continue;
          }
          if (inData) inData = false;
          session.commands.push(line);
          const reply = options.handler(line, session);
          if (reply === "CLOSE") {
            stream.destroy();
            return;
          }
          if (reply === "UPGRADE") {
            stream.write("220 ready to start TLS\r\n");
            const secure = new TLSSocket(stream as Socket, {
              isServer: true,
              secureContext: createSecureContext(options.tls as { key: string; cert: string })
            });
            sockets.add(secure as unknown as Socket);
            attach(secure);
            return;
          }
          if (reply !== null) stream.write(reply);
          if (line === "DATA" && reply?.startsWith("354")) inData = true;
        }
      });
    };
    if (options.tls && options.port === 465) {
      // Implicit TLS: wrap before speaking.
      const secure = new TLSSocket(socket, {
        isServer: true,
        secureContext: createSecureContext(options.tls)
      });
      sockets.add(secure as unknown as Socket);
      attach(secure);
      if (options.greeting !== null) secure.write(options.greeting ?? "220 fake ESMTP\r\n");
    } else {
      attach(socket);
      if (options.greeting !== null) socket.write(options.greeting ?? "220 fake ESMTP\r\n");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    session,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/** A handler that walks the happy path; `overrides` replaces one verb. */
function smtpHappyPath(overrides: Record<string, string | null> = {}): SmtpHandler {
  return (line, session) => {
    if (line.startsWith("EHLO")) {
      session.ehloCount += 1;
      if ("EHLO" in overrides) return overrides.EHLO ?? null;
      return session.ehloCount === 1
        ? "250-fake.example greets blud.local\r\n250-8BITMIME\r\n250 STARTTLS\r\n"
        : "250 fake.example\r\n";
    }
    if (line === "STARTTLS") return overrides.STARTTLS ?? "UPGRADE";
    if (line === "AUTH LOGIN") {
      session.authStep = 1;
      return overrides.AUTH ?? "334 VXNlcm5hbWU6\r\n";
    }
    if (session.authStep === 1) {
      session.authStep = 2;
      return "334 UGFzc3dvcmQ6\r\n";
    }
    if (session.authStep === 2) {
      session.authStep = 0;
      return overrides.AUTH_PASS ?? "235 authenticated\r\n";
    }
    if (line.startsWith("MAIL FROM")) return overrides.MAIL ?? "250 sender ok\r\n";
    if (line.startsWith("RCPT TO")) return overrides.RCPT ?? "250 recipient ok\r\n";
    if (line === "DATA") return overrides.DATA ?? "354 end with . on its own line\r\n";
    if (line === ".") return overrides.DATA_END ?? "250 queued as 12345\r\n";
    if (line === "QUIT") return overrides.QUIT ?? "221 bye\r\n";
    return "502 command not implemented\r\n";
  };
}

const smtpConfig = (port: number, extra: Partial<SmtpConfig> = {}): SmtpConfig => ({
  host: "127.0.0.1",
  port,
  user: "sender@example.com",
  pass: "app-password",
  from: "blud <sender@example.com>",
  timeoutMs: 5000,
  ...extra
});

const mail = { to: "rcpt@example.net", subject: "Your code", text: "code 123456" };

test("smtp: a refused greeting is a send failure naming the reply", async () => {
  const fake = await startFakeSmtp({ greeting: "554 no service here\r\n", handler: smtpHappyPath() });
  try {
    await assert.rejects(sendMail(smtpConfig(fake.port), mail), /SMTP greeting failed: 554 no service/);
    assert.deepEqual(fake.session.commands, [], "nothing sent after a refused greeting");
  } finally {
    await fake.close();
  }
});

test("smtp: multi-line greeting is consumed before EHLO", async () => {
  const fake = await startFakeSmtp({
    greeting: "220-fake.example\r\n220-please wait\r\n220 ready\r\n",
    handler: () => "500 EHLO not understood\r\n"
  });
  try {
    await assert.rejects(sendMail(smtpConfig(fake.port), mail), /SMTP EHLO failed: 500/);
    assert.deepEqual(fake.session.commands, ["EHLO blud.local"]);
  } finally {
    await fake.close();
  }
});

test("smtp: a server without STARTTLS on a plain port is refused (no cleartext AUTH)", async () => {
  const fake = await startFakeSmtp({
    handler: (line) => (line.startsWith("EHLO") ? "250-fake.example\r\n250 AUTH LOGIN\r\n" : "250 ok\r\n")
  });
  try {
    await assert.rejects(sendMail(smtpConfig(fake.port), mail), /does not offer STARTTLS/);
    assert.deepEqual(fake.session.commands, ["EHLO blud.local"], "credentials never sent in cleartext");
  } finally {
    await fake.close();
  }
});

test("smtp: STARTTLS advertised but refused is a send failure", async () => {
  const fake = await startFakeSmtp({ handler: smtpHappyPath({ STARTTLS: "454 TLS not available\r\n" }) });
  try {
    await assert.rejects(sendMail(smtpConfig(fake.port), mail), /SMTP STARTTLS failed: 454/);
  } finally {
    await fake.close();
  }
});

test("smtp: server hanging up mid-conversation fails instead of hanging", async () => {
  const fake = await startFakeSmtp({ handler: () => "CLOSE" });
  try {
    await assert.rejects(sendMail(smtpConfig(fake.port), mail), /closed the connection|ECONNRESET/);
  } finally {
    await fake.close();
  }
});

test("smtp: a silent server hits the configured timeout", async () => {
  const fake = await startFakeSmtp({ greeting: null, handler: () => null });
  try {
    const started = Date.now();
    await assert.rejects(
      sendMail(smtpConfig(fake.port, { timeoutMs: 200 }), mail),
      /timed out after 200 ms/
    );
    assert.ok(Date.now() - started < 5000, "timeout fired promptly, not the 15s default");
  } finally {
    await fake.close();
  }
});

test("smtp: connection refused surfaces as an error", async () => {
  const fake = await startFakeSmtp({ handler: smtpHappyPath() });
  const { port } = fake;
  await fake.close();
  await assert.rejects(sendMail(smtpConfig(port), mail), /ECONNREFUSED/);
});

/*
 * Full STARTTLS / implicit-TLS sends need a certificate the client
 * trusts. sendMail has no insecure option (by design), so the client
 * runs in a child process with NODE_EXTRA_CA_CERTS pointing at a
 * self-signed cert for localhost generated for this test run.
 */
interface TlsFixture {
  dir: string;
  key: string;
  cert: string;
  certPath: string;
  childScript: string;
}

let tlsFixture: TlsFixture | null | undefined;

after(async () => {
  if (tlsFixture) await rm(tlsFixture.dir, { recursive: true, force: true });
});

async function loadTlsFixture(): Promise<TlsFixture | null> {
  if (tlsFixture !== undefined) return tlsFixture;
  const dir = await tempDir("blud-smtp-tls-");
  try {
    await execFileAsync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
      "-days", "2", "-nodes", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"
    ]);
  } catch {
    tlsFixture = null; // no openssl on this box: TLS tests skip
    return tlsFixture;
  }
  // The child imports the built module next to this test file
  // (dist/test -> dist/src), the layout tests run from.
  const smtpModule = new URL("../src/smtp.js", import.meta.url).href;
  const childScript = join(dir, "send.mjs");
  await writeFile(
    childScript,
    "import { sendMail } from " + JSON.stringify(smtpModule) + ";\n" +
      "const config = JSON.parse(process.env.SMTP_TEST_CONFIG);\n" +
      "try {\n" +
      "  await sendMail(config, JSON.parse(process.env.SMTP_TEST_MAIL));\n" +
      "  console.log('OK');\n" +
      "} catch (error) {\n" +
      "  console.log('ERR:' + (error instanceof Error ? error.message : String(error)));\n" +
      "}\n"
  );
  tlsFixture = {
    dir,
    key: readFileSync(join(dir, "key.pem"), "utf8"),
    cert: readFileSync(join(dir, "cert.pem"), "utf8"),
    certPath: join(dir, "cert.pem"),
    childScript
  };
  return tlsFixture;
}

async function sendMailViaChild(
  fixture: TlsFixture,
  config: SmtpConfig,
  message: typeof mail
): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [fixture.childScript], {
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: fixture.certPath,
      SMTP_TEST_CONFIG: JSON.stringify(config),
      SMTP_TEST_MAIL: JSON.stringify(message)
    },
    timeout: 20_000
  });
  return stdout.trim();
}

test("smtp: full STARTTLS send — AUTH LOGIN, envelope, encoded body, QUIT", async (t) => {
  const fixture = await loadTlsFixture();
  if (!fixture) return t.skip("openssl unavailable");
  const fake = await startFakeSmtp({
    handler: smtpHappyPath(),
    tls: { key: fixture.key, cert: fixture.cert }
  });
  try {
    const text = "Your verification code is 123456.\nIt expires in 10 minutes — café ☕\n" + "x".repeat(200);
    const result = await sendMailViaChild(
      fixture,
      smtpConfig(fake.port, { host: "localhost" }),
      { ...mail, text }
    );
    assert.equal(result, "OK");
    const { commands, dataLines } = fake.session;
    assert.deepEqual(commands.slice(0, 4), [
      "EHLO blud.local",
      "STARTTLS",
      "EHLO blud.local",
      "AUTH LOGIN"
    ]);
    // AUTH LOGIN credentials are base64 of the configured user/pass.
    assert.equal(Buffer.from(commands[4] as string, "base64").toString("utf8"), "sender@example.com");
    assert.equal(Buffer.from(commands[5] as string, "base64").toString("utf8"), "app-password");
    assert.equal(commands[6], "MAIL FROM:<sender@example.com>", "address extracted from display-name From");
    assert.equal(commands[7], "RCPT TO:<rcpt@example.net>");
    assert.equal(commands[8], "DATA");
    assert.equal(commands[9], ".");
    assert.equal(commands[10], "QUIT");
    const rendered = dataLines.join("\r\n");
    assert.match(rendered, /^From: blud <sender@example\.com>$/m);
    assert.match(rendered, /^To: <rcpt@example\.net>$/m);
    assert.match(rendered, /^Subject: Your code$/m);
    assert.match(rendered, /^Message-ID: <[0-9a-f]{24}@blud\.local>$/m);
    assert.match(rendered, /^Content-Transfer-Encoding: base64$/m);
    const body = rendered.split("\r\n\r\n")[1] as string;
    for (const line of body.split("\r\n")) assert.ok(line.length <= 76, "base64 wrapped at 76 cols");
    assert.equal(Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8"), text);
  } finally {
    await fake.close();
  }
});

test("smtp: rejected AUTH / RCPT / DATA over TLS fail with the step named", async (t) => {
  const fixture = await loadTlsFixture();
  if (!fixture) return t.skip("openssl unavailable");
  const cases: { overrides: Record<string, string>; pattern: RegExp; neverSent?: string }[] = [
    { overrides: { AUTH_PASS: "535 bad credentials\r\n" }, pattern: /SMTP AUTH failed: 535/, neverSent: "MAIL" },
    { overrides: { RCPT: "550 no such user\r\n" }, pattern: /SMTP RCPT TO failed: 550/, neverSent: "DATA" },
    { overrides: { DATA: "554 no storage\r\n" }, pattern: /SMTP DATA failed: 554/ },
    { overrides: { DATA_END: "554 message rejected\r\n" }, pattern: /SMTP DATA failed: 554/ }
  ];
  for (const { overrides, pattern, neverSent } of cases) {
    const fake = await startFakeSmtp({
      handler: smtpHappyPath(overrides),
      tls: { key: fixture.key, cert: fixture.cert }
    });
    try {
      const result = await sendMailViaChild(fixture, smtpConfig(fake.port, { host: "localhost" }), mail);
      assert.match(result, new RegExp("^ERR:.*" + pattern.source));
      if (neverSent) {
        assert.ok(
          !fake.session.commands.some((line) => line.startsWith(neverSent)),
          neverSent + " not attempted after failure"
        );
      }
    } finally {
      await fake.close();
    }
  }
});

test("smtp: a failed QUIT after DATA acceptance is still a successful send", async (t) => {
  const fixture = await loadTlsFixture();
  if (!fixture) return t.skip("openssl unavailable");
  const fake = await startFakeSmtp({
    handler: smtpHappyPath({ QUIT: "500 whatever\r\n" }),
    tls: { key: fixture.key, cert: fixture.cert }
  });
  try {
    const result = await sendMailViaChild(fixture, smtpConfig(fake.port, { host: "localhost" }), mail);
    assert.equal(result, "OK");
  } finally {
    await fake.close();
  }
});

test("smtp: implicit TLS on port 465 skips STARTTLS", async (t) => {
  const fixture = await loadTlsFixture();
  if (!fixture) return t.skip("openssl unavailable");
  let fake: FakeSmtp;
  try {
    fake = await startFakeSmtp({
      handler: smtpHappyPath(),
      tls: { key: fixture.key, cert: fixture.cert },
      port: 465
    });
  } catch (error) {
    return t.skip("cannot bind port 465 here: " + (error as NodeJS.ErrnoException).code);
  }
  try {
    const result = await sendMailViaChild(fixture, smtpConfig(465, { host: "localhost" }), mail);
    assert.equal(result, "OK");
    assert.ok(!fake.session.commands.includes("STARTTLS"), "no STARTTLS on implicit TLS");
    assert.equal(fake.session.ehloCount, 1);
  } finally {
    await fake.close();
  }
});

/* ------------------------------------------------------------ connections */

test("device flow store: flood is bounded, oldest evicted first", () => {
  const store = new DeviceFlowStore(() => 1_000);
  const first = store.create("acct", "code-0", 900);
  let last = "";
  for (let i = 1; i <= 1000; i += 1) last = store.create("acct", "code-" + i, 900);
  assert.equal(store.size, 1000);
  assert.equal(store.lookup(first, "acct"), undefined, "oldest flow evicted under flood");
  assert.equal(store.lookup(last, "acct"), "code-1000");
  assert.match(last, /^[0-9a-f]{48}$/, "flow id is an opaque random token");
});

test("device flow store: wrong account cannot consume, prune counts survivors", () => {
  let now = 0;
  const store = new DeviceFlowStore(() => now);
  const mine = store.create("acct-a", "code-a", 60);
  const short = store.create("acct-a", "code-short", 5);
  assert.equal(store.lookup(mine, "acct-b"), undefined);
  assert.equal(store.lookup(mine, "acct-a"), "code-a", "a stolen lookup does not burn the flow");
  assert.equal(store.lookup("no-such-flow", "acct-a"), undefined);
  now = 6_000;
  assert.equal(store.prune(), 1, "expired flow pruned, live one kept");
  assert.equal(store.lookup(short, "acct-a"), undefined);
  // A zero/negative expiry still gets the 1s floor rather than dying instantly.
  const floored = store.create("acct-a", "code-floor", 0);
  assert.equal(store.lookup(floored, "acct-a"), "code-floor");
  now += 1_001;
  assert.equal(store.lookup(floored, "acct-a"), undefined);
});

test("connections: set/get/token/status/remove/clear with account isolation", async () => {
  const dir = await tempDir("blud-connections-");
  const path = join(dir, "connections.db");
  try {
    const connections = new Connections(path);
    assert.deepEqual(connections.status("acct-a"), [
      { provider: "github", connected: false, login: null, stale: false, needsReconnect: false }
    ]);
    assert.equal(connections.get("acct-a", "github"), undefined);
    assert.equal(connections.token("acct-a", "github"), undefined);
    assert.equal(connections.remove("acct-a", "github"), false);

    const made = connections.set("acct-a", "github", "tok-1", "octocat", ["repo", "read:user"]);
    assert.equal(made.login, "octocat");
    assert.deepEqual(connections.get("acct-a", "github")?.scopes, ["repo", "read:user"]);
    assert.equal(connections.token("acct-a", "github"), "tok-1");
    assert.deepEqual(connections.status("acct-a"), [
      {
        provider: "github",
        connected: true,
        login: "octocat",
        stale: false,
        needsReconnect: false,
        lastVerifiedAt: connections.get("acct-a", "github")?.lastVerifiedAt
      }
    ]);
    assert.equal(connections.token("acct-b", "github"), undefined, "tokens are per-account");

    // Reconnecting replaces token/login/scopes in place.
    connections.set("acct-a", "github", "tok-2", "hubot");
    assert.equal(connections.token("acct-a", "github"), "tok-2");
    assert.deepEqual(connections.get("acct-a", "github"), {
      provider: "github",
      login: "hubot",
      scopes: [],
      connectedAt: connections.get("acct-a", "github")?.connectedAt,
      lastVerifiedAt: connections.get("acct-a", "github")?.lastVerifiedAt,
      stale: false,
      needsReconnect: false
    });

    connections.set("acct-b", "github", "tok-b", "other", ["repo"]);
    connections.clear("acct-a");
    assert.equal(connections.token("acct-a", "github"), undefined);
    assert.equal(connections.token("acct-b", "github"), "tok-b", "clear only drops that account");

    // A fresh instance over the same file sees the persisted connection.
    const reopened = new Connections(path);
    assert.equal(reopened.token("acct-b", "github"), "tok-b");
    assert.equal(reopened.remove("acct-b", "github"), true);
    assert.equal(reopened.remove("acct-b", "github"), false, "second remove reports no row");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Run `fn` with global fetch replaced (GitHub endpoints are hardcoded). */
async function withFetch<T>(
  impl: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("github token verify: login + scopes from X-OAuth-Scopes, rejection is null", async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  await withFetch(
    async (url, init) => {
      seen.push({ url, init });
      return jsonResponse(
        { login: "octocat", name: "Octo", public_repos: 3 },
        200,
        { "x-oauth-scopes": "repo, read:user , gist" }
      );
    },
    async () => {
      const user = await verifyGitHubToken("ghp_secret");
      assert.equal(user?.login, "octocat");
      assert.deepEqual(user?.scopes, ["repo", "read:user", "gist"]);
    }
  );
  assert.equal(seen[0]?.url, "https://api.github.com/user");
  const headers = seen[0]?.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer ghp_secret");
  assert.equal(headers["x-github-api-version"], "2022-11-28");

  // Fine-grained tokens send no scope header: empty list, still valid.
  await withFetch(async () => jsonResponse({ login: "fine" }), async () => {
    assert.deepEqual((await verifyGitHubToken("github_pat_x"))?.scopes, []);
  });
  // Only a definitive 401 rejection reads as "not connected"; a
  // body without a login (or 403/429/5xx) throws transient so a
  // GitHub blip never marks a healthy connection stale.
  await withFetch(async () => jsonResponse({ message: "Bad credentials" }, 401), async () => {
    assert.equal(await verifyGitHubToken("bad"), null);
  });
  await withFetch(async () => jsonResponse({ name: "no login here" }), async () => {
    await assert.rejects(verifyGitHubToken("odd"), /without a login/);
  });
  await withFetch(async () => jsonResponse({ message: "rate limited" }, 403), async () => {
    await assert.rejects(verifyGitHubToken("ok"), /answered 403/);
  });
});

test("github device flow start: parses codes, defaults, and error reasons", async () => {
  let requestBody: Record<string, unknown> = {};
  await withFetch(
    async (url, init) => {
      assert.equal(url, "https://github.com/login/device/code");
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        device_code: "dev-123",
        user_code: "ABCD-EFGH",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5
      });
    },
    async () => {
      assert.deepEqual(await startGitHubDeviceFlow("client-1"), {
        deviceCode: "dev-123",
        userCode: "ABCD-EFGH",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 5
      });
    }
  );
  assert.deepEqual(requestBody, { client_id: "client-1", scope: GITHUB_DEFAULT_SCOPE });

  // Sparse success body: documented defaults fill in.
  await withFetch(async () => jsonResponse({ device_code: "dev-9" }), async () => {
    const start = await startGitHubDeviceFlow("client-1", "read:user");
    assert.equal(start.verificationUri, "https://github.com/login/device");
    assert.equal(start.expiresIn, 900);
    assert.equal(start.interval, 5);
  });
  await withFetch(
    async () => jsonResponse({ error: "unauthorized_client", error_description: "bad client id" }, 400),
    async () => {
      await assert.rejects(startGitHubDeviceFlow("nope"), /could not start: bad client id/);
    }
  );
  await withFetch(async () => jsonResponse({ error: "server_error" }, 500), async () => {
    await assert.rejects(startGitHubDeviceFlow("x"), /could not start: server_error/);
  });
});

test("github device flow poll: every documented state", async () => {
  const bodies: Record<string, unknown>[] = [];
  const queue: unknown[] = [
    { error: "authorization_pending" },
    { error: "slow_down" },
    { error: "expired_token" },
    { error: "access_denied" },
    { access_token: "gho_token", scope: "repo,read:user gist" },
    { access_token: "gho_bare" }
  ];
  await withFetch(
    async (url, init) => {
      assert.equal(url, "https://github.com/login/oauth/access_token");
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse(queue.shift());
    },
    async () => {
      assert.deepEqual(await pollGitHubDeviceFlow("c", "d"), { state: "pending" });
      assert.deepEqual(await pollGitHubDeviceFlow("c", "d"), { state: "slow_down" });
      assert.deepEqual(await pollGitHubDeviceFlow("c", "d"), { state: "expired" });
      assert.deepEqual(await pollGitHubDeviceFlow("c", "d"), { state: "denied" });
      assert.deepEqual(await pollGitHubDeviceFlow("c", "d"), {
        state: "connected",
        token: "gho_token",
        scopes: ["repo", "read:user", "gist"]
      });
      assert.deepEqual(await pollGitHubDeviceFlow("c", "d"), {
        state: "connected",
        token: "gho_bare",
        scopes: []
      });
    }
  );
  assert.deepEqual(bodies[0], {
    client_id: "c",
    device_code: "d",
    grant_type: "urn:ietf:params:oauth:grant-type:device_code"
  });

  await withFetch(
    async () => jsonResponse({ error: "incorrect_device_code", error_description: "wrong code" }),
    async () => {
      await assert.rejects(pollGitHubDeviceFlow("c", "d"), /device flow failed: wrong code/);
    }
  );
  await withFetch(async () => jsonResponse({ token_type: "bearer" }), async () => {
    await assert.rejects(pollGitHubDeviceFlow("c", "d"), /returned no access token/);
  });
});

test("github fetches: timeout signal on every call, JSON body capped", async () => {
  const signals: unknown[] = [];
  await withFetch(
    async (_url, init) => {
      signals.push(init?.signal);
      return jsonResponse({ login: "octocat" });
    },
    async () => {
      assert.equal((await verifyGitHubToken("ghp_x"))?.login, "octocat");
    }
  );
  await withFetch(
    async (_url, init) => {
      signals.push(init?.signal);
      return jsonResponse({ device_code: "dev-1" });
    },
    async () => {
      assert.equal((await startGitHubDeviceFlow("client-1")).deviceCode, "dev-1");
    }
  );
  await withFetch(
    async (_url, init) => {
      signals.push(init?.signal);
      return jsonResponse({ error: "authorization_pending" });
    },
    async () => {
      assert.deepEqual(await pollGitHubDeviceFlow("c", "d"), { state: "pending" });
    }
  );
  assert.equal(signals.length, 3);
  for (const signal of signals) assert.ok(signal instanceof AbortSignal);

  // Declared-oversized body: rejected before reading it.
  await withFetch(
    async () =>
      new Response("{}", { status: 200, headers: { "content-length": String(1024 * 1024) } }),
    async () => {
      await assert.rejects(verifyGitHubToken("ghp_x"), /exceeds 262144 byte cap \(declared/);
    }
  );
  // Streamed-oversized body (no honest content-length): cut off mid-read.
  await withFetch(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"login":"' + "x".repeat(300 * 1024) + '"}'));
            controller.close();
          }
        }),
        { status: 200 }
      ),
    async () => {
      await assert.rejects(startGitHubDeviceFlow("client-1"), /exceeds 262144 byte cap$/);
    }
  );
  // No body at all: unparseable, rejects like response.json() did.
  await withFetch(async () => new Response(null, { status: 200 }), async () => {
    await assert.rejects(pollGitHubDeviceFlow("c", "d"));
  });
});

/* --------------------------------------------------------------- supabase */

const b64urlJson = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

function hs256Token(payload: Record<string, unknown>, secret: string, header: Record<string, unknown> = { alg: "HS256", typ: "JWT" }): string {
  const head = b64urlJson(header);
  const body = b64urlJson(payload);
  const signature = createHmac("sha256", secret).update(head + "." + body).digest("base64url");
  return head + "." + body + "." + signature;
}

test("supabase HS256: claim validation beyond the happy path", async () => {
  const base = "https://proj.supabase.co";
  const secret = "jwt-secret";
  const now = Math.floor(Date.now() / 1000);
  const payload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    iss: base + "/auth/v1",
    aud: "authenticated",
    exp: now + 3600,
    sub: "user-9",
    email: "Person@Example.com",
    app_metadata: { provider: "google" },
    // Realistic verified Google-via-Supabase claims: positive proof
    // of a confirmed email is required, absence is rejected below.
    user_metadata: { email_verified: true },
    email_confirmed_at: new Date(now * 1000).toISOString(),
    ...overrides
  });
  const verify = (token: string, url: string = base, key: string | undefined = secret) =>
    verifySupabaseToken(token, url, key === "" ? undefined : key);

  assert.deepEqual(await verify(hs256Token(payload(), secret)), {
    sub: "user-9",
    email: "person@example.com"
  });
  // Trailing slashes on the configured URL are normalised before iss check.
  assert.ok(await verify(hs256Token(payload(), secret), base + "///"));
  // nbf slightly in the future is clock skew; far future is not yet valid.
  assert.ok(await verify(hs256Token(payload({ nbf: now + 30 }), secret)));
  assert.equal(await verify(hs256Token(payload({ nbf: now + 3600 }), secret)), null);

  assert.equal(await verify("only.two"), null, "not three parts");
  assert.equal(await verify("!.!.!"), null, "undecodable header/payload");
  assert.equal(await verify(hs256Token(payload(), secret, { alg: "none" })), null, "alg none refused");
  assert.equal(await verify(hs256Token(payload(), secret, { alg: "RS256" })), null, "unknown alg refused");
  assert.equal(await verify(hs256Token(payload(), secret), base, ""), null, "HS256 needs the secret");
  assert.equal(await verify(hs256Token(payload({ iss: "https://evil.example/auth/v1" }), secret)), null);
  assert.equal(await verify(hs256Token(payload({ aud: "anon" }), secret)), null);
  assert.equal(await verify(hs256Token(payload({ exp: "tomorrow" }), secret)), null);
  assert.equal(await verify(hs256Token(payload({ email: "  " }), secret)), null);
  assert.equal(await verify(hs256Token(payload({ email: undefined }), secret)), null);
  assert.equal(await verify(hs256Token(payload({ sub: 42 }), secret)), null);
  assert.equal(await verify(hs256Token(payload({ app_metadata: undefined }), secret)), null);
  assert.ok(
    await verify(hs256Token(payload({ user_metadata: { email_verified: true } }), secret)),
    "explicitly verified email passes"
  );
  assert.ok(
    await verify(
      hs256Token(payload({ user_metadata: undefined }), secret)
    ),
    "email_confirmed_at alone is positive proof"
  );
  // Unverified must still be rejected: explicit false, and no proof at all.
  assert.equal(
    await verify(
      hs256Token(
        payload({ user_metadata: { email_verified: false }, email_confirmed_at: undefined }),
        secret
      )
    ),
    null,
    "explicitly unverified email rejected"
  );
  assert.equal(
    await verify(
      hs256Token(payload({ user_metadata: undefined, email_confirmed_at: undefined }), secret)
    ),
    null,
    "absent email-verification proof rejected"
  );
});

interface JwksServer {
  baseFor(prefix: string): string;
  hits(prefix: string): number;
  setKeys(prefix: string, keys: unknown): void;
  close(): Promise<void>;
}

/** Local JWKS endpoint; each path prefix is an independent "project". */
async function startJwksServer(): Promise<JwksServer> {
  const modes = new Map<string, { status: number; body: string }>();
  const hitCounts = new Map<string, number>();
  const server: HttpServer = createHttpServer((req, res) => {
    const url = req.url ?? "";
    const prefix = url.split("/auth/v1/")[0] as string;
    hitCounts.set(prefix, (hitCounts.get(prefix) ?? 0) + 1);
    const mode = modes.get(prefix) ?? { status: 404, body: "{}" };
    res.writeHead(mode.status, { "content-type": "application/json" });
    res.end(mode.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseFor: (prefix) => "http://127.0.0.1:" + port + prefix,
    hits: (prefix) => hitCounts.get(prefix) ?? 0,
    setKeys: (prefix, keys) => {
      modes.set(prefix, {
        status: 200,
        body: typeof keys === "string" ? keys : JSON.stringify({ keys })
      });
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function es256Key(kid: string): { privateKey: KeyObject; jwk: Record<string, unknown> } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return { privateKey, jwk: { ...jwk, kid, alg: "ES256", use: "sig" } };
}

function es256Token(
  privateKey: KeyObject,
  kid: string,
  base: string,
  overrides: Record<string, unknown> = {}
): string {
  const head = b64urlJson({ alg: "ES256", typ: "JWT", kid });
  const body = b64urlJson({
    iss: base + "/auth/v1",
    aud: "authenticated",
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: "google-sub-1",
    email: "Googler@Gmail.com",
    app_metadata: { provider: "google" },
    user_metadata: { email_verified: true },
    email_confirmed_at: new Date().toISOString(),
    ...overrides
  });
  const signature = cryptoSign("sha256", Buffer.from(head + "." + body), {
    key: privateKey,
    dsaEncoding: "ieee-p1363"
  }).toString("base64url");
  return head + "." + body + "." + signature;
}

test("supabase ES256: JWKS fetch, cache, rotation across projects, bad signatures", async () => {
  const jwks = await startJwksServer();
  try {
    const keyA = es256Key("kid-a");
    jwks.setKeys("/a", [keyA.jwk]);
    const baseA = jwks.baseFor("/a");
    const tokenA = es256Token(keyA.privateKey, "kid-a", baseA);
    assert.deepEqual(await verifySupabaseToken(tokenA, baseA), {
      sub: "google-sub-1",
      email: "googler@gmail.com"
    });
    assert.equal(jwks.hits("/a"), 1);
    // Second verify inside the TTL is served from cache, not the network.
    assert.ok(await verifySupabaseToken(tokenA, baseA));
    assert.equal(jwks.hits("/a"), 1, "JWKS cached");

    // Unknown kid triggers one rate-limited refetch (key rotation):
    // publish the new key, and the token now verifies.
    const stranger = es256Key("kid-rotated");
    jwks.setKeys("/a", [keyA.jwk, stranger.jwk]);
    assert.ok(await verifySupabaseToken(es256Token(stranger.privateKey, "kid-rotated", baseA), baseA));
    assert.equal(jwks.hits("/a"), 2, "unknown kid refetched JWKS once");
    // A second unknown kid inside the refetch window is rejected
    // from cache (no refetch storm).
    const nobody = es256Key("kid-nobody");
    assert.equal(await verifySupabaseToken(es256Token(nobody.privateKey, "kid-nobody", baseA), baseA), null);
    assert.equal(jwks.hits("/a"), 2);

    // Valid signature but unverified/absent email proof: rejected.
    assert.equal(
      await verifySupabaseToken(
        es256Token(keyA.privateKey, "kid-a", baseA, {
          user_metadata: { email_verified: false },
          email_confirmed_at: undefined
        }),
        baseA
      ),
      null,
      "explicitly unverified email rejected"
    );
    assert.equal(
      await verifySupabaseToken(
        es256Token(keyA.privateKey, "kid-a", baseA, {
          user_metadata: undefined,
          email_confirmed_at: undefined
        }),
        baseA
      ),
      null,
      "absent email-verification proof rejected"
    );

    // Right kid, wrong key (forged): signature check fails.
    const forger = es256Key("kid-a");
    assert.equal(await verifySupabaseToken(es256Token(forger.privateKey, "kid-a", baseA), baseA), null);

    // Tampered payload after signing.
    const [head, , signature] = tokenA.split(".") as [string, string, string];
    const tampered = head + "." + b64urlJson({ iss: baseA + "/auth/v1", aud: "authenticated", exp: 9999999999, sub: "x", email: "x@y.z", app_metadata: { provider: "google" } }) + "." + signature;
    assert.equal(await verifySupabaseToken(tampered, baseA), null);

    // A different project URL is a different cache entry: its rotated
    // key set is fetched and verifies.
    const keyB = es256Key("kid-b");
    jwks.setKeys("/b", [keyA.jwk, keyB.jwk]);
    const baseB = jwks.baseFor("/b");
    assert.ok(await verifySupabaseToken(es256Token(keyB.privateKey, "kid-b", baseB), baseB));
    assert.equal(jwks.hits("/b"), 1);
    // Project A's token does not verify against project B (iss differs).
    assert.equal(await verifySupabaseToken(tokenA, baseB), null);
  } finally {
    await jwks.close();
  }
});

test("supabase ES256: JWKS endpoint failures all read as unverified, never throw", async () => {
  const jwks = await startJwksServer();
  try {
    const key = es256Key("kid-x");
    // 404 (no keys configured for the prefix).
    const missing = jwks.baseFor("/missing");
    assert.equal(await verifySupabaseToken(es256Token(key.privateKey, "kid-x", missing), missing), null);
    // keys is not an array (string bodies are served verbatim).
    jwks.setKeys("/shape", JSON.stringify({ keys: "not-an-array" }));
    const shape = jwks.baseFor("/shape");
    assert.equal(await verifySupabaseToken(es256Token(key.privateKey, "kid-x", shape), shape), null);
    // Body is not JSON at all.
    jwks.setKeys("/garbage", "<html>oops</html>");
    const garbage = jwks.baseFor("/garbage");
    assert.equal(await verifySupabaseToken(es256Token(key.privateKey, "kid-x", garbage), garbage), null);
    // Key entry that is not a usable JWK.
    jwks.setKeys("/badkey", [{ kid: "kid-x", kty: "EC", crv: "P-256", x: "AA", y: "AA" }]);
    const badKey = jwks.baseFor("/badkey");
    assert.equal(await verifySupabaseToken(es256Token(key.privateKey, "kid-x", badKey), badKey), null);
    // No kid in the header at all.
    jwks.setKeys("/ok", [key.jwk]);
    const ok = jwks.baseFor("/ok");
    const noKidHead = b64urlJson({ alg: "ES256", typ: "JWT" });
    const body = b64urlJson({ iss: ok + "/auth/v1", aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 60, sub: "s", email: "e@x.io", app_metadata: { provider: "google" } });
    const sig = cryptoSign("sha256", Buffer.from(noKidHead + "." + body), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    assert.equal(await verifySupabaseToken(noKidHead + "." + body + "." + sig, ok), null);
  } finally {
    await jwks.close();
  }
  // JWKS host unreachable (connection refused): null, not an exception.
  const dead = "http://127.0.0.1:1/dead";
  const key = es256Key("kid-dead");
  assert.equal(await verifySupabaseToken(es256Token(key.privateKey, "kid-dead", dead), dead), null);
});

/* ------------------------------------------------------------------- push */

function receiverKeys(): { p256dh: string; auth: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url")
  };
}

function putSubscription(
  backing: Map<string, Map<string, { id: string }>>,
  accountId: string | undefined,
  endpoint: string,
  keys = receiverKeys()
): PushSubscriptionRecord {
  const record: PushSubscriptionRecord = {
    id: subscriptionId(accountId, endpoint),
    ...(accountId ? { accountId } : {}),
    endpoint,
    keys,
    createdAt: new Date().toISOString()
  };
  let rows = backing.get(PUSH_SUBSCRIPTIONS_TABLE);
  if (!rows) {
    rows = new Map();
    backing.set(PUSH_SUBSCRIPTIONS_TABLE, rows);
  }
  rows.set(record.id, record);
  return record;
}

test("push: subscription validation rejects SSRF-shaped and malformed endpoints", () => {
  const keys = receiverKeys();
  assert.equal(subscriptionProblem("https://push.example.com/abc", keys), null);
  assert.match(subscriptionProblem("", keys) ?? "", /endpoint is required/);
  assert.match(subscriptionProblem(undefined, keys) ?? "", /endpoint is required/);
  assert.match(subscriptionProblem("https://push.example.com/" + "a".repeat(2048), keys) ?? "", /required/);
  assert.match(subscriptionProblem("https://user:pass@push.example.com/x", keys) ?? "", /credentials/);
  for (const host of [
    "localhost",
    "sub.localhost",
    "printer.local",
    "db.internal",
    "127.0.0.1",
    "10.0.0.5",
    "192.168.1.1",
    "169.254.169.254",
    "[::1]"
  ]) {
    assert.match(
      subscriptionProblem("https://" + host + "/push", keys) ?? "",
      /host must be public/,
      host + " refused"
    );
  }
  assert.match(subscriptionProblem("https://push.example.com/x", null) ?? "", /keys are required/);
  assert.match(subscriptionProblem("https://push.example.com/x", "nope") ?? "", /keys are required/);
  assert.match(
    subscriptionProblem("https://push.example.com/x", { p256dh: 42, auth: keys.auth }) ?? "",
    /p256dh and keys\.auth are required/
  );
  // Right length, wrong leading byte: not an uncompressed point.
  const wrongPoint = Buffer.alloc(65, 1).toString("base64url");
  assert.match(
    subscriptionProblem("https://push.example.com/x", { p256dh: wrongPoint, auth: keys.auth }) ?? "",
    /not a P-256 public key/
  );
});

test("push: subject resolution — explicit env, mail-from, placeholder", () => {
  assert.equal(pushSubject({ BLUD_PUSH_SUBJECT: " https://example.com/contact " }, "a@b.c"), "https://example.com/contact");
  assert.equal(pushSubject({}, "blud <sender@example.com>"), "mailto:sender@example.com");
  assert.equal(pushSubject({ BLUD_PUSH_SUBJECT: "  " }, "sender@example.com"), "mailto:sender@example.com");
  assert.equal(pushSubject({}, "no address here"), "mailto:blud@localhost");
});

test("push: notify prunes 404, counts 5xx as failed, scopes to operator", async () => {
  const { store, backing } = fakeStore();
  putSubscription(backing, undefined, "https://push.example.com/operator-ok");
  const gone = putSubscription(backing, undefined, "https://push.example.com/gone");
  putSubscription(backing, undefined, "https://push.example.com/broken");
  putSubscription(backing, "acct-a", "https://push.example.com/not-operator");

  const logs: string[] = [];
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const counts = await notifyAccount(
    {
      store,
      subject: "mailto:me@example.com",
      log: (message) => logs.push(message),
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: init.headers });
        if (url.endsWith("/gone")) return { status: 404 };
        if (url.endsWith("/broken")) return { status: 503 };
        return { status: 201 };
      }
    },
    undefined,
    { title: "t", body: "b" }
  );
  assert.deepEqual(counts, { sent: 1, pruned: 1, failed: 1 });
  assert.equal(seen.length, 3, "account subscription not notified in operator scope");
  assert.equal(backing.get(PUSH_SUBSCRIPTIONS_TABLE)?.has(gone.id), false, "404 subscription pruned");
  assert.match(logs.join("\n"), /answered 503/);
  const headers = seen[0]?.headers as Record<string, string>;
  assert.equal(headers.ttl, "86400");
  assert.equal(headers.urgency, "normal");
  assert.equal(headers["content-type"], "application/octet-stream");
});

test("push: no subscriptions is a silent no-op; broken store never throws", async () => {
  const { store, backing } = fakeStore();
  const counts = await notifyAccount({ store, subject: "mailto:me@example.com" }, "acct-a", {
    title: "t",
    body: "b"
  });
  assert.deepEqual(counts, { sent: 0, pruned: 0, failed: 0 });
  assert.equal(backing.has(PUSH_VAPID_TABLE), false, "no VAPID keys minted for nobody");

  const logs: string[] = [];
  const broken = {
    ...store,
    list: async () => {
      throw new Error("store is down");
    }
  } as unknown as Store;
  const failed = await notifyAccount(
    { store: broken, subject: "mailto:me@example.com", log: (m) => logs.push(m) },
    "acct-a",
    { title: "t", body: "b" }
  );
  assert.deepEqual(failed, { sent: 0, pruned: 0, failed: 0 });
  assert.match(logs.join("\n"), /push notify failed: store is down/);
});

test("push: a stored subscription with corrupt keys fails that delivery only", async () => {
  const { store, backing } = fakeStore();
  putSubscription(backing, "acct-a", "https://push.example.com/corrupt", {
    p256dh: "AAAA",
    auth: randomBytes(16).toString("base64url")
  });
  putSubscription(backing, "acct-a", "https://push.example.com/fine");
  const logs: string[] = [];
  const counts = await notifyAccount(
    {
      store,
      subject: "mailto:me@example.com",
      log: (m) => logs.push(m),
      fetchImpl: async () => ({ status: 201 })
    },
    "acct-a",
    { title: "t", body: "b" }
  );
  assert.deepEqual(counts, { sent: 1, pruned: 0, failed: 1 });
  assert.match(logs.join("\n"), /invalid p256dh key/);
});

test("push: default delivery refuses non-public endpoints before dialing", async () => {
  const { store, backing } = fakeStore();
  const endpoints = [
    "https://127.0.0.1:9/push",
    "https://[::1]/push",
    "https://10.0.0.5/push",
    "https://localhost:9/push",
    "http://push.example.com/push",
    "https://user:pass@push.example.com/push"
  ];
  for (const endpoint of endpoints) putSubscription(backing, "acct-a", endpoint);
  const logs: string[] = [];
  // No fetchImpl: the real SSRF-pinned delivery path. Every endpoint
  // here is refused before any socket or DNS lookup happens.
  const counts = await notifyAccount(
    { store, subject: "mailto:me@example.com", log: (m) => logs.push(m) },
    "acct-a",
    { title: "t", body: "b" }
  );
  assert.deepEqual(counts, { sent: 0, pruned: 0, failed: endpoints.length });
  assert.equal(logs.length, endpoints.length);
  assert.match(logs.join("\n"), /host must be public/);
  assert.match(logs.join("\n"), /must be a public https URL/);
  assert.equal(
    backing.get(PUSH_SUBSCRIPTIONS_TABLE)?.size,
    endpoints.length,
    "refusals are failures, not prunes"
  );
});

test("push: VAPID ensure is single-flight, persisted, and retries after failure", async () => {
  const { store, backing } = fakeStore();
  const [first, second] = await Promise.all([ensureVapidKeys(store), ensureVapidKeys(store)]);
  assert.equal(first.publicKey, second.publicKey, "concurrent ensures mint one keypair");
  assert.equal(backing.get(PUSH_VAPID_TABLE)?.size, 1);

  // A different Store object over the same data reuses the persisted pair.
  const { store: reopened } = fakeStore(backing);
  assert.equal((await ensureVapidKeys(reopened)).publicKey, first.publicKey);

  // A transient store failure rejects once and does not wedge later calls.
  let attempts = 0;
  const flaky = {
    ...fakeStore().store,
    get: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient");
      return undefined;
    },
    put: async (_table: string, value: { id: string }) => value
  } as unknown as Store;
  await assert.rejects(ensureVapidKeys(flaky), /transient/);
  const recovered = await ensureVapidKeys(flaky);
  assert.ok(recovered.publicKey.length > 0);
});

/* ------------------------------------------------- dedupe / persistent state */

function memoryBackend<T extends { id: string }>(rows = new Map<string, T>()): {
  backend: StateBackend<T & { kind: string; expiresAt: number }>;
  rows: Map<string, T>;
} {
  return {
    rows,
    backend: {
      load: async () => [...rows.values()] as (T & { kind: string; expiresAt: number })[],
      put: async (entry) => void rows.set(entry.id, entry as unknown as T),
      remove: async (id) => void rows.delete(id)
    }
  };
}

test("dedupe: TTL boundary, has does not mark, delete and clearAll", () => {
  let now = 10_000;
  const dedupe = new DedupeStore({ ttlMs: 1000, now: () => now });
  assert.equal(dedupe.has("k1"), false);
  assert.equal(dedupe.size, 0, "has() does not mark");
  assert.equal(dedupe.checkAndMark("k1"), false, "first sighting");
  assert.equal(dedupe.checkAndMark("k1"), true, "redelivery");
  now += 1000;
  assert.equal(dedupe.has("k1"), true, "still live at exactly the TTL");
  now += 1;
  assert.equal(dedupe.has("k1"), false, "expired past the TTL");
  assert.equal(dedupe.size, 0, "expired key forgotten on read");

  dedupe.mark("a");
  dedupe.mark("b");
  dedupe.delete("a");
  assert.equal(dedupe.has("a"), false);
  assert.equal(dedupe.has("b"), true);
  dedupe.clearAll();
  assert.equal(dedupe.size, 0);
});

test("dedupe: cap evicts oldest; re-marking refreshes eviction order", () => {
  let now = 0;
  const dedupe = new DedupeStore({ ttlMs: 60_000, cap: 2, now: () => now });
  dedupe.mark("a");
  now += 1;
  dedupe.mark("b");
  now += 1;
  dedupe.mark("a"); // refresh: b is now the oldest
  now += 1;
  dedupe.mark("c");
  assert.equal(dedupe.size, 2);
  assert.equal(dedupe.has("b"), false, "oldest evicted");
  assert.equal(dedupe.has("a"), true);
  assert.equal(dedupe.has("c"), true);
});

test("dedupe: prune drops expired and reports survivors", () => {
  let now = 0;
  const dedupe = new DedupeStore({ ttlMs: 100, now: () => now });
  dedupe.mark("old");
  now = 50;
  dedupe.mark("new");
  now = 101;
  assert.equal(dedupe.prune(), 1);
  assert.equal(dedupe.has("new"), true);
});

test("dedupe: write-through persistence uses hashed ids and survives reload", async () => {
  let now = 5_000;
  const { backend, rows } = memoryBackend<DedupeEntry>();
  const dedupe = new DedupeStore({ ttlMs: 1000, now: () => now });
  await dedupe.init(backend);
  dedupe.mark("slack:Ev12345");
  await dedupe.flush();
  const [entry] = [...rows.values()];
  assert.match(entry?.id ?? "", /^dedupe:[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(entry).includes("Ev12345"), "raw provider id never stored");
  assert.equal(entry?.expiresAt, 6_000);
  await dedupe.close();

  const reloaded = new DedupeStore({ ttlMs: 1000, now: () => now });
  await reloaded.init(backend);
  assert.equal(reloaded.has("slack:Ev12345"), true, "redelivery across restart deduped");
  reloaded.delete("slack:Ev12345");
  await reloaded.flush();
  assert.equal(rows.size, 0, "delete removes the persisted row");
  await reloaded.close();
});

test("dedupe: init drops expired/malformed rows, keeps newer in-memory marks", async () => {
  let now = 10_000;
  const { backend, rows } = memoryBackend<DedupeEntry>();
  const freshId = stateKeyId("dedupe", "fresh");
  rows.set(freshId, { id: freshId, kind: "dedupe", at: 9_600, expiresAt: 10_600 });
  rows.set("dedupe:expired", { id: "dedupe:expired", kind: "dedupe", at: 1_000, expiresAt: 2_000 });
  rows.set("dedupe:malformed", {
    id: "dedupe:malformed",
    kind: "dedupe",
    at: "yesterday" as unknown as number,
    expiresAt: 99_000
  });
  const dedupe = new DedupeStore({ ttlMs: 1000, now: () => now });
  dedupe.mark("fresh"); // marked at 10_000, newer than the stored 9_600
  await dedupe.init(backend);
  await dedupe.flush();
  assert.equal(rows.has("dedupe:expired"), false);
  assert.equal(rows.has("dedupe:malformed"), false);
  now = 10_700; // past stored-at + TTL, within in-memory-at + TTL
  assert.equal(dedupe.has("fresh"), true, "newer in-memory timestamp wins");
  await dedupe.close();

  // init is idempotent; a second backend is not consulted.
  let loads = 0;
  const counting: StateBackend<DedupeEntry> = {
    load: async () => {
      loads += 1;
      return [];
    },
    put: async () => undefined,
    remove: async () => undefined
  };
  const again = new DedupeStore({ ttlMs: 1000, now: () => now });
  await again.init(counting);
  await again.close();
  await again.init(counting); // reuse after close restarts the sweeper
  assert.equal(loads, 1);
  await again.close();
});

test("dedupe: load failure rejects init; persist failures are reported, not thrown", async () => {
  const failingLoad: StateBackend<DedupeEntry> = {
    load: async () => {
      throw new Error("db gone");
    },
    put: async () => undefined,
    remove: async () => undefined
  };
  await assert.rejects(new DedupeStore().init(failingLoad), /db gone/);

  const errors: unknown[] = [];
  const failingPut: StateBackend<DedupeEntry> = {
    load: async () => [],
    put: async () => {
      throw new Error("disk full");
    },
    remove: async () => undefined
  };
  const dedupe = new DedupeStore({ onPersistError: (error) => errors.push(error) });
  await dedupe.init(failingPut);
  dedupe.mark("k");
  await dedupe.flush();
  assert.equal(dedupe.has("k"), true, "in-memory dedupe still protects this process");
  assert.match(String(errors[0]), /disk full/);
  await dedupe.close();
});

test("persistent-state: StateWriter is ordered and survives a broken error handler", async () => {
  const order: string[] = [];
  const writer = new StateWriter(() => {
    throw new Error("logger broken");
  });
  writer.write(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    order.push("first");
  });
  writer.write(async () => {
    order.push("second");
    throw new Error("write failed");
  });
  writer.write(async () => {
    order.push("third");
  });
  await writer.flush();
  assert.deepEqual(order, ["first", "second", "third"], "writes land in order despite failure");
});

test("persistent-state: store backend filters by kind; key ids hide raw keys", async () => {
  const { store, backing } = fakeStore();
  const dedupeBackend = storeStateBackend<DedupeEntry>(store, "dedupe");
  const rateBackend = storeStateBackend<RateLimitEntry>(store, "rate");
  await dedupeBackend.put({ id: "dedupe:1", kind: "dedupe", at: 1, expiresAt: 2 });
  await rateBackend.put({ id: "rate:1", kind: "rate", count: 3, resetAt: 9, expiresAt: 9 });
  assert.deepEqual((await dedupeBackend.load()).map((row) => row.id), ["dedupe:1"]);
  assert.deepEqual((await rateBackend.load()).map((row) => row.id), ["rate:1"]);
  assert.equal(backing.get(RUNTIME_STATE_TABLE)?.size, 2, "both kinds share one table");
  await dedupeBackend.remove("dedupe:1");
  assert.deepEqual(await dedupeBackend.load(), []);

  assert.equal(stateKeyId("dedupe", "secret-key"), stateKeyId("dedupe", "secret-key"));
  assert.notEqual(stateKeyId("dedupe", "secret-key"), stateKeyId("rate", "secret-key"));
  assert.ok(!stateKeyId("dedupe", "secret-key").includes("secret"));
});

/* -------------------------------------------------------------- rate limit */

test("rate limiter: window, retry-after, clear, and expiry", () => {
  let now = 0;
  const limiter = new RateLimiter(() => now);
  assert.deepEqual(limiter.hit("login:a@b.c", 2, 60_000), { allowed: true, retryAfterMs: 0 });
  assert.equal(limiter.hit("login:a@b.c", 2, 60_000).allowed, true);
  const denied = limiter.hit("login:a@b.c", 2, 60_000);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 60_000);
  assert.equal(limiter.check("login:other@b.c", 2).allowed, true, "keys are independent");
  assert.equal(limiter.size, 1, "a denied hit does not record, check does not create");

  limiter.clear("login:a@b.c");
  assert.equal(limiter.hit("login:a@b.c", 2, 60_000).allowed, true, "clear resets the budget");

  now = 60_001;
  assert.equal(limiter.prune(), 0, "expired window pruned");
  assert.equal(limiter.check("login:a@b.c", 1).allowed, true);
});

test("rate limiter: persisted windows reload; expired/malformed rows dropped", async () => {
  let now = 100_000;
  const { backend, rows } = memoryBackend<RateLimitEntry>();
  const limiter = new RateLimiter(() => now);
  await limiter.init(backend);
  limiter.record("login:a@b.c", 60_000);
  limiter.record("login:a@b.c", 60_000);
  await limiter.flush();
  const [entry] = [...rows.values()];
  assert.match(entry?.id ?? "", /^rate:[0-9a-f]{64}$/);
  assert.equal(entry?.count, 2);
  assert.equal(entry?.expiresAt, entry?.resetAt);
  await limiter.close();

  rows.set("rate:expired", { id: "rate:expired", kind: "rate", count: 5, resetAt: 1, expiresAt: 1 });
  rows.set("rate:malformed", {
    id: "rate:malformed",
    kind: "rate",
    count: "many" as unknown as number,
    resetAt: 999_999,
    expiresAt: 999_999
  });
  const reloaded = new RateLimiter(() => now);
  await reloaded.init(backend);
  await reloaded.flush();
  assert.equal(reloaded.check("login:a@b.c", 2).allowed, false, "restart keeps the spent budget");
  assert.equal(rows.has("rate:expired"), false);
  assert.equal(rows.has("rate:malformed"), false);
  reloaded.clearAll();
  await reloaded.flush();
  assert.equal(rows.size, 0);
  assert.equal(reloaded.size, 0);
  await reloaded.close();
});

test("rate limiter: pre-init records merge with stored windows by max", async () => {
  const now = 50_000;
  const { backend, rows } = memoryBackend<RateLimitEntry>();
  const id = stateKeyId("rate", "k");
  rows.set(id, { id, kind: "rate", count: 7, resetAt: now + 30_000, expiresAt: now + 30_000 });
  const limiter = new RateLimiter(() => now);
  limiter.record("k", 60_000); // in-memory count 1, later reset
  await limiter.init(backend);
  const decision = limiter.check("k", 7);
  assert.equal(decision.allowed, false, "higher stored count wins");
  assert.equal(decision.retryAfterMs, 60_000, "later reset wins");
  await limiter.close();
});

test("turn gate: per-key and global caps, idempotent release", () => {
  const gate = new TurnGate(2, 1);
  const releaseA = gate.acquire("a");
  assert.ok(releaseA);
  assert.equal(gate.acquire("a"), null, "per-key cap");
  const releaseB = gate.acquire("b");
  assert.ok(releaseB);
  assert.equal(gate.acquire("c"), null, "global cap");
  assert.equal(gate.activeTurns, 2);
  releaseA();
  releaseA(); // idempotent: does not free someone else's slot
  assert.equal(gate.activeTurns, 1);
  assert.ok(gate.acquire("c"));
  releaseB();
  assert.equal(gate.activeTurns, 1);
});

test("envLimit: positive integers only, garbage falls back", () => {
  assert.equal(envLimit({}, "X", 10), 10);
  assert.equal(envLimit({ X: "25" }, "X", 10), 25);
  assert.equal(envLimit({ X: "0" }, "X", 10), 10);
  assert.equal(envLimit({ X: "-3" }, "X", 10), 10);
  assert.equal(envLimit({ X: "lots" }, "X", 10), 10);
});

/* ---------------------------------------------------------------- metrics */

test("metrics: countedRun tallies tool calls/errors and rethrows turn failures", async () => {
  const counters = createMetricsCounters();
  assert.deepEqual(
    { ...counters, startedAt: "<iso>" },
    {
      startedAt: "<iso>",
      requests: 0,
      responses2xx: 0,
      responses4xx: 0,
      responses5xx: 0,
      turns: 0,
      turnErrors: 0,
      toolCalls: 0,
      toolErrors: 0
    }
  );
  assert.ok(!Number.isNaN(Date.parse(counters.startedAt)));

  const events: AgentEvent[] = [
    { type: "tool_result", sessionId: "s", id: "1", name: "a", ok: true, result: "done" },
    { type: "tool_result", sessionId: "s", id: "2", name: "b", ok: false, result: "boom" },
    { type: "error", sessionId: "s", message: "model hiccup" } as AgentEvent
  ];
  const agent = {
    run: async (_session: string, _text: string, emit: (event: AgentEvent) => void) => {
      for (const event of events) emit(event);
      return events;
    }
  } as unknown as Agent;
  const emitted: AgentEvent[] = [];
  const result = await countedRun(counters, agent, "s", "hi", (event) => emitted.push(event));
  assert.equal(result, events);
  assert.equal(emitted.length, 3, "events still reach the caller");
  assert.equal(counters.turns, 1);
  assert.equal(counters.toolCalls, 2);
  assert.equal(counters.toolErrors, 1);
  assert.equal(counters.turnErrors, 1);

  const failing = {
    run: async () => {
      throw new Error("provider down");
    }
  } as unknown as Agent;
  await assert.rejects(countedRun(counters, failing, "s", "hi", () => undefined), /provider down/);
  assert.equal(counters.turns, 2);
  assert.equal(counters.turnErrors, 2, "thrown turns count as errors too");

  // Without counters it is a plain pass-through.
  const before = { ...counters };
  await countedRun(undefined, agent, "s", "hi", () => undefined);
  assert.deepEqual(counters, before);
});

/* ---------------------------------------------------------------- sharing */

test("sharing: append, delete one account, keep legacy and unparseable lines", async () => {
  const dir = await tempDir("blud-sharing-");
  try {
    assert.equal(deleteSharesForAccount(dir, "acct-a"), 0, "no file yet");
    appendShare(dir, { id: "1", createdAt: "t", accountId: "acct-a", prompt: "p1", reply: "r1" });
    appendShare(dir, { id: "2", createdAt: "t", accountId: "acct-b", prompt: "p2", reply: "r2" });
    appendShare(dir, { id: "3", createdAt: "t", prompt: "legacy", reply: "r3" });
    appendShare(dir, { id: "4", createdAt: "t", accountId: "acct-a", prompt: "p4", reply: "r4" });
    const path = sharesPath(dir);
    assert.ok(existsSync(path));
    // A corrupt line must survive a rewrite untouched.
    const original = await readFile(path, "utf8");
    await writeFile(path, original + "{not json\n");

    assert.equal(deleteSharesForAccount(dir, "acct-nobody"), 0);
    assert.equal(await readFile(path, "utf8"), original + "{not json\n", "no match, no rewrite");

    assert.equal(deleteSharesForAccount(dir, "acct-a"), 2);
    const kept = (await readFile(path, "utf8")).trim().split("\n");
    assert.equal(kept.length, 3);
    assert.match(kept[0] as string, /"id":"2"/);
    assert.match(kept[1] as string, /"id":"3"/, "legacy record without account id kept");
    assert.equal(kept[2], "{not json");

    assert.equal(deleteSharesForAccount(dir, "acct-b"), 1);
    assert.equal(deleteSharesForAccount(dir, "acct-b"), 0, "already gone");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sharing: deleting the only records leaves an empty file", async () => {
  const dir = await tempDir("blud-sharing-");
  try {
    appendShare(dir, { id: "1", createdAt: "t", accountId: "acct-a", prompt: "p", reply: "r" });
    assert.equal(deleteSharesForAccount(dir, "acct-a"), 1);
    assert.equal(await readFile(sharesPath(dir), "utf8"), "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ----------------------------------------------------------- channel trust */

test("channel trust: allowlist parsing, merging, legacy slack owner", () => {
  const allowlist = parseChannelAllowlist({
    BLUD_CHANNEL_ALLOWLIST:
      "slack:U1, U2; WhatsApp:+15551234567;teams:29:abc,29:def;slack:U3;;broken-group;:nobody;empty:"
  });
  assert.deepEqual([...(allowlist.get("slack") ?? [])].sort(), ["U1", "U2", "U3"], "groups merge");
  assert.deepEqual([...(allowlist.get("whatsapp") ?? [])], ["+15551234567"], "channel lowercased");
  assert.deepEqual(
    [...(allowlist.get("teams") ?? [])].sort(),
    ["29:abc", "29:def"],
    "sender ids may contain colons"
  );
  assert.equal(allowlist.has("broken-group"), false);
  assert.equal(allowlist.has("empty"), false);
  assert.equal(allowlist.size, 3);

  const legacy = parseChannelAllowlist({ SLACK_OWNER_USER_ID: " U-owner " });
  assert.deepEqual([...(legacy.get("slack") ?? [])], ["U-owner"]);
  const explicit = parseChannelAllowlist({
    BLUD_CHANNEL_ALLOWLIST: "slack:U9",
    SLACK_OWNER_USER_ID: "U-owner"
  });
  assert.deepEqual([...(explicit.get("slack") ?? [])], ["U9"], "explicit config wins over legacy");
  assert.equal(parseChannelAllowlist({}).size, 0);
});

test("channel trust: senderAllowed and scope ids isolate senders", () => {
  const allowlist = parseChannelAllowlist({ BLUD_CHANNEL_ALLOWLIST: "slack:U1" });
  assert.equal(senderAllowed(allowlist, "slack", "U1"), true);
  assert.equal(senderAllowed(allowlist, "slack", "U2"), false);
  assert.equal(senderAllowed(allowlist, "slack", undefined), false, "anonymous never passes an allowlist");
  assert.equal(senderAllowed(allowlist, "discord", "anyone"), true, "no allowlist for channel = open");
  assert.equal(senderAllowed(allowlist, "discord", undefined), true);

  assert.equal(channelScopeId("slack", "U1", "C1"), "channel:slack:U1");
  assert.equal(channelScopeId("slack", undefined, "C1"), "channel:slack:thread:C1");
  assert.equal(isChannelScope("channel:slack:U1"), true);
  assert.equal(isChannelScope("0123456789abcdef"), false);
  assert.equal(isChannelScope(undefined), false);
});

/* --------------------------------------------------------------- heartbeat */

const DAY = 24 * 60 * 60 * 1000;

function seedHeartbeat(
  backing: Map<string, Map<string, { id: string }>>,
  table: string,
  rows: Record<string, unknown>[]
): void {
  backing.set(table, new Map(rows.map((row) => [row.id as string, row as { id: string }])));
}

test("heartbeat candidates: windows, phrasing, and skipped rows", async () => {
  const { store, backing } = fakeStore();
  const now = Date.parse("2026-12-17T12:00:00Z");
  const iso = (ms: number): string => new Date(ms).toISOString();
  seedHeartbeat(backing, "todos", [
    { id: "t-overdue-days", accountId: "a", title: "ancient", status: "open", due: iso(now - 3 * DAY) },
    { id: "t-overdue", accountId: "a", title: "yesterday-ish", status: "open", due: iso(now - 60_000) },
    { id: "t-hour", accountId: "a", title: "soon", status: "open", due: iso(now + 30 * 60_000) },
    { id: "t-today", accountId: "a", title: "later today", status: "open", due: iso(now + 6 * 60 * 60_000) },
    { id: "t-in-days", accountId: "a", title: "tomorrow", status: "open", due: iso(now + 36 * 60 * 60_000) },
    { id: "t-far", accountId: "a", title: "next week", status: "open", due: iso(now + 5 * DAY) },
    { id: "t-done", accountId: "a", title: "finished", status: "done", due: iso(now - DAY) },
    { id: "t-nodate", accountId: "a", title: "someday", status: "open" },
    { id: "t-baddate", accountId: "a", title: "broken", status: "open", due: "not-a-date" },
    { id: "t-dateonly", title: "operator todo", status: "open", due: "2026-12-17" }
  ]);
  seedHeartbeat(backing, "tracking", [
    { id: "k1", accountId: "b", kind: "delivery", title: "parcel", status: "open", when: iso(now + DAY) },
    { id: "k2", accountId: "b", kind: "delivery", title: "arrived", status: "closed", when: iso(now) }
  ]);
  seedHeartbeat(backing, "goals", [
    { id: "g1", accountId: "a", title: "ship it", status: "active", targetDate: iso(now + 6 * DAY) },
    { id: "g2", accountId: "a", title: "far goal", status: "active", targetDate: iso(now + 30 * DAY) },
    { id: "g3", accountId: "a", title: "paused", status: "paused", targetDate: iso(now) }
  ]);

  const items = await heartbeatCandidates(store, now);
  const lines = items.map((item) => item.line);
  assert.deepEqual(lines, [
    "Todo 3d overdue: ancient",
    "Todo overdue: yesterday-ish",
    "Todo due within the hour: soon",
    "Todo due today: later today",
    "Todo due in 2d: tomorrow",
    "Todo due today: operator todo",
    "Delivery due in 1d: parcel",
    "Goal target due in 6d: ship it"
  ]);
  const operatorItem = items.find((item) => item.line.includes("operator todo"));
  assert.equal(operatorItem?.accountId, undefined, "unowned items are operator scope");
  assert.equal(operatorItem?.key, "todo:t-dateonly:2026-12-17");
});

test("heartbeat: long lists truncate, failed delivery still records dedupe", async () => {
  const { store, backing } = fakeStore();
  const now = Date.parse("2026-12-17T12:00:00Z");
  seedHeartbeat(
    backing,
    "todos",
    Array.from({ length: 7 }, (_, i) => ({
      id: "t" + i,
      accountId: "acct-a",
      title: "task " + i,
      status: "open",
      due: "2026-12-17"
    }))
  );
  seedHeartbeat(backing, "tracking", []);
  seedHeartbeat(backing, "goals", []);
  seedHeartbeat(backing, "account_settings", [
    { id: "acct-a", accountId: "acct-a", proactivity: "proactive" }
  ]);

  const bodies: string[] = [];
  const deps = {
    store,
    log: () => undefined,
    now: () => now,
    notify: async (_accountId: string | undefined, _title: string, body: string) => {
      bodies.push(body);
    }
  };
  assert.equal(await runHeartbeat(deps), 1, "one grouped notification per scope");
  const lines = (bodies[0] as string).split("\n");
  assert.equal(lines.length, 6, "5 items + overflow line");
  assert.equal(lines[5], "• …and 2 more");
  assert.equal(await runHeartbeat(deps), 0, "truncated items are deduped too");

  // Delivery failure: logged, counted as not notified, keys still
  // recorded so the owner is not re-notified every interval.
  const fresh = fakeStore();
  seedHeartbeat(fresh.backing, "todos", [
    { id: "t1", accountId: "acct-a", title: "pay rent", status: "open", due: "2026-12-17" }
  ]);
  seedHeartbeat(fresh.backing, "tracking", []);
  seedHeartbeat(fresh.backing, "goals", []);
  seedHeartbeat(fresh.backing, "account_settings", [
    { id: "acct-a", accountId: "acct-a", proactivity: "proactive" }
  ]);
  const logs: string[] = [];
  const failingDeps = {
    store: fresh.store,
    log: (message: string) => logs.push(message),
    now: () => now,
    notify: async () => {
      throw new Error("push and email both down");
    }
  };
  assert.equal(await runHeartbeat(failingDeps), 0);
  assert.match(logs.join("\n"), /heartbeat notify failed for acct-a: push and email both down/);
  assert.equal(await runHeartbeat(failingDeps), 0);
  assert.equal(logs.length, 1, "no retry storm after a failed delivery");
});

test("heartbeat: stale dedupe keys are pruned from state", async () => {
  const { store, backing } = fakeStore();
  const now = Date.parse("2026-12-17T12:00:00Z");
  seedHeartbeat(backing, "todos", [
    { id: "t1", accountId: "acct-a", title: "pay rent", status: "open", due: "2026-12-17" }
  ]);
  seedHeartbeat(backing, "tracking", []);
  seedHeartbeat(backing, "goals", []);
  seedHeartbeat(backing, "account_settings", [
    { id: "acct-a", accountId: "acct-a", proactivity: "proactive" }
  ]);
  seedHeartbeat(backing, "heartbeat_state", [
    {
      id: "acct-a",
      accountId: "acct-a",
      notified: {
        "todo:ancient:2026-01-01": "2026-01-01T00:00:00Z",
        "todo:recent:2026-12-16": "2026-12-16T00:00:00Z"
      },
      lastRunAt: "2026-12-16T00:00:00Z"
    }
  ]);
  const notified: string[] = [];
  assert.equal(
    await runHeartbeat({
      store,
      log: () => undefined,
      now: () => now,
      notify: async (_a, _t, body) => void notified.push(body)
    }),
    1
  );
  const state = backing.get("heartbeat_state")?.get("acct-a") as unknown as {
    notified: Record<string, string>;
    lastRunAt: string;
  };
  assert.equal(state.notified["todo:ancient:2026-01-01"], undefined, "keys older than 30d pruned");
  assert.ok(state.notified["todo:recent:2026-12-16"]);
  assert.ok(state.notified["todo:t1:2026-12-17"], "fresh key recorded");
  assert.equal(state.lastRunAt, new Date(now).toISOString());
});

test("rate limiter: key cap evicts earliest-resetting windows; reuse after close", async () => {
  const now = 0;
  const limiter = new RateLimiter(() => now);
  // 10_001 live windows: the cap evicts the one resetting soonest.
  limiter.record("soonest", 1_000);
  for (let i = 0; i < 10_000; i += 1) limiter.record("key-" + i, 60_000);
  assert.equal(limiter.size, 10_000);
  assert.equal(limiter.check("soonest", 1).allowed, true, "earliest-resetting window evicted");
  assert.equal(limiter.check("key-9999", 1).allowed, false, "later windows kept");

  const { backend } = memoryBackend<RateLimitEntry>();
  const reused = new RateLimiter(() => now);
  await reused.init(backend);
  await reused.close();
  await reused.init(backend); // second server sharing the instance
  reused.record("k", 60_000);
  assert.equal(reused.check("k", 1).allowed, false);
  await reused.close();
});

test("heartbeat minutes: fractional and padded values", () => {
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: " 30 " }), 30);
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: "7.9" }), 7);
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: "-5" }), 0);
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: "Infinity" }), 0);
});

test("push: encrypt rejects a short auth secret", () => {
  const keys = receiverKeys();
  assert.throws(
    () => encryptPushPayload({ keys: { p256dh: keys.p256dh, auth: "AA" } }, Buffer.from("hi")),
    /invalid auth secret/
  );
});
