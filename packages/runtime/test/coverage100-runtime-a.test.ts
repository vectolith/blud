/**
 * Coverage-to-100% behaviour tests for server.ts + workspace.ts: the
 * branches the feature suites do not reach — cron caps/budget/gate,
 * the real image-proxy fetcher (against a local TLS origin through
 * the ImageProxyDeps seam), default SMTP wiring (a child-process
 * server with a trusted test CA, so verification/reset/cron mail
 * really deliver), idempotency expiry/prune/purge, trust-proxy
 * handling, attachment caps, rerun restore + stream failures, SSE
 * heartbeats, channel failure notices, export backpressure, and the
 * workspace dev-server/preview/terminal/git failure paths (scripted
 * git binary via BLUD_GIT_PATH + the dnsLookup seam for clone/push).
 *
 * Hermetic: loopback port 0 only, temp dirs, no external network.
 * Windows-only branches in workspace.ts (spawnJailed gate, win32 env
 * copy, killTree) run through a mocked process.platform plus a fake
 * ComSpec script, the same pattern as coverage100-computer.test.ts;
 * platform and env are always restored.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { createSecureContext, TLSSocket } from "node:tls";
import { promisify } from "node:util";

import { Agent, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import type { Completion, ModelProvider, ModelRequest } from "@blud/core/model.js";
import { Scheduler } from "@blud/core/scheduler.js";
import type { Entity, Store } from "@blud/core/store.js";
import { detectJail, resetJailProbeForTests } from "@blud/computer/jail.js";
import { SkillRegistry } from "@blud/skills";
import type { ChannelAdapter, InboundMessage } from "@blud/transport";
import { buildAdapters } from "@blud/transports/adapters.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { RUNTIME_STATE_TABLE, stateKeyId } from "@blud/runtime/persistent-state.js";
import { TurnGate } from "@blud/runtime/rate-limit.js";
import {
  ImageProxyError,
  JOBS,
  createRuntimeServer,
  fetchProxiedImage,
  runCronJob,
  wrapToolsWithWorkspaceQuota,
  type JobRecord,
  type RuntimeServer
} from "@blud/runtime/server.js";
import { WorkspaceApi, killTree, type WorkspaceDeps } from "@blud/runtime/workspace.js";

const execFileAsync = promisify(execFile);
type Json = Record<string, any>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
}

/* ------------------------------------------------------------------ */
/* Shared TLS fixture (openssl self-signed cert for localhost)         */
/* ------------------------------------------------------------------ */

interface TlsFixture {
  dir: string;
  key: string;
  cert: string;
  certPath: string;
}

let tlsFixture: TlsFixture | null | undefined;
after(async () => {
  if (tlsFixture) await rm(tlsFixture.dir, { recursive: true, force: true });
});

async function loadTlsFixture(): Promise<TlsFixture | null> {
  if (tlsFixture !== undefined) return tlsFixture;
  const dir = await mkdtemp(join(tmpdir(), "blud-cov100-tls-"));
  try {
    await execFileAsync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
      "-days", "2", "-nodes", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"
    ]);
  } catch {
    tlsFixture = null;
    return tlsFixture;
  }
  tlsFixture = {
    dir,
    key: await readFile(join(dir, "key.pem"), "utf8"),
    cert: await readFile(join(dir, "cert.pem"), "utf8"),
    certPath: join(dir, "cert.pem")
  };
  return tlsFixture;
}

/* ------------------------------------------------------------------ */
/* Scripted model provider                                             */
/* ------------------------------------------------------------------ */

type ModelMode = "echo" | "throw" | "slow" | "stream" | "tool";

class TestModel implements ModelProvider {
  readonly name = "test-model";
  mode: ModelMode = "echo";
  calls = 0;
  delayMs = 5300;

  async complete(request: ModelRequest): Promise<Completion> {
    return this.respond(request, undefined);
  }

  async completeStreaming(
    request: ModelRequest,
    onDelta: (text: string) => void
  ): Promise<Completion> {
    return this.respond(request, onDelta);
  }

  private async respond(
    request: ModelRequest,
    onDelta: ((text: string) => void) | undefined
  ): Promise<Completion> {
    this.calls += 1;
    if (this.mode === "throw") throw new Error("model exploded");
    if (this.mode === "slow") await sleep(this.delayMs);
    const last = request.messages.at(-1);
    if (this.mode === "stream") {
      onDelta?.("Hel");
      onDelta?.("Hello");
      return { content: "Hello", toolCalls: [] };
    }
    if (this.mode === "tool") {
      if (last?.role === "tool") return { content: "probe done", toolCalls: [] };
      return {
        content: "",
        toolCalls: [{ id: "call_probe", name: "stale_probe", arguments: "{}" }]
      };
    }
    const user = [...request.messages].reverse().find((message) => message.role === "user");
    return { content: "blud echo: " + (user?.content ?? ""), toolCalls: [] };
  }
}

/* ------------------------------------------------------------------ */
/* Store wrapper with fault-injection hooks                            */
/* ------------------------------------------------------------------ */

interface StoreHooks {
  onList?: (table: string) => Promise<unknown[] | undefined>;
  onGet?: (table: string, id: string) => Promise<void>;
  onPut?: (table: string, value: Entity) => Promise<void>;
}

class HookStore implements Store {
  hooks: StoreHooks = {};
  constructor(private readonly inner: FileStore) {}
  init(): Promise<void> { return this.inner.init(); }
  async put<T extends Entity>(table: string, value: T): Promise<T> {
    await this.hooks.onPut?.(table, value);
    return this.inner.put(table, value);
  }
  async get<T extends Entity>(table: string, id: string): Promise<T | undefined> {
    await this.hooks.onGet?.(table, id);
    return this.inner.get(table, id);
  }
  async list<T extends Entity>(table: string): Promise<T[]> {
    const override = await this.hooks.onList?.(table);
    if (override !== undefined) return override as T[];
    return this.inner.list(table);
  }
  remove(table: string, id: string): Promise<boolean> { return this.inner.remove(table, id); }
  compact(table: string): Promise<number> { return this.inner.compact(table); }
  drop(table: string): Promise<void> { return this.inner.drop(table); }
  close(): Promise<void> { return this.inner.close(); }
  vacuum(): Promise<void> { return this.inner.vacuum?.() ?? Promise.resolve(); }
  ping(): Promise<void> { return this.inner.ping?.() ?? Promise.resolve(); }
}

/** Scheduler stand-in that captures cron callbacks for manual firing. */
class CapturingScheduler {
  readonly callbacks = new Map<string, () => Promise<void>>();
  schedule(id: string, _expression: string, onFire: () => Promise<void>): void {
    this.callbacks.set(id, onFire);
  }
  unschedule(id: string): boolean { return this.callbacks.delete(id); }
  list(): { id: string; expression: string }[] {
    return [...this.callbacks.keys()].map((id) => ({ id, expression: "0 8 * * *" }));
  }
  async fire(id: string): Promise<void> {
    const callback = this.callbacks.get(id);
    assert.ok(callback, "job scheduled: " + id);
    await callback();
  }
}

/* ------------------------------------------------------------------ */
/* Runtime server harness                                              */
/* ------------------------------------------------------------------ */

interface ServerHarness {
  base: string;
  port: number;
  root: string;
  store: HookStore;
  agent: Agent;
  model: TestModel;
  server: RuntimeServer;
  scheduler: CapturingScheduler;
  sent: { email: string; code: string }[];
  resetSent: { email: string; code: string }[];
  logs: string[];
  close(): Promise<void>;
}

interface ServerHarnessOptions {
  env?: Record<string, string>;
  /** "injected" captures codes; "default" leaves SMTP wiring in place. */
  mailMode?: "injected" | "default";
  adapters?: Map<string, ChannelAdapter>;
  consoleFiles?: Record<string, string>;
  seed?: (store: HookStore, agent: Agent) => Promise<void>;
  hooks?: StoreHooks;
}

async function serverHarness(options: ServerHarnessOptions = {}): Promise<ServerHarness> {
  const root = await mkdtemp(join(tmpdir(), "blud-cov100-server-"));
  const store = new HookStore(new FileStore(join(root, "store")));
  await store.init();
  if (options.hooks) store.hooks = options.hooks;
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL_PROVIDER: "echo",
      ...(options.env ?? {})
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  tools.register({
    name: "stale_probe",
    description: "Marks the github connection stale, like a 401 from the provider.",
    parameters: { type: "object", properties: {} },
    run: async (_args, ctx) => {
      await ctx.connectionStale?.("github");
      return { marked: true };
    }
  });
  const skills = new SkillRegistry([]);
  const model = new TestModel();
  const agent = new Agent({ config, store, tools, provider: model, skills });
  const sent: { email: string; code: string }[] = [];
  const resetSent: { email: string; code: string }[] = [];
  const logs: string[] = [];
  const consoleDir = join(root, "console");
  await mkdir(consoleDir, { recursive: true });
  const consoleFiles = options.consoleFiles ?? { "index.html": "<h1>console</h1>" };
  for (const [name, content] of Object.entries(consoleFiles)) {
    await mkdir(dirname(join(consoleDir, name)), { recursive: true });
    await writeFile(join(consoleDir, name), content);
  }
  await options.seed?.(store, agent);
  const scheduler = new CapturingScheduler();
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: options.adapters ?? buildAdapters({}),
    scheduler: scheduler as unknown as Scheduler,
    consoleDir,
    log: (message) => logs.push(message),
    ...(options.mailMode === "default"
      ? {}
      : {
          sendVerificationCode: async (email: string, code: string) => {
            sent.push({ email, code });
          },
          sendPasswordResetCode: async (email: string, code: string) => {
            resetSent.push({ email, code });
          }
        }),
    github: {
      startDeviceFlow: async () => { throw new Error("unused"); },
      pollDeviceFlow: async () => { throw new Error("unused"); },
      verifyToken: async () => ({ login: "octo", scopes: ["repo"] })
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: "http://127.0.0.1:" + port,
    port,
    root,
    store,
    agent,
    model,
    server,
    scheduler,
    sent,
    resetSent,
    logs,
    async close() {
      await server.flushState().catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

const bearer = (token: string): Record<string, string> => ({
  authorization: "Bearer " + token
});
const jsonHeaders = (token: string): Record<string, string> => ({
  ...bearer(token),
  "content-type": "application/json"
});
const OPERATOR = "operator-key";

async function signUp(
  h: ServerHarness,
  email: string
): Promise<{ token: string; id: string; cookie: string }> {
  const register = await fetch(h.base + "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" })
  });
  assert.equal(register.status, 202);
  await register.text();
  const code = h.sent.at(-1)?.code ?? "";
  const verify = await fetch(h.base + "/v1/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code })
  });
  assert.equal(verify.status, 200);
  const body = (await verify.json()) as { token: string; account: { id: string } };
  const cookie = (verify.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { token: body.token, id: body.account.id, cookie };
}

/** Set a real password via the reset flow; returns a fresh login token. */
async function setPassword(h: ServerHarness, email: string, password: string): Promise<string> {
  const request = await fetch(h.base + "/v1/auth/password-reset/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email })
  });
  assert.equal(request.status, 200);
  await request.text();
  const code = h.resetSent.at(-1)?.code ?? "";
  const confirm = await fetch(h.base + "/v1/auth/password-reset/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code, password })
  });
  assert.equal(confirm.status, 200);
  await confirm.text();
  const login = await fetch(h.base + "/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  assert.equal(login.status, 200);
  return ((await login.json()) as { token: string }).token;
}

async function chat(
  h: ServerHarness,
  token: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: Json; text: string }> {
  const response = await fetch(h.base + "/v1/chat", {
    method: "POST",
    headers: { ...jsonHeaders(token), ...headers },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text) as Json; } catch { parsed = {}; }
  return { status: response.status, body: parsed, text };
}

/** One raw HTTP request over a socket; resolves with the raw response. */
function rawRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(payload));
    let data = "";
    socket.on("data", (chunk) => { data += chunk.toString("utf8"); });
    socket.on("error", () => resolve(data));
    socket.on("close", () => resolve(data));
    setTimeout(() => { socket.destroy(); resolve(data); }, 3000).unref();
  });
}

/* ------------------------------------------------------------------ */
/* Workspace harness                                                   */
/* ------------------------------------------------------------------ */

class MemStore {
  readonly tables = new Map<string, Map<string, any>>();
  listHook: ((table: string) => Promise<void>) | undefined;
  async init(): Promise<void> {}
  async put(table: string, value: any): Promise<any> {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = new Map();
      this.tables.set(table, rows);
    }
    rows.set(value.id, value);
    return value;
  }
  async get(table: string, id: string): Promise<any> {
    return this.tables.get(table)?.get(id);
  }
  async list(table: string): Promise<any[]> {
    await this.listHook?.(table);
    return [...(this.tables.get(table)?.values() ?? [])];
  }
  async remove(table: string, id: string): Promise<boolean> {
    return this.tables.get(table)?.delete(id) ?? false;
  }
  async compact(): Promise<number> { return 0; }
  async drop(table: string): Promise<void> { this.tables.delete(table); }
  async close(): Promise<void> {}
}

interface WsHarness {
  base: string;
  root: string;
  wsRoot: string;
  store: MemStore;
  api: WorkspaceApi;
  logs: string[];
  dirFor(who: string): string;
  close(): Promise<void>;
}

async function wsHarness(
  env: Record<string, string> = {},
  deps: Partial<WorkspaceDeps> = {}
): Promise<WsHarness> {
  const root = await mkdtemp(join(tmpdir(), "blud-cov100-ws-"));
  const wsRoot = join(root, "workspace");
  await mkdir(wsRoot, { recursive: true });
  const store = new MemStore();
  const logs: string[] = [];
  const api = new WorkspaceApi({
    store: store as unknown as Store,
    workspaceDirFor: (accountId) =>
      accountId ? join(wsRoot, "accounts", accountId) : wsRoot,
    env: {
      BLUD_MEMORY_SOFT_LIMIT_MB: "0",
      BLUD_WORKSPACE_FILE_MAX_BYTES: "4194304",
      ...env
    },
    log: (message) => logs.push(message),
    ...deps
  });
  const server: HttpServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const whoHeader = String(req.headers["x-who"] ?? "operator");
    const who =
      whoHeader === "operator"
        ? ({ kind: "operator" } as const)
        : whoHeader.startsWith("owner:")
          ? ({
              kind: "account",
              account: { id: whoHeader.slice(6), email: whoHeader.slice(6) + "@example.com" },
              owner: true
            } as const)
          : ({
              kind: "account",
              account: { id: whoHeader, email: whoHeader + "@example.com" }
            } as const);
    void api.handle(req, res, url, path, who).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unhandled" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    root,
    wsRoot,
    store,
    api,
    logs,
    dirFor: (who) => (who === "operator" ? wsRoot : join(wsRoot, "accounts", who)),
    async close() {
      api.shutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  };
}

interface WsResult {
  status: number;
  body: Json;
  text: string;
}

async function ws(
  h: WsHarness,
  method: string,
  path: string,
  options: { who?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<WsResult> {
  const response = await fetch(h.base + path, {
    method,
    headers: {
      "x-who": options.who ?? "acct1",
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {})
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  });
  const text = await response.text();
  let body: Json = {};
  try { body = JSON.parse(text) as Json; } catch { body = {}; }
  return { status: response.status, body, text };
}

/** Run `run` with process.env jail knobs set, restoring them after. */
async function withJailEnv<T>(
  values: Record<string, string | undefined>,
  run: () => Promise<T>
): Promise<T> {
  const names = ["BLUD_JAIL", "BLUD_ALLOW_UNJAILED", "NODE_ENV"] as const;
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetJailProbeForTests();
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetJailProbeForTests();
  }
}

function hostGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd },
      (error, stdout, stderr) => {
        if (error) reject(new Error("git " + args.join(" ") + ": " + stderr));
        else resolve(stdout);
      }
    );
  });
}

/* ------------------------------------------------------------------ */
/* Fake SMTP server with STARTTLS upgrade                              */
/* ------------------------------------------------------------------ */

interface CapturedMail {
  subject: string;
  to: string;
  text: string;
}

interface FakeSmtp {
  port: number;
  mails: CapturedMail[];
  close(): Promise<void>;
}

async function startFakeSmtp(tls: { key: string; cert: string }): Promise<FakeSmtp> {
  const mails: CapturedMail[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = "";
    let inData = false;
    let dataLines: string[] = [];
    let authStep = 0;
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
            dataLines.push(line);
            continue;
          }
          if (inData) {
            inData = false;
            const blank = dataLines.indexOf("");
            const headers = dataLines.slice(0, blank === -1 ? undefined : blank);
            const encoded = dataLines.slice(blank + 1).join("");
            mails.push({
              subject: headers.find((row) => row.startsWith("Subject:"))?.slice(8).trim() ?? "",
              to: headers.find((row) => row.startsWith("To:"))?.slice(3).trim() ?? "",
              text: Buffer.from(encoded, "base64").toString("utf8")
            });
            dataLines = [];
            stream.write("250 queued\r\n");
            continue;
          }
          if (line.startsWith("EHLO")) {
            stream.write(
              authStep === 0
                ? "250-fake.example greets blud.local\r\n250 STARTTLS\r\n"
                : "250 fake.example\r\n"
            );
          } else if (line === "STARTTLS") {
            stream.write("220 ready to start TLS\r\n");
            authStep = 1;
            const secure = new TLSSocket(stream as Socket, {
              isServer: true,
              secureContext: createSecureContext(tls)
            });
            sockets.add(secure as unknown as Socket);
            attach(secure);
            return;
          } else if (line === "AUTH LOGIN") {
            authStep = 2;
            stream.write("334 VXNlcm5hbWU6\r\n");
          } else if (authStep === 2) {
            authStep = 3;
            stream.write("334 UGFzc3dvcmQ6\r\n");
          } else if (authStep === 3) {
            authStep = 4;
            stream.write("235 authenticated\r\n");
          } else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) {
            stream.write("250 ok\r\n");
          } else if (line === "DATA") {
            inData = true;
            stream.write("354 end with . on its own line\r\n");
          } else if (line === "QUIT") {
            stream.write("221 bye\r\n");
          } else {
            stream.write("502 command not implemented\r\n");
          }
        }
      });
    };
    attach(socket);
    socket.write("220 fake ESMTP\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    mails,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/* ------------------------------------------------------------------ */
/* Cron runner caps + tool-quota estimate                              */
/* ------------------------------------------------------------------ */

test("cron runner: daily cap, budget, and turn-gate queueing", async () => {
  const store = new MemStore();
  const logs: string[] = [];
  let runs = 0;
  const fakeAgent = {
    async createSession() {
      return { id: "sess_cron" };
    },
    async run(
      _sessionId: string,
      _prompt: string,
      emit: (event: Json) => void
    ): Promise<Json[]> {
      runs += 1;
      emit({ type: "message", message: { role: "assistant", content: "done" } });
      return [];
    }
  };
  const today = new Date().toISOString().slice(0, 10);
  const job = (overrides: Partial<JobRecord>): JobRecord => ({
    id: "job_x",
    name: "digest",
    expression: "0 8 * * *",
    prompt: "summarize",
    enabled: true,
    createdAt: new Date().toISOString(),
    ...overrides
  });
  const deps = {
    store: store as unknown as Store,
    agent: fakeAgent as never,
    log: (message: string) => logs.push(message)
  };

  // Daily run cap: a non-reminder job at the cap is skipped silently.
  await store.put(JOBS, job({ id: "job_capped", runDay: today, runsToday: 5 }));
  await runCronJob({ ...deps, maxRunsPerDay: 5 }, "job_capped");
  assert.equal(runs, 0);
  assert.ok(logs.some((line) => line.includes("daily run cap (5) reached")));

  // Reminders bypass the daily cap but not the per-account budget.
  await store.put(
    JOBS,
    job({ id: "job_reminder", kind: "reminder", runDay: today, runsToday: 99 })
  );
  await runCronJob(
    { ...deps, maxRunsPerDay: 5, budget: () => false },
    "job_reminder"
  );
  assert.equal(runs, 0);
  assert.ok(logs.some((line) => line.includes("per-account daily budget exhausted")));

  // A full turn gate queues the run briefly instead of skipping it;
  // only a gate still full after the wait refuses loudly.
  const gate = new TurnGate(1, 1);
  const held = gate.acquire("operator");
  assert.ok(held);
  await store.put(JOBS, job({ id: "job_gated" }));
  await assert.rejects(
    runCronJob({ ...deps, turnGate: gate, gateWaitMs: 10 }, "job_gated"),
    /turn gate full/
  );
  assert.ok(logs.some((line) => line.includes("skipped: turn gate full")));
  assert.equal(runs, 0);
  const queued = runCronJob({ ...deps, turnGate: gate, gateWaitMs: 5_000 }, "job_gated");
  held();
  await queued;
  assert.equal(runs, 1, "queued run proceeds once the gate frees");
});

test("tool quota wrapper: unserializable args estimate as zero, not a crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-cov100-quota-"));
  try {
    const tools = new ToolRegistry();
    tools.register({
      name: "fs_write",
      description: "write",
      parameters: { type: "object", properties: {} },
      run: async () => ({ wrote: true })
    });
    wrapToolsWithWorkspaceQuota(tools, { BLUD_WORKSPACE_QUOTA_BYTES: "100000" });
    const circular: Record<string, unknown> = { path: "a.txt" };
    circular.self = circular;
    const ctx = { workspaceDir: root, accountId: "acct" } as never;
    assert.deepEqual(await tools.call("fs_write", circular, ctx), { wrote: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Image proxy: the real fetcher against a local TLS origin            */
/* ------------------------------------------------------------------ */

test("image proxy fetcher: pinning, redirects, caps, retry, timeout", async (t) => {
  const fixture = await loadTlsFixture();
  if (!fixture) return t.skip("openssl unavailable");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const origin = createHttpsServer({ key: fixture.key, cert: fixture.cert }, (req, res) => {
    const path = req.url ?? "/";
    if (path === "/pic.png") {
      res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
      res.end(png);
    } else if (path === "/redir") {
      res.writeHead(302, { location: "/pic.png" });
      res.end();
    } else if (path === "/loop") {
      res.writeHead(302, { location: "/loop" });
      res.end();
    } else if (path === "/badredir") {
      res.writeHead(302, { location: "https://exa mple.com/x.png" });
      res.end();
    } else if (path === "/private-redir") {
      res.writeHead(302, { location: "https://127.0.0.1/pic.png" });
      res.end();
    } else if (path === "/missing") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("nope");
    } else if (path === "/notimage") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>hi</p>");
    } else if (path === "/empty") {
      res.writeHead(200, { "content-type": "image/png", "content-length": 0 });
      res.end();
    } else if (path === "/declared-big") {
      res.writeHead(200, {
        "content-type": "image/png",
        "content-length": 10 * 1024 * 1024 + 1
      });
      res.write(png);
      // Never finish: the client must refuse on the declared length.
    } else if (path === "/stream-big") {
      res.writeHead(200, { "content-type": "image/png" });
      res.write(Buffer.alloc(6 * 1024 * 1024, 1));
      res.end(Buffer.alloc(6 * 1024 * 1024, 2));
    } else if (path === "/slow") {
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(png);
        }
      }, 400).unref();
    } else if (path === "/cut") {
      res.writeHead(200, { "content-type": "image/png", "content-length": 100 });
      res.write(png);
      res.socket?.destroy();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  origin.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const originPort = (origin.address() as AddressInfo).port;
  // A definitely-closed port for connection-refused dials.
  const closedPort = await new Promise<number>((resolve) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });

  const PUBLIC = { address: "93.184.216.34", family: 4 };
  let lookupMode: "public" | "two" | "blocked" | "empty" | "fail" = "public";
  const lookup = async (): Promise<{ address: string; family: number }[]> => {
    if (lookupMode === "fail") throw new Error("ENOTFOUND");
    if (lookupMode === "blocked") return [{ address: "127.0.0.1", family: 4 }];
    if (lookupMode === "empty") return [];
    if (lookupMode === "two") return [PUBLIC, { address: "93.184.216.35", family: 4 }];
    return [PUBLIC];
  };

  // The request seam dials the local origin; the pinned lookup the
  // fetcher installed is probed in both shapes Node may call it with,
  // so the pinning contract itself is asserted, not assumed.
  let dialMode: "origin" | "refuse-first" | "bad-cert" = "origin";
  let dials = 0;
  const pinnedSeen: unknown[] = [];
  const request = ((options: any, callback: any) => {
    dials += 1;
    const lookupFn = options.lookup as (
      host: string,
      opts: unknown,
      cb: (err: Error | null, address?: unknown, family?: number) => void
    ) => void;
    lookupFn(options.hostname, { all: true }, (_err, addresses) => {
      pinnedSeen.push(addresses);
    });
    lookupFn(options.hostname, {}, (_err, address, family) => {
      pinnedSeen.push({ address, family });
    });
    const refuse = dialMode === "refuse-first" && dials === 1;
    return httpsRequest(
      {
        hostname: "127.0.0.1",
        port: refuse ? closedPort : originPort,
        path: options.path,
        method: "GET",
        headers: options.headers,
        signal: options.signal,
        agent: false,
        ca: fixture.cert,
        servername: dialMode === "bad-cert" ? "wrong.example.test" : "localhost",
        rejectUnauthorized: true
      },
      callback
    );
  }) as never;

  const deps = { lookup, request };
  const fetchImage = (path: string, extra: { timeoutMs?: number } = {}) =>
    fetchProxiedImage("https://images.example.test" + path, { ...deps, ...extra });
  const rejectsWith = async (
    promise: Promise<unknown>,
    status: number,
    pattern: RegExp
  ): Promise<void> => {
    await assert.rejects(
      promise,
      (error: unknown) =>
        error instanceof ImageProxyError && error.status === status && pattern.test(error.message)
    );
  };

  try {
    // Happy path + pinning: the validated public address is what the
    // lookup hands back, in both call shapes.
    const image = await fetchImage("/pic.png");
    assert.equal(image.contentType, "image/png");
    assert.deepEqual(image.body, png);
    assert.deepEqual(pinnedSeen[0], [PUBLIC]);
    assert.deepEqual(pinnedSeen[1], { address: PUBLIC.address, family: 4 });

    // Public IP literal: no DNS, still fetched through the same hop.
    const literal = await fetchProxiedImage("https://93.184.216.34/pic.png", deps);
    assert.deepEqual(literal.body, png);

    // Redirects are followed and re-validated per hop.
    assert.deepEqual((await fetchImage("/redir")).body, png);
    await rejectsWith(fetchImage("/loop"), 502, /redirected too many times/);
    await rejectsWith(fetchImage("/badredir"), 502, /redirect was invalid/);
    await rejectsWith(fetchImage("/private-redir"), 400, /image host must be public/);

    // Status / type / emptiness / size caps.
    await rejectsWith(fetchImage("/missing"), 502, /image host answered 404/);
    await rejectsWith(fetchImage("/notimage"), 502, /not an image \(text\/html\)/);
    await rejectsWith(fetchImage("/empty"), 502, /image was empty/);
    await rejectsWith(fetchImage("/declared-big"), 502, /larger than the 10MB/);
    await rejectsWith(fetchImage("/stream-big"), 502, /larger than the 10MB/);
    await rejectsWith(fetchImage("/cut", { timeoutMs: 3000 }), 502, /could not be fetched|timed out/);

    // Resolution failures never dial.
    lookupMode = "fail";
    await rejectsWith(fetchImage("/pic.png"), 502, /could not be resolved/);
    lookupMode = "blocked";
    await rejectsWith(fetchImage("/pic.png"), 400, /image host must be public/);
    lookupMode = "empty";
    await rejectsWith(fetchImage("/pic.png"), 400, /image host must be public/);
    lookupMode = "public";

    // A refused first address falls through to the next validated one.
    lookupMode = "two";
    dialMode = "refuse-first";
    dials = 0;
    assert.deepEqual((await fetchImage("/pic.png")).body, png);
    assert.equal(dials, 2, "second pinned address dialed after refusal");
    lookupMode = "public";
    dialMode = "origin";

    // Certificate failures are final: no retry across addresses.
    dialMode = "bad-cert";
    dials = 0;
    await rejectsWith(fetchImage("/pic.png"), 502, /could not be fetched/);
    assert.equal(dials, 1);
    dialMode = "origin";

    // The whole fetch is time-boxed.
    await rejectsWith(fetchImage("/slow", { timeoutMs: 100 }), 502, /timed out/);
  } finally {
    origin.closeAllConnections();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
  }
});

/* ------------------------------------------------------------------ */
/* Static console, deep health, raw-socket edges                       */
/* ------------------------------------------------------------------ */

test("server: static subdirs, etag 304, HSTS, bad URL, clientError, deep health", async () => {
  const modelOrigin = createHttpServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => modelOrigin.listen(0, "127.0.0.1", resolve));
  const modelPort = (modelOrigin.address() as AddressInfo).port;
  const h = await serverHarness({
    env: {
      BLUD_MODEL_PROVIDER: "openai",
      BLUD_MODEL_BASE_URL: "http://127.0.0.1:" + modelPort + "/v1"
    },
    consoleFiles: {
      "index.html": "<h1>console</h1>",
      "assets/app.js": "console.log('nested')"
    }
  });
  try {
    // Nested console assets are walked and served.
    const nested = await fetch(h.base + "/assets/app.js");
    assert.equal(nested.status, 200);
    assert.match(await nested.text(), /nested/);
    const etag = nested.headers.get("etag");
    assert.ok(etag);

    // If-None-Match revalidation answers 304 with no body.
    const fresh = await fetch(h.base + "/assets/app.js", {
      headers: { "if-none-match": etag }
    });
    assert.equal(fresh.status, 304);
    assert.equal(await fresh.text(), "");

    // HSTS only when the forwarded proto says https.
    const secure = await fetch(h.base + "/assets/app.js", {
      headers: { "x-forwarded-proto": "https" }
    });
    assert.match(secure.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
    await secure.text();
    const plain = await fetch(h.base + "/assets/app.js");
    assert.equal(plain.headers.get("strict-transport-security"), null);
    await plain.text();

    // Malformed percent-encoding falls through to 404, not a 500.
    assert.equal((await fetch(h.base + "/%E0%A4%A")).status, 404);

    // Deep health probes the real model endpoint shape.
    const deep = await fetch(h.base + "/healthz?deep=1", { headers: bearer(OPERATOR) });
    assert.equal(deep.status, 200);
    const deepBody = (await deep.json()) as Json;
    assert.equal(deepBody.checks.model.ok, true);
    assert.match(deepBody.checks.model.detail, /model endpoint answered 200/);

    // Unparseable request URL is a clean 400 from the handler...
    const badUrl = await rawRequest(
      h.port,
      "GET http://[::1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
    );
    assert.match(badUrl, /400/);
    assert.match(badUrl, /bad request URL/);
    // ...and a malformed request line is answered by clientError.
    const garbage = await rawRequest(h.port, "GARBAGE\r\n\r\n");
    assert.match(garbage, /^HTTP\/1\.1 400 Bad Request/);
  } finally {
    await h.close();
    modelOrigin.closeAllConnections();
    await new Promise<void>((resolve) => modelOrigin.close(() => resolve()));
  }
});

/* ------------------------------------------------------------------ */
/* Account routes: sharing notice, github delete, projects, todos,    */
/* attachments, connection-stale wiring, cron delivery variants       */
/* ------------------------------------------------------------------ */

test("server: sharing notice, projects, todos, attachments, stale marking, delivery", async () => {
  const h = await serverHarness({
    env: {
      BLUD_SMTP_HOST: "localhost",
      BLUD_SMTP_PORT: "9",
      BLUD_SMTP_FROM: "blud <sender@example.com>"
    }
  });
  try {
    const account = await signUp(h, "routes@example.com");

    // Sharing notice: operator principal has no account (401 from the
    // route itself); the account marks it seen.
    const opNotice = await fetch(h.base + "/v1/account/sharing/notice", {
      method: "POST",
      headers: bearer(OPERATOR)
    });
    assert.equal(opNotice.status, 401);
    await opNotice.text();
    const notice = await fetch(h.base + "/v1/account/sharing/notice", {
      method: "POST",
      headers: bearer(account.token)
    });
    assert.equal(notice.status, 200);
    assert.deepEqual(await notice.json(), { sharing: false, noticeRequired: false });

    // Cookie-authenticated mutation with a garbage Origin is blocked
    // (the CSRF check fails closed on an unparseable origin).
    const csrf = await fetch(h.base + "/v1/projects", {
      method: "POST",
      headers: {
        cookie: account.cookie,
        origin: "not a url",
        "content-type": "application/json"
      },
      body: JSON.stringify({ name: "csrf" })
    });
    assert.equal(csrf.status, 403);
    await csrf.text();

    // Projects: name required, instructions default, list is scoped.
    const noName = await fetch(h.base + "/v1/projects", {
      method: "POST",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ instructions: "x" })
    });
    assert.equal(noName.status, 400);
    assert.match(((await noName.json()) as Json).error, /name is required/);
    const created = await fetch(h.base + "/v1/projects", {
      method: "POST",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ name: "alpha" })
    });
    assert.equal(created.status, 201);
    const project = ((await created.json()) as Json).project as Json;
    assert.equal(project.instructions, "");
    const listed = await fetch(h.base + "/v1/projects", { headers: bearer(account.token) });
    assert.equal(listed.status, 200);
    assert.deepEqual(
      (((await listed.json()) as Json).projects as Json[]).map((row) => row.name),
      ["alpha"]
    );

    // Todos sort open-first, then by due date.
    for (const row of [
      { id: "todo_done", accountId: account.id, title: "done", status: "done", due: "2026-01-01" },
      { id: "todo_late", accountId: account.id, title: "late", status: "open", due: "2026-03-01" },
      { id: "todo_soon", accountId: account.id, title: "soon", status: "open", due: "2026-02-01" },
      { id: "todo_nodue", accountId: account.id, title: "nodue", status: "open" }
    ]) {
      await h.store.put("todos", row);
    }
    const todos = await fetch(h.base + "/v1/personal/todos", {
      headers: bearer(account.token)
    });
    assert.equal(todos.status, 200);
    assert.deepEqual(
      (((await todos.json()) as Json).todos as Json[]).map((row) => row.id),
      ["todo_soon", "todo_late", "todo_nodue", "todo_done"]
    );

    // Attachments: caps and resolution, seeded as stored uploads.
    const workspace = h.agent.workspaceDirFor(account.id);
    await mkdir(join(workspace, "uploads"), { recursive: true });
    await writeFile(join(workspace, "uploads", "pic.png"), Buffer.from([1, 2, 3, 4]));
    const upload = async (row: Json): Promise<void> => {
      await h.store.put("uploads", {
        accountId: account.id,
        mime: "image/png",
        kind: "image",
        path: "uploads/pic.png",
        createdAt: new Date().toISOString(),
        ...row
      } as unknown as { id: string } & Json);
    };
    await upload({ id: "up_small", name: "pic.png", size: 4 });
    await upload({ id: "up_huge", name: "huge.png", size: 2_300_000 });
    await upload({ id: "up_a", name: "a.png", size: 2_200_000 });
    await upload({ id: "up_b", name: "b.png", size: 2_200_000 });
    await upload({ id: "up_c", name: "c.png", size: 200_000 });
    await upload({ id: "up_missing", name: "gone.png", size: 4, path: "uploads/gone.png" });
    await h.store.put("uploads", {
      id: "up_pdf",
      accountId: account.id,
      name: "scan.pdf",
      mime: "application/pdf",
      size: 100,
      kind: "pdf",
      path: "uploads/scan.pdf",
      createdAt: new Date().toISOString(),
      extracted: false
    });
    await h.store.put("uploads", {
      id: "up_notes",
      accountId: account.id,
      name: "notes.txt",
      mime: "text/plain",
      size: 60_010,
      kind: "text",
      path: "uploads/notes.txt",
      createdAt: new Date().toISOString(),
      text: "n".repeat(100_010)
    });
    await h.store.put("uploads", {
      id: "up_pdftext",
      accountId: account.id,
      name: "report.pdf",
      mime: "application/pdf",
      size: 100,
      kind: "pdf",
      path: "uploads/report.pdf",
      createdAt: new Date().toISOString(),
      text: "quarterly numbers",
      extracted: true
    });

    const tooMany = await chat(h, account.token, {
      text: "hi",
      attachmentIds: Array.from({ length: 17 }, (_, i) => "up_small_" + i)
    });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.body.error, /at most 16 upload ids/);
    const tooBig = await chat(h, account.token, { text: "hi", attachmentIds: ["up_huge"] });
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.body.error, /too large to send to the model/);
    const totalBig = await chat(h, account.token, {
      text: "hi",
      attachmentIds: ["up_a", "up_b", "up_c"]
    });
    assert.equal(totalBig.status, 413);
    assert.match(totalBig.body.error, /too large in total/);
    const missing = await chat(h, account.token, { text: "hi", attachmentIds: ["up_missing"] });
    assert.equal(missing.status, 404);

    // A real image rides as a dataUrl; an unextracted PDF is flagged.
    const withImage = await chat(h, account.token, {
      text: "look",
      attachmentIds: ["up_small", "up_pdf", "up_notes", "up_pdftext"]
    });
    assert.equal(withImage.status, 200, withImage.text);
    const sessionRes = await fetch(h.base + "/v1/sessions/" + withImage.body.sessionId, {
      headers: bearer(account.token)
    });
    const session = ((await sessionRes.json()) as Json).session as Json;
    const userMessage = (session.messages as Json[]).find((row) => row.role === "user");
    const attachments = userMessage?.attachments as Json[];
    assert.match(String(attachments[0]?.dataUrl), /^data:image\/png;base64,/);
    // The unextracted PDF rides as a file attachment with no text
    // (the extracted flag itself is agent-option metadata).
    assert.equal(attachments[1]?.kind, "file");
    assert.equal(attachments[1]?.text, undefined);
    // Stored text rides along, capped with an honest truncation mark;
    // an extracted PDF's text rides as a file attachment.
    assert.match(String(attachments[2]?.text), /\[truncated\]$/);
    assert.equal(attachments[3]?.text, "quarterly numbers");

    // Sharing on + a shares file that cannot be appended: the turn
    // still answers, the failure lands in the operator log.
    const sharing = await fetch(h.base + "/v1/account/sharing", {
      method: "PUT",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ sharing: true })
    });
    assert.equal(sharing.status, 200);
    await sharing.text();
    await mkdir(join(h.root, "training", "shares.jsonl"), { recursive: true });
    const shared = await chat(h, account.token, { text: "share this" });
    assert.equal(shared.status, 200);
    assert.ok(h.logs.some((line) => line.includes("could not write shared turn")));

    // Connection-stale wiring, chat path: a tool reporting a dead
    // github token marks the stored connection stale.
    const connect = await fetch(h.base + "/v1/connections/github/token", {
      method: "POST",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ token: "ghp_test" })
    });
    assert.equal(connect.status, 200);
    await connect.text();
    const githubStatus = async (): Promise<Json> => {
      const res = await fetch(h.base + "/v1/connections", {
        headers: bearer(account.token)
      });
      const providers = ((await res.json()) as Json).providers as Json[];
      return providers.find((row) => row.provider === "github") as Json;
    };
    assert.equal((await githubStatus()).stale, false);
    h.model.mode = "tool";
    const probeChat = await chat(h, account.token, { text: "stale-probe" });
    assert.equal(probeChat.status, 200, probeChat.text);
    assert.equal((await githubStatus()).stale, true, "chat turn marked the connection stale");

    // Reconnect clears stale; the cron path marks it again, and the
    // result delivery attempts mail (SMTP port 9 refuses: logged).
    const reconnect = await fetch(h.base + "/v1/connections/github/token", {
      method: "POST",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ token: "ghp_test2" })
    });
    assert.equal(reconnect.status, 200);
    await reconnect.text();
    assert.equal((await githubStatus()).stale, false);
    const jobRes = await fetch(h.base + "/v1/jobs", {
      method: "POST",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ name: "probe", expression: "0 8 * * *", prompt: "stale-probe" })
    });
    assert.equal(jobRes.status, 201);
    const jobId = (((await jobRes.json()) as Json).job as Json).id as string;
    await h.scheduler.fire(jobId);
    assert.equal((await githubStatus()).stale, true, "cron turn marked the connection stale");
    assert.ok(
      h.logs.some((line) => line.includes("cron result delivery failed for probe")),
      "delivery mail was attempted and its failure logged"
    );
    h.model.mode = "echo";

    // Operator job: delivery is a no-op (no account to notify).
    const opJobRes = await fetch(h.base + "/v1/jobs", {
      method: "POST",
      headers: jsonHeaders(OPERATOR),
      body: JSON.stringify({ name: "opjob", expression: "0 8 * * *", prompt: "hello" })
    });
    assert.equal(opJobRes.status, 201);
    const opJobId = (((await opJobRes.json()) as Json).job as Json).id as string;
    await h.scheduler.fire(opJobId);

    // Job whose owner vanished: delivery stops before any mail.
    const ghostJobRes = await fetch(h.base + "/v1/jobs", {
      method: "POST",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ name: "ghost", expression: "0 8 * * *", prompt: "hello" })
    });
    const ghostJob = (((await ghostJobRes.json()) as Json).job as Json);
    await h.store.put(JOBS, { ...ghostJob, accountId: "acct_ghost" } as unknown as { id: string } & Json);
    const logsBefore = h.logs.length;
    await h.scheduler.fire(ghostJob.id as string);
    assert.ok(
      !h.logs.slice(logsBefore).some((line) => line.includes("delivery failed")),
      "ghost owner: no mail attempted"
    );

    // GitHub disconnect: operator has no account; the account's
    // connection is removed exactly once.
    const opDelete = await fetch(h.base + "/v1/connections/github", {
      method: "DELETE",
      headers: bearer(OPERATOR)
    });
    assert.equal(opDelete.status, 401);
    await opDelete.text();
    const removed = await fetch(h.base + "/v1/connections/github", {
      method: "DELETE",
      headers: bearer(account.token)
    });
    assert.deepEqual(await removed.json(), { removed: true });
    const removedAgain = await fetch(h.base + "/v1/connections/github", {
      method: "DELETE",
      headers: bearer(account.token)
    });
    assert.deepEqual(await removedAgain.json(), { removed: false });
  } finally {
    await h.close();
  }

  // Account job with no SMTP configured: push-only delivery, no throw.
  const noMail = await serverHarness();
  try {
    const account = await signUp(noMail, "nomail@example.com");
    const jobRes = await fetch(noMail.base + "/v1/jobs", {
      method: "POST",
      headers: jsonHeaders(account.token),
      body: JSON.stringify({ name: "quiet", expression: "0 8 * * *", prompt: "hello" })
    });
    const jobId = (((await jobRes.json()) as Json).job as Json).id as string;
    await noMail.scheduler.fire(jobId);
    assert.ok(
      !noMail.logs.some((line) => line.includes("delivery failed")),
      "no mail configured: delivery completes without email"
    );
  } finally {
    await noMail.close();
  }
});

/* ------------------------------------------------------------------ */
/* Chat admission, idempotency, rerun, SSE heartbeats                  */
/* ------------------------------------------------------------------ */

test("server: per-IP chat limit, idempotency forget/delta-coalesce, session purge", async () => {
  const limited = await serverHarness({
    env: { BLUD_RATE_CHAT_PER_MINUTE: "100", BLUD_RATE_CHAT_IP_PER_MINUTE: "1" }
  });
  try {
    const first = await chat(limited, OPERATOR, { text: "one" });
    assert.equal(first.status, 200);
    const second = await chat(limited, OPERATOR, { text: "two" });
    assert.equal(second.status, 429);
    assert.match(second.body.error, /too many messages/);
  } finally {
    await limited.close();
  }

  const h = await serverHarness();
  try {
    const account = await signUp(h, "idem@example.com");
    const created = await chat(h, account.token, { text: "seed" });
    const sessionId = created.body.sessionId as string;
    const sendMessage = (
      key: string,
      headers: Record<string, string> = {}
    ): Promise<Response> =>
      fetch(h.base + "/v1/sessions/" + sessionId + "/messages", {
        method: "POST",
        headers: { ...jsonHeaders(account.token), "idempotency-key": key, ...headers },
        body: JSON.stringify({ text: "run once" })
      });

    // A failed turn forgets its key: the retry runs instead of
    // replaying the failure or answering 409.
    h.model.mode = "throw";
    const failed = await sendMessage("fail-key");
    assert.equal(failed.status, 200);
    assert.match(await failed.text(), /"type":"error"/);
    h.model.mode = "echo";
    const retried = await sendMessage("fail-key");
    assert.equal(retried.status, 200);
    assert.match(await retried.text(), /blud echo: run once/);

    // Streaming deltas coalesce in the stored replay: only the
    // latest cumulative delta is kept.
    h.model.mode = "stream";
    const streamed = await sendMessage("stream-key", { accept: "text/event-stream" });
    const streamedText = await streamed.text();
    assert.equal((streamedText.match(/event: delta/g) ?? []).length, 2);
    h.model.mode = "echo";
    const replay = await sendMessage("stream-key", { accept: "text/event-stream" });
    const replayText = await replay.text();
    assert.equal((replayText.match(/event: delta/g) ?? []).length, 1, "replay keeps one delta");
    assert.match(replayText, /Hello/);

    // Deleting the session purges its stored idempotency responses.
    const idemRows = async (): Promise<Json[]> =>
      (await h.store.list(RUNTIME_STATE_TABLE)).filter(
        (row: Json) => row.kind === "idempotency"
      ) as Json[];
    assert.ok((await idemRows()).length >= 2);
    const deleted = await fetch(h.base + "/v1/sessions/" + sessionId, {
      method: "DELETE",
      headers: bearer(account.token)
    });
    assert.equal(deleted.status, 200);
    await deleted.text();
    await h.server.flushState();
    assert.deepEqual(await idemRows(), [], "idempotency bodies purged with the session");
  } finally {
    await h.close();
  }
});

test("server: rerun restores on failure; stream failures present once", async () => {
  const h = await serverHarness();
  try {
    const account = await signUp(h, "rerun@example.com");
    const created = await chat(h, account.token, { text: "original question" });
    const sessionId = created.body.sessionId as string;
    const regenerate = (headers: Record<string, string> = {}): Promise<Response> =>
      fetch(h.base + "/v1/sessions/" + sessionId + "/regenerate", {
        method: "POST",
        headers: { ...bearer(account.token), ...headers }
      });
    const transcript = async (): Promise<string[]> => {
      const res = await fetch(h.base + "/v1/sessions/" + sessionId, {
        headers: bearer(account.token)
      });
      const session = ((await res.json()) as Json).session as Json;
      return (session.messages as Json[]).map((row) => String(row.content));
    };
    assert.deepEqual(await transcript(), [
      "original question",
      "blud echo: original question"
    ]);

    // Provider failure on regenerate: the original answer survives.
    h.model.mode = "throw";
    const failed = await regenerate();
    assert.equal(failed.status, 200);
    assert.match(await failed.text(), /"type":"error"/);
    assert.deepEqual(
      await transcript(),
      ["original question", "blud echo: original question"],
      "failed rerun restored the original transcript"
    );
    h.model.mode = "echo";

    // A throw around the agent mid-stream (transport-level failure):
    // before any final reply it is one error frame; after a final
    // reply it is a plain done, never an error card on the answer.
    const originalRun = h.agent.run.bind(h.agent);
    h.agent.run = (async (
      _id: string,
      _text: string,
      _emit: (event: Json) => void
    ): Promise<Json[]> => {
      throw new Error("transport exploded");
    }) as never;
    const streamFailed = await regenerate({ accept: "text/event-stream" });
    const streamFailedText = await streamFailed.text();
    assert.match(streamFailedText, /event: error/);
    assert.match(streamFailedText, /turn_failed/);
    assert.ok(h.logs.some((line) => line.includes("rerun stream failed")));

    h.agent.run = (async (
      id: string,
      _text: string,
      emit: (event: Json) => void
    ): Promise<Json[]> => {
      emit({
        type: "message",
        sessionId: id,
        message: { role: "assistant", content: "final answer" }
      });
      throw new Error("bookkeeping exploded");
    }) as never;
    const streamDone = await regenerate({ accept: "text/event-stream" });
    const streamDoneText = await streamDone.text();
    assert.match(streamDoneText, /final answer/);
    assert.match(streamDoneText, /event: done/);
    assert.doesNotMatch(streamDoneText, /event: error/);
    h.agent.run = originalRun;
  } finally {
    await h.close();
  }
});

test("server: SSE heartbeats keep slow rerun/message/chat streams alive", async () => {
  const h = await serverHarness();
  try {
    const account = await signUp(h, "slow@example.com");
    const first = await chat(h, account.token, { text: "seed one" });
    const second = await chat(h, account.token, { text: "seed two" });
    h.model.mode = "slow";
    const sseHeaders = { accept: "text/event-stream" };
    const [rerun, message, oneShot] = await Promise.all([
      fetch(h.base + "/v1/sessions/" + first.body.sessionId + "/regenerate", {
        method: "POST",
        headers: { ...bearer(account.token), ...sseHeaders }
      }).then((res) => res.text()),
      fetch(h.base + "/v1/sessions/" + second.body.sessionId + "/messages", {
        method: "POST",
        headers: { ...jsonHeaders(account.token), ...sseHeaders },
        body: JSON.stringify({ text: "slow message" })
      }).then((res) => res.text()),
      fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: { ...jsonHeaders(OPERATOR), ...sseHeaders },
        body: JSON.stringify({ text: "slow chat" })
      }).then((res) => res.text())
    ]);
    for (const [label, text] of [
      ["rerun", rerun],
      ["message", message],
      ["chat", oneShot]
    ] as const) {
      assert.match(text, /:ping/, label + " stream heartbeat");
      assert.match(text, /event: done/, label + " stream completed");
    }
  } finally {
    h.model.mode = "echo";
    await h.close();
  }
});

/* ------------------------------------------------------------------ */
/* Idempotency persistence: prune cap + in-memory expiry               */
/* ------------------------------------------------------------------ */

test("server: persisted idempotency prunes to 1000 on load; expired key reruns", async () => {
  const pruned = await serverHarness({
    seed: async (store) => {
      const now = Date.now();
      for (let i = 0; i < 1005; i += 1) {
        await store.put(RUNTIME_STATE_TABLE, {
          id: "idempotency:seed" + i,
          kind: "idempotency",
          state: "done",
          at: now - 100_000 + i,
          sessionId: "sess_seed",
          expiresAt: now + 60_000
        });
      }
    }
  });
  try {
    await pruned.server.ready();
    await pruned.server.flushState();
    const rows = (await pruned.store.list(RUNTIME_STATE_TABLE)).filter(
      (row: Json) => row.kind === "idempotency"
    );
    assert.equal(rows.length, 1000, "oldest stored responses pruned on load");
  } finally {
    await pruned.close();
  }

  // A done record that expires while the server is up is forgotten
  // on next use, so the same key runs a fresh turn.
  let sessionId = "";
  const expiring = await serverHarness({
    seed: async (store, agent) => {
      const session = await agent.createSession("api", undefined, [], undefined);
      sessionId = session.id;
      const at = Date.now() - 24 * 60 * 60 * 1000 + 1500;
      await store.put(RUNTIME_STATE_TABLE, {
        id: stateKeyId("idempotency", "operator:" + sessionId + ":expiring-key"),
        kind: "idempotency",
        state: "done",
        at,
        sessionId,
        principalKey: "operator",
        status: 200,
        events: [],
        expiresAt: at + 24 * 60 * 60 * 1000
      });
    }
  });
  try {
    await expiring.server.ready();
    await sleep(1700);
    const response = await fetch(
      expiring.base + "/v1/sessions/" + sessionId + "/messages",
      {
        method: "POST",
        headers: { ...jsonHeaders(OPERATOR), "idempotency-key": "expiring-key" },
        body: JSON.stringify({ text: "fresh run" })
      }
    );
    assert.equal(response.status, 200);
    assert.match(await response.text(), /blud echo: fresh run/);
  } finally {
    await expiring.close();
  }
});

/* ------------------------------------------------------------------ */
/* Trust proxy + channel webhook failure                               */
/* ------------------------------------------------------------------ */

test("server: trust-proxy client IP + webhook URL; channel failure notice", async () => {
  const verifyUrls: string[] = [];
  const sendAttempts: string[] = [];
  const adapter: ChannelAdapter = {
    id: "slack",
    verify: async (_headers, _raw, url) => {
      verifyUrls.push(url);
    },
    parse: async (): Promise<InboundMessage[]> => [
      {
        channel: "slack",
        externalId: "C1",
        replyTo: "C1",
        userId: "U1",
        text: "hello channel",
        dedupeId: "Ev-cov100"
      }
    ],
    send: async (_replyTo, text) => {
      sendAttempts.push(text);
      throw new Error("provider send down");
    }
  };
  const h = await serverHarness({
    env: { BLUD_TRUST_PROXY: "1", BLUD_RATE_REGISTER_PER_HOUR: "1" },
    adapters: new Map([["slack", adapter]])
  });
  try {
    // Per-IP register budget keys on the forwarded client IP.
    const register = (ip: string, email: string): Promise<Response> =>
      fetch(h.base + "/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip + ", 10.0.0.1" },
        body: JSON.stringify({ email, password: "correct horse battery" })
      });
    assert.equal((await register("203.0.113.7", "one@example.com")).status, 202);
    assert.equal((await register("203.0.113.7", "two@example.com")).status, 429);
    assert.equal((await register("203.0.113.8", "two@example.com")).status, 202);

    // The webhook URL handed to signature verification is the
    // forwarded public origin; a failing turn + failing notice are
    // both logged and neither 500s the acked batch.
    h.model.mode = "throw";
    const webhook = await fetch(h.base + "/v1/webhooks/slack?x=1", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "hooks.example.com"
      },
      body: JSON.stringify({ type: "event_callback" })
    });
    assert.equal(webhook.status, 200);
    assert.deepEqual(await webhook.json(), { accepted: 1, dropped: 0, duplicates: 0 });
    await h.server.drainWebhooks();
    assert.deepEqual(verifyUrls, ["https://hooks.example.com/v1/webhooks/slack?x=1"]);
    assert.equal(sendAttempts.length, 2, "error notice, then failure notice");
    assert.match(sendAttempts[1] ?? "", /Sorry — something went wrong/);
    assert.ok(h.logs.some((line) => line.includes("channel slack: turn failed for C1")));
    assert.ok(h.logs.some((line) => line.includes("channel slack: failure notice failed")));
  } finally {
    h.model.mode = "echo";
    await h.close();
  }
});

/* ------------------------------------------------------------------ */
/* Export backpressure, top-level error mapping, chunked bodies        */
/* ------------------------------------------------------------------ */

test("server: export drain, corrupt-row export, 500 mapping, chunked body caps", async () => {
  let exportRows: Json[] | undefined;
  let failProjects = false;
  const h = await serverHarness({
    hooks: {
      onList: async (table) => {
        if (table === "sessions" && exportRows) return exportRows;
        if (table === "projects" && failProjects) throw new Error("store exploded");
        return undefined;
      }
    }
  });
  try {
    const account = await signUp(h, "export@example.com");

    // A slow reader forces write() backpressure; the export still
    // delivers every byte once the reader resumes.
    const bigRow = { id: "sess_big", channel: "api", blob: "x".repeat(1024 * 1024) };
    exportRows = Array.from({ length: 24 }, (_, i) => ({ ...bigRow, id: "sess_big" + i }));
    const exported = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        h.base + "/v1/data/export",
        { headers: bearer(OPERATOR) },
        (res: IncomingMessage) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.pause();
          setTimeout(() => res.resume(), 400);
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      req.end();
    });
    exportRows = undefined;
    const parsed = JSON.parse(exported) as Json;
    assert.equal((parsed.tables.sessions as Json[]).length, 24);

    // A corrupt stored session (assistant content not a string)
    // fails mid-export after headers: the response is cut, the
    // failure is logged, and the server stays up.
    await h.store.put("sessions", {
      id: "sess_corrupt",
      channel: "api",
      accountId: account.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [{ role: "assistant", content: null }]
    });
    const corrupt = await fetch(h.base + "/v1/sessions/sess_corrupt/export", {
      headers: bearer(account.token)
    }).then(
      async (res) => ({ status: res.status, text: await res.text() }),
      (error: unknown) => ({ status: 0, text: String(error) })
    );
    assert.ok(corrupt.status === 200 || corrupt.status === 0, "headers sent, body cut");
    assert.ok(
      h.logs.some((line) => line.includes("request failed: GET /v1/sessions/sess_corrupt/export")),
      "mid-stream failure logged"
    );
    assert.equal((await fetch(h.base + "/healthz")).status, 200);

    // Generic store failure maps to a detail-free 500.
    failProjects = true;
    const failed = await fetch(h.base + "/v1/projects", { headers: bearer(account.token) });
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { error: "internal error" });
    failProjects = false;

    // Chunked bodies: past the 64KB preallocation the concat
    // fallback still parses; past the cap it is a clean 413.
    const chunked = (chunks: string[]): Promise<{ status: number; text: string }> =>
      new Promise((resolve) => {
        const req = httpRequest(
          h.base + "/v1/jobs",
          {
            method: "POST",
            headers: { ...jsonHeaders(OPERATOR), "transfer-encoding": "chunked" }
          },
          (res: IncomingMessage) => {
            const parts: Buffer[] = [];
            res.on("data", (chunk: Buffer) => parts.push(chunk));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") })
            );
          }
        );
        req.on("error", () => resolve({ status: 0, text: "" }));
        for (const chunk of chunks) req.write(chunk);
        req.end();
      });
    const bigPrompt = JSON.stringify({
      name: "chunked",
      expression: "0 8 * * *",
      prompt: "p".repeat(70_000)
    });
    const parsedChunked = await chunked([bigPrompt.slice(0, 40_000), bigPrompt.slice(40_000)]);
    assert.equal(parsedChunked.status, 400, parsedChunked.text);
    assert.match(parsedChunked.text, /prompt is too long/);
    const oversized = await chunked([
      JSON.stringify({ name: "x", expression: "0 8 * * *", prompt: "p".repeat(70_000) }),
      " ".repeat(1024 * 1024)
    ]);
    assert.equal(oversized.status, 413, oversized.text);
    assert.match(oversized.text, /request body too large/);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ */
/* Deleted-account race + persisted-state load failure                 */
/* ------------------------------------------------------------------ */

test("server: account deleted mid-request is refused at turn admission", async () => {
  const h = await serverHarness();
  try {
    const account = await signUp(h, "race@example.com");
    const token = await setPassword(h, "race@example.com", "correct horse battery");
    const created = await chat(h, token, { text: "seed" });
    const sessionId = created.body.sessionId as string;

    // The idempotency pending marker is flushed before admission.
    // Hold that flush open, delete the account in the window (the
    // deletion's own state flush queues behind the held write), then
    // release: admission must refuse the turn for the deleted
    // account instead of running it.
    let signalHeld!: () => void;
    let releaseHeld!: () => void;
    const held = new Promise<void>((resolve) => { signalHeld = resolve; });
    const gate = new Promise<void>((resolve) => { releaseHeld = resolve; });
    let armed = true;
    h.store.hooks.onPut = async (table) => {
      if (!armed || table !== RUNTIME_STATE_TABLE) return;
      armed = false;
      signalHeld();
      await gate;
    };
    const messagePromise = fetch(h.base + "/v1/sessions/" + sessionId + "/messages", {
      method: "POST",
      headers: { ...jsonHeaders(token), "idempotency-key": "race-key" },
      body: JSON.stringify({ text: "too late" })
    });
    await held;
    const deletionPromise = fetch(h.base + "/v1/account", {
      method: "DELETE",
      headers: jsonHeaders(token),
      body: JSON.stringify({
        password: "correct horse battery",
        confirmation: "DELETE"
      })
    });
    // Session rows gone means the tombstone is in place and the
    // deletion is queued behind the held idempotency write.
    assert.ok(
      await until(async () => (await h.store.get("sessions", sessionId)) === undefined),
      "deletion reached the cascade"
    );
    releaseHeld();
    const response = await messagePromise;
    assert.equal(response.status, 403);
    assert.match(((await response.json()) as Json).error, /account has been deleted/);
    const deleted = await deletionPromise;
    assert.equal(deleted.status, 200);
    await deleted.text();
    assert.ok(account.id.length > 0);
  } finally {
    await h.close();
  }
});

test("server: persisted-state load failure logs and serves in-memory", async () => {
  const h = await serverHarness({
    hooks: {
      onList: async (table) => {
        if (table === RUNTIME_STATE_TABLE) throw new Error("state table unreadable");
        return undefined;
      }
    }
  });
  try {
    await h.server.ready();
    assert.ok(
      h.logs.some((line) =>
        line.includes("persisted runtime state failed to load, continuing in-memory")
      )
    );
    assert.equal((await fetch(h.base + "/healthz")).status, 200);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ */
/* Default mail wiring                                                 */
/* ------------------------------------------------------------------ */

test("server: unconfigured mail fails verification/reset sends into the log", async () => {
  const h = await serverHarness({ mailMode: "default" });
  try {
    const register = await fetch(h.base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nomail@example.com", password: "correct horse battery" })
    });
    assert.equal(register.status, 202, "enumeration-safe answer either way");
    await register.text();
    assert.ok(
      await until(async () =>
        h.logs.some((line) =>
          line.includes("verification email failed: email sending is not configured")
        )
      ),
      "verification send failure logged"
    );
    const reset = await fetch(h.base + "/v1/auth/password-reset/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nomail@example.com" })
    });
    assert.equal(reset.status, 200);
    await reset.text();
    assert.ok(
      h.logs.some((line) =>
        line.includes("password reset email failed: email sending is not configured")
      ),
      "reset send failure logged"
    );
  } finally {
    await h.close();
  }
});

test("server: default SMTP wiring delivers verification, reset, and cron mail", async (t) => {
  const fixture = await loadTlsFixture();
  if (!fixture) return t.skip("openssl unavailable");
  const smtp = await startFakeSmtp({ key: fixture.key, cert: fixture.cert });
  const root = await mkdtemp(join(tmpdir(), "blud-cov100-mail-"));
  // The child runs the real server with NODE_EXTRA_CA_CERTS trusting
  // the test CA, so sendMail's STARTTLS verification passes for real.
  // No sendVerificationCode/sendPasswordResetCode seams are injected:
  // config.mail alone drives delivery, exactly as in production.
  const moduleUrl = (relative: string): string =>
    new URL(relative, import.meta.url).href;
  const childScript = join(root, "child.mjs");
  await writeFile(
    childScript,
    [
      "import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from " +
        JSON.stringify(moduleUrl("../../../core/dist/src/index.js")) + ";",
      "import { SkillRegistry } from " +
        JSON.stringify(moduleUrl("../../../skills/dist/src/index.js")) + ";",
      "import { buildAdapters } from " +
        JSON.stringify(moduleUrl("../../../transports/dist/src/adapters.js")) + ";",
      "import { ChannelRegistry } from " +
        JSON.stringify(moduleUrl("../src/channel-registry.js")) + ";",
      "import { createRuntimeServer } from " +
        JSON.stringify(moduleUrl("../src/server.js")) + ";",
      "import { mkdirSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { createInterface } from 'node:readline';",
      "const root = process.env.CHILD_ROOT;",
      "const store = new FileStore(join(root, 'store'));",
      "await store.init();",
      "const config = { ...loadConfig({",
      "  BLUD_API_KEY: 'operator-key',",
      "  BLUD_DATA_DIR: root,",
      "  BLUD_WORKSPACE_DIR: join(root, 'workspace'),",
      "  BLUD_MODEL_PROVIDER: 'echo',",
      "  BLUD_SMTP_HOST: 'localhost',",
      "  BLUD_SMTP_PORT: process.env.CHILD_SMTP_PORT,",
      "  BLUD_SMTP_USER: 'sender@example.com',",
      "  BLUD_SMTP_PASS: 'app-password',",
      "  BLUD_SMTP_FROM: 'blud <sender@example.com>'",
      "}), dataDir: root, workspaceDir: join(root, 'workspace') };",
      "const tools = new ToolRegistry();",
      "const skills = new SkillRegistry([]);",
      "const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });",
      "const callbacks = new Map();",
      "const scheduler = {",
      "  schedule(id, _expr, onFire) { callbacks.set(id, onFire); },",
      "  unschedule(id) { return callbacks.delete(id); },",
      "  list() { return [...callbacks.keys()].map((id) => ({ id, expression: '0 8 * * *' })); }",
      "};",
      "const consoleDir = join(root, 'console');",
      "mkdirSync(consoleDir, { recursive: true });",
      "const server = createRuntimeServer({ config, store, agent, tools, skills,",
      "  channels: new ChannelRegistry(store), adapters: buildAdapters({}),",
      "  scheduler, consoleDir, log: (m) => console.log('LOG ' + m) });",
      "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));",
      "console.log('READY ' + server.address().port);",
      "const rl = createInterface({ input: process.stdin });",
      "for await (const line of rl) {",
      "  const [command, arg] = line.trim().split(' ');",
      "  if (command === 'fire') { await callbacks.get(arg)?.(); console.log('FIRED ' + arg); }",
      "  if (command === 'quit') { server.closeAllConnections(); server.close(() => process.exit(0)); }",
      "}"
    ].join("\n")
  );
  const child: ChildProcess = spawn(process.execPath, [childScript], {
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: fixture.certPath,
      CHILD_ROOT: root,
      CHILD_SMTP_PORT: String(smtp.port)
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let childOut = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { childOut += chunk; });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { childOut += chunk; });
  try {
    const ready = await until(
      async () => /READY (\d+)/.test(childOut) || child.exitCode !== null,
      15000
    );
    assert.ok(ready, "child server started: " + childOut);
    const port = Number(/READY (\d+)/.exec(childOut)?.[1]);
    const base = "http://127.0.0.1:" + port;
    const post = (path: string, body: unknown, token?: string): Promise<Response> =>
      fetch(base + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? bearer(token) : {})
        },
        body: JSON.stringify(body)
      });
    const mailFor = async (subject: string): Promise<CapturedMail> => {
      const found = await until(
        async () => smtp.mails.some((mail) => mail.subject === subject),
        10000
      );
      assert.ok(found, "mail delivered: " + subject + "; child log: " + childOut);
      return smtp.mails.find((mail) => mail.subject === subject) as CapturedMail;
    };
    const codeFrom = (mail: CapturedMail): string => {
      const code = /\b(\d{6})\b/.exec(mail.text)?.[1];
      assert.ok(code, "code in mail body: " + mail.text);
      return code;
    };

    // Verification mail really arrives; the code signs the account up.
    assert.equal(
      (await post("/v1/auth/register", {
        email: "mail@example.com",
        password: "correct horse battery"
      })).status,
      202
    );
    const verification = await mailFor("Your blud verification code");
    assert.match(verification.to, /mail@example\.com/);
    const verify = await post("/v1/auth/verify", {
      email: "mail@example.com",
      code: codeFrom(verification)
    });
    assert.equal(verify.status, 200);
    await verify.text();

    // Reset mail likewise, and the new password logs in.
    assert.equal(
      (await post("/v1/auth/password-reset/request", { email: "mail@example.com" })).status,
      200
    );
    const resetMail = await mailFor("Your blud password reset code");
    assert.equal(
      (await post("/v1/auth/password-reset/confirm", {
        email: "mail@example.com",
        code: codeFrom(resetMail),
        password: "a brand new password"
      })).status,
      200
    );
    const login = await post("/v1/auth/login", {
      email: "mail@example.com",
      password: "a brand new password"
    });
    assert.equal(login.status, 200);
    // The reset revoked the verification session; this is the live one.
    const token = ((await login.json()) as { token: string }).token;

    // A cron result is emailed to the job owner.
    const jobRes = await post(
      "/v1/jobs",
      { name: "digest", expression: "0 8 * * *", prompt: "summarize the day" },
      token
    );
    assert.equal(jobRes.status, 201);
    const jobId = (((await jobRes.json()) as Json).job as Json).id as string;
    child.stdin?.write("fire " + jobId + "\n");
    const cronMail = await mailFor("blud: digest");
    assert.match(cronMail.text, /blud echo: summarize the day/);
    assert.match(cronMail.text, /scheduled task "digest"/);
  } finally {
    child.stdin?.end("quit\n");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      sleep(3000).then(() => child.kill("SIGKILL"))
    ]);
    await smtp.close();
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Workspace search deadline                                           */
/* ------------------------------------------------------------------ */

test("workspace search: deadline truncates instead of scanning forever", async () => {
  const h = await wsHarness({ BLUD_WORKSPACE_SEARCH_TIMEOUT_MS: "1" });
  try {
    const dir = h.dirFor("acct1");
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 200; i += 1) {
      await writeFile(join(dir, "file" + i + ".txt"), "needle " + i + "\n");
    }
    const result = await ws(h, "POST", "/v1/workspace/search", {
      body: { query: "needle" }
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.truncated, true, "1ms deadline truncates the scan");
    assert.ok((result.body.scannedFiles as number) < 200);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ */
/* Workspace dev server: TTL, log trim, shutdown, caps, reservation   */
/* ------------------------------------------------------------------ */

test("workspace devserver: TTL stop, log trim, shutdown kills the app", async () => {
  const ttl = await wsHarness({ BLUD_WORKSPACE_DEVSERVER_TTL_MS: "250" });
  try {
    const started = await ws(ttl, "POST", "/v1/workspace/devserver", {
      body: { action: "start", command: "sleep 30" }
    });
    assert.equal(started.status, 200, started.text);
    const exited = await until(async () => {
      const status = await ws(ttl, "GET", "/v1/workspace/devserver");
      return status.body.status === "exited";
    });
    assert.ok(exited, "dev server stopped at TTL");
    assert.ok(ttl.logs.some((line) => line.includes("stopped at TTL")));
  } finally {
    await ttl.close();
  }

  const h = await wsHarness();
  try {
    // Log capture is capped at 500 lines however chatty the app is.
    const started = await ws(h, "POST", "/v1/workspace/devserver", {
      body: { action: "start", command: "seq 1 700; sleep 30" }
    });
    assert.equal(started.status, 200, started.text);
    const trimmed = await until(async () => {
      const logs = await ws(h, "GET", "/v1/workspace/devserver/logs?tail=500");
      const rows = logs.body.logs as Json[];
      return rows.length === 500 && rows.at(-1)?.text === "700";
    });
    assert.ok(trimmed, "logs trimmed to the newest 500 lines");
    await ws(h, "POST", "/v1/workspace/devserver", { body: { action: "stop" } });

    // shutdown() kills a running app: its port stops answering.
    await mkdir(h.dirFor("acct1"), { recursive: true });
    await writeFile(
      join(h.dirFor("acct1"), "server.js"),
      "require('node:http').createServer((req,res)=>res.end('ok'))" +
        ".listen(Number(process.env.PORT),'127.0.0.1');\n"
    );
    const app = await ws(h, "POST", "/v1/workspace/devserver", {
      body: { action: "start", command: "node server.js" }
    });
    assert.equal(app.status, 200, app.text);
    const appPort = app.body.port as number;
    const answering = await until(async () => {
      try {
        const res = await fetch("http://127.0.0.1:" + appPort + "/");
        await res.text();
        return res.status === 200;
      } catch {
        return false;
      }
    });
    assert.ok(answering, "dev app answers on its port");
    h.api.shutdown();
    const dead = await until(async () => {
      try {
        await fetch("http://127.0.0.1:" + appPort + "/");
        return false;
      } catch {
        return true;
      }
    });
    assert.ok(dead, "shutdown killed the dev app");
    const status = await ws(h, "GET", "/v1/workspace/devserver");
    assert.equal(status.body.running, false);
  } finally {
    await h.close();
  }
});

test("workspace devserver: global cap, start reservation, claimed-port skip", async () => {
  const capped = await wsHarness({ BLUD_WORKSPACE_DEVSERVER_MAX_GLOBAL: "1" });
  try {
    const first = await ws(capped, "POST", "/v1/workspace/devserver", {
      who: "acct1",
      body: { action: "start", command: "sleep 30" }
    });
    assert.equal(first.status, 200, first.text);
    const second = await ws(capped, "POST", "/v1/workspace/devserver", {
      who: "acct2",
      body: { action: "start", command: "sleep 30" }
    });
    assert.equal(second.status, 429);
    assert.match(second.body.error, /too many dev servers/);
  } finally {
    await capped.close();
  }

  // A second start for the same scope while the first is still
  // starting (env load delayed) is a 409, not a double spawn.
  const reserved = await wsHarness();
  try {
    let delayEnv = true;
    reserved.store.listHook = async (table) => {
      if (table === "workspace_env" && delayEnv) {
        delayEnv = false;
        await sleep(400);
      }
    };
    const firstStart = ws(reserved, "POST", "/v1/workspace/devserver", {
      body: { action: "start", command: "sleep 30" }
    });
    await sleep(100);
    const secondStart = await ws(reserved, "POST", "/v1/workspace/devserver", {
      body: { action: "start", command: "sleep 30" }
    });
    assert.equal(secondStart.status, 409);
    assert.match(secondStart.body.error, /already in progress/);
    assert.equal((await firstStart).status, 200);
  } finally {
    await reserved.close();
  }

  // An auto-allocated port another scope already claims (without
  // binding it) is skipped, never shared.
  let claimedPort = 0;
  let allocations = 0;
  const collision = await wsHarness(
    {},
    {
      freePort: async () => {
        allocations += 1;
        if (allocations === 1) return claimedPort;
        return new Promise<number>((resolve, reject) => {
          const probe = createNetServer();
          probe.once("error", reject);
          probe.listen(0, "127.0.0.1", () => {
            const port = (probe.address() as AddressInfo).port;
            probe.close(() => resolve(port));
          });
        });
      }
    }
  );
  try {
    const first = await ws(collision, "POST", "/v1/workspace/devserver", {
      who: "acct1",
      body: { action: "start", command: "sleep 30", port: 18741 }
    });
    assert.equal(first.status, 200, first.text);
    claimedPort = first.body.port as number;
    const second = await ws(collision, "POST", "/v1/workspace/devserver", {
      who: "acct2",
      body: { action: "start", command: "sleep 30" }
    });
    assert.equal(second.status, 200, second.text);
    assert.notEqual(second.body.port, claimedPort);
    assert.equal(allocations, 2, "claimed port re-rolled");
  } finally {
    await collision.close();
  }
});

/* ------------------------------------------------------------------ */
/* Workspace preview: upstream cut + request backpressure             */
/* ------------------------------------------------------------------ */

test("workspace preview: upstream cut destroys, slow upstream backpressures", async () => {
  const h = await wsHarness();
  try {
    await mkdir(h.dirFor("acct1"), { recursive: true });
    await writeFile(
      join(h.dirFor("acct1"), "server.js"),
      [
        "const http = require('node:http');",
        "http.createServer((req, res) => {",
        "  if (req.url === '/cut') {",
        "    res.writeHead(200, { 'content-length': 100 });",
        "    res.write('partial');",
        // Delayed destroy: an immediate one races the headers and
        // surfaces as a request error, not a mid-body stream error.
        "    setTimeout(() => res.socket.destroy(), 150);",
        "    return;",
        "  }",
        "  if (req.url === '/slow-body') {",
        "    req.pause();",
        "    setTimeout(() => {",
        "      let total = 0;",
        "      req.on('data', (chunk) => { total += chunk.length; });",
        "      req.on('end', () => res.end(String(total)));",
        "      req.resume();",
        "    }, 400);",
        "    return;",
        "  }",
        "  res.end('ok');",
        "}).listen(Number(process.env.PORT), '127.0.0.1');"
      ].join("\n")
    );
    const started = await ws(h, "POST", "/v1/workspace/devserver", {
      body: { action: "start", command: "node server.js" }
    });
    assert.equal(started.status, 200, started.text);
    const ready = await until(async () => {
      const res = await fetch(h.base + "/v1/workspace/preview/ping", {
        headers: { "x-who": "acct1" }
      });
      await res.text();
      return res.status === 200;
    });
    assert.ok(ready, "preview answers");

    // Upstream dies mid-body: the preview response is cut with it
    // (the client sees a truncated body, never the promised 100
    // bytes presented as complete).
    let cutText: string | undefined;
    try {
      const cut = await fetch(h.base + "/v1/workspace/preview/cut", {
        headers: { "x-who": "acct1" }
      });
      cutText = await cut.text();
    } catch {
      cutText = undefined;
    }
    assert.ok(
      cutText === undefined || cutText.length < 100,
      "truncated upstream body surfaces as a cut response"
    );

    // A 2MB upload to an upstream that is not reading yet exercises
    // pause/drain forwarding and still arrives whole.
    const payload = "y".repeat(2 * 1024 * 1024);
    const uploaded = await fetch(h.base + "/v1/workspace/preview/slow-body", {
      method: "POST",
      headers: { "x-who": "acct1", "content-type": "text/plain" },
      body: payload
    });
    assert.equal(uploaded.status, 200);
    assert.equal(await uploaded.text(), String(payload.length));
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------ */
/* Workspace terminal failure paths                                    */
/* ------------------------------------------------------------------ */

test("workspace terminal: env-store failure and jail refusal release the slot", async () => {
  const envFail = await wsHarness({ BLUD_WORKSPACE_TERMINAL_MAX_CONCURRENT: "1" });
  try {
    envFail.store.listHook = async (table) => {
      if (table === "workspace_env") throw new Error("env store down");
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await ws(envFail, "POST", "/v1/workspace/terminal", {
        body: { command: "echo hi" }
      });
      assert.equal(result.status, 500, "attempt " + attempt + " (not 429: slot released)");
    }
  } finally {
    await envFail.close();
  }

  // Jail disabled in production with no unjailed opt-in: fail closed
  // with a clean 503, and the concurrency slot is not leaked.
  await withJailEnv(
    { BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: undefined, NODE_ENV: "production" },
    async () => {
      const h = await wsHarness({ BLUD_WORKSPACE_TERMINAL_MAX_CONCURRENT: "1" });
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const result = await ws(h, "POST", "/v1/workspace/terminal", {
            who: "operator",
            body: { command: "echo hi" }
          });
          assert.equal(result.status, 503, "attempt " + attempt + ": " + result.text);
        }
      } finally {
        await h.close();
      }
    }
  );
});

test("workspace unjailed: spawn errors surface in terminal, devserver, git", async () => {
  await withJailEnv(
    { BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" },
    async () => {
      // Terminal: the workspace root is swapped for a file between
      // cwd resolution and spawn, so the shell cannot start.
      const terminal = await wsHarness();
      try {
        await mkdir(terminal.wsRoot, { recursive: true });
        let swapped = false;
        terminal.store.listHook = async (table) => {
          if (table !== "workspace_env" || swapped) return;
          swapped = true;
          await rm(terminal.wsRoot, { recursive: true, force: true });
          await writeFile(terminal.wsRoot, "not a directory");
        };
        const result = await ws(terminal, "POST", "/v1/workspace/terminal", {
          who: "operator",
          body: { command: "echo hi" }
        });
        assert.equal(result.status, 200, result.text);
        assert.match(result.text, /spawn error/);
        assert.match(result.text, /"type":"exit"/);
      } finally {
        await terminal.close();
      }

      // Dev server: same swap; the spawn error lands in its logs.
      const dev = await wsHarness();
      try {
        let swapped = false;
        dev.store.listHook = async (table) => {
          if (table !== "workspace_env" || swapped) return;
          swapped = true;
          await rm(dev.wsRoot, { recursive: true, force: true });
          await writeFile(dev.wsRoot, "not a directory");
        };
        const started = await ws(dev, "POST", "/v1/workspace/devserver", {
          who: "operator",
          body: { action: "start", command: "sleep 30" }
        });
        assert.equal(started.status, 200, started.text);
        const logged = await until(async () => {
          const logs = await ws(dev, "GET", "/v1/workspace/devserver/logs", {
            who: "operator"
          });
          return (logs.body.logs as Json[]).some((row) =>
            String(row.text).includes("spawn error")
          );
        });
        assert.ok(logged, "devserver spawn error in logs");
      } finally {
        await dev.close();
      }

      // Git: a missing binary is a clean 400 naming the spawn error.
      const git = await wsHarness({ BLUD_GIT_PATH: "/nonexistent/blud-git" });
      try {
        await mkdir(join(git.wsRoot, "repo"), { recursive: true });
        const result = await ws(git, "POST", "/v1/workspace/git", {
          who: "operator",
          body: { action: "init", path: "repo" }
        });
        assert.equal(result.status, 400);
        assert.match(result.body.error, /spawn error/);
      } finally {
        await git.close();
      }
    }
  );
});

test("workspace terminal: a planted .tmp file does not break commands; killTree", async () => {
  const h = await wsHarness();
  try {
    await mkdir(h.dirFor("acct1"), { recursive: true });
    await writeFile(join(h.dirFor("acct1"), ".tmp"), "planted file, not a directory");
    const result = await ws(h, "POST", "/v1/workspace/terminal", {
      body: { command: "echo still-works" }
    });
    assert.equal(result.status, 200, result.text);
    assert.match(result.text, /still-works/);
  } finally {
    await h.close();
  }

  // killTree: a real detached process group dies...
  const child = spawn("/bin/sh", ["-c", "sleep 30"], {
    detached: true,
    stdio: "ignore"
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  killTree(child);
  await Promise.race([exited, sleep(3000).then(() => assert.fail("child not killed"))]);

  // ...a child that never spawned (no pid) is killed directly...
  const noPidCalls: string[] = [];
  killTree({
    pid: undefined,
    kill: (signal: string) => { noPidCalls.push(signal); return true; }
  } as never);
  assert.deepEqual(noPidCalls, ["SIGKILL"]);

  // ...and a vanished process group falls back to killing the child.
  const fallbackCalls: string[] = [];
  killTree({
    pid: 999_999,
    kill: (signal: string) => { fallbackCalls.push(signal); return true; }
  } as never);
  assert.deepEqual(fallbackCalls, ["SIGKILL"]);
});

/* ------------------------------------------------------------------ */
/* Workspace git: clone/push through a scripted git binary            */
/* ------------------------------------------------------------------ */

test("workspace git: clone/push pinning, askpass token, failure cleanup, timeout", async () => {
  const h = await wsHarness(
    { BLUD_WORKSPACE_GIT_TIMEOUT_MS: "200" },
    {
      dnsLookup: async (hostname) => {
        if (hostname === "git.example.test") {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        throw new Error("ENOTFOUND " + hostname);
      }
    }
  );
  try {
    // Scripted git: records argv, answers remote/config, verifies
    // the askpass contract on push, creates the clone destination.
    const script = [
      "#!/bin/sh",
      "echo \"$@\" >> .fake-git.log",
      "mode=$(cat .fake-git-mode 2>/dev/null || echo ok)",
      "action=''",
      "for arg in \"$@\"; do",
      "  case \"$arg\" in remote|config|push|clone|status) action=\"$arg\" ;; esac",
      "done",
      "case \"$action\" in",
      "  remote)",
      "    case \" $* \" in",
      "      *\" get-url \"*) echo 'https://git.example.test/repo.git' ;;",
      "      *) echo 'origin https://git.example.test/repo.git (fetch)'",
      "         echo 'origin https://git.example.test/repo.git (push)' ;;",
      "    esac ;;",
      "  config) exit 1 ;;",
      "  push)",
      "    if [ \"$mode\" = 'push-fail' ]; then",
      "      echo \"denied for $BLUD_GIT_TOKEN\" >&2; exit 1",
      "    fi",
      "    user=$(\"$GIT_ASKPASS\" \"Username for 'https://git.example.test':\")",
      "    pass=$(\"$GIT_ASKPASS\" \"Password for 'https://x-access-token@git.example.test':\")",
      "    echo \"askpass-user=$user\"",
      "    if [ \"$pass\" = \"$BLUD_GIT_TOKEN\" ]; then echo 'askpass-ok';",
      "    else echo 'askpass-mismatch' >&2; exit 1; fi",
      "    echo \"remote accepted $BLUD_GIT_TOKEN\" ;;",
      "  clone)",
      "    for arg in \"$@\"; do dest=\"$arg\"; done",
      "    mkdir -p \"$dest\"",
      "    if [ \"$mode\" = 'clone-fail' ]; then",
      "      echo partial > \"$dest/partial.txt\"",
      "      echo 'clone boom' >&2; exit 1",
      "    fi",
      "    echo cloned > \"$dest/README.md\" ;;",
      "  status)",
      "    if [ \"$mode\" = 'sleep' ]; then sleep 5; fi",
      "    echo '## main' ;;",
      "  *) echo \"fake git: unhandled $*\" >&2; exit 1 ;;",
      "esac"
    ].join("\n") + "\n";
    const gitPath = join(h.wsRoot, "fake-git.sh");
    await writeFile(gitPath, script);
    await chmod(gitPath, 0o755);
    // Point the API at the scripted binary for this harness only.
    (h.api as unknown as { deps: WorkspaceDeps }).deps.env.BLUD_GIT_PATH = gitPath;
    const setMode = (mode: string): Promise<void> =>
      writeFile(join(h.wsRoot, ".fake-git-mode"), mode);
    const git = (body: Record<string, unknown>): Promise<WsResult> =>
      ws(h, "POST", "/v1/workspace/git", { who: "operator", body });
    await setMode("ok");
    await mkdir(join(h.wsRoot, "repo"), { recursive: true });

    // Clone success: validated, pinned, destination created.
    const cloned = await git({
      action: "clone",
      url: "https://git.example.test/repo.git",
      path: "cloned"
    });
    assert.equal(cloned.status, 201, cloned.text);
    assert.equal(cloned.body.cloned, true);
    assert.equal(
      await readFile(join(h.wsRoot, "cloned", "README.md"), "utf8"),
      "cloned\n"
    );

    // Clone failure removes the partial destination it created...
    await setMode("clone-fail");
    const failedClone = await git({
      action: "clone",
      url: "https://git.example.test/repo.git",
      path: "cloned-fail"
    });
    assert.equal(failedClone.status, 400);
    assert.match(failedClone.body.error, /clone boom/);
    await assert.rejects(stat(join(h.wsRoot, "cloned-fail")), /ENOENT/);
    // ...but a pre-existing empty destination is left in place.
    await mkdir(join(h.wsRoot, "cloned-empty"), { recursive: true });
    const failedEmpty = await git({
      action: "clone",
      url: "https://git.example.test/repo.git",
      path: "cloned-empty"
    });
    assert.equal(failedEmpty.status, 400);
    assert.ok((await stat(join(h.wsRoot, "cloned-empty"))).isDirectory());
    await setMode("ok");

    // Unresolvable remote host is refused before any dial.
    const unresolvable = await git({
      action: "clone",
      url: "https://missing.example.test/repo.git",
      path: "cloned-missing"
    });
    assert.equal(unresolvable.status, 400);
    assert.match(unresolvable.body.error, /could not resolve remote host/);

    // Push success: token rides the askpass script only, output is
    // scrubbed, and the script is removed afterwards.
    const token = "tok-secret-123";
    const pushed = await git({
      action: "push",
      path: "repo",
      confirm: true,
      branch: "main",
      token
    });
    assert.equal(pushed.status, 200, pushed.text);
    assert.equal(pushed.body.pushed, true);
    assert.equal(pushed.body.branch, "main");
    assert.match(pushed.body.output, /askpass-user=x-access-token/);
    assert.match(pushed.body.output, /askpass-ok/);
    assert.ok(!pushed.text.includes(token), "token never echoed");
    assert.match(pushed.body.output, /\[redacted\]/);

    // Push failure: detail is scrubbed the same way.
    await setMode("push-fail");
    const failedPush = await git({
      action: "push",
      path: "repo",
      confirm: true,
      token
    });
    assert.equal(failedPush.status, 400);
    assert.match(failedPush.body.error, /git push failed/);
    assert.ok(!failedPush.text.includes(token), "token scrubbed from failure");
    assert.match(failedPush.body.error, /\[redacted\]/);
    await setMode("ok");

    // No askpass script survives either push.
    const tmpEntries = await readFile(join(h.wsRoot, ".fake-git.log"), "utf8");
    assert.match(tmpEntries, /http\.curloptResolve=git\.example\.test:443:93\.184\.216\.34/);
    const { readdir } = await import("node:fs/promises");
    const leftovers = (await readdir(join(h.wsRoot, ".tmp")).catch(() => [] as string[]))
      .filter((name) => name.startsWith("askpass-"));
    assert.deepEqual(leftovers, []);

    // A hung git op hits the operator-tunable timeout as a 504.
    await setMode("sleep");
    const startedAt = Date.now();
    const timedOut = await git({ action: "status", path: "repo" });
    assert.equal(timedOut.status, 504, timedOut.text);
    assert.match(timedOut.body.error, /timed out/);
    assert.ok(Date.now() - startedAt < 4000, "timeout fired promptly");
    await setMode("ok");
  } finally {
    await h.close();
  }
});

test("workspace git: diff cap truncation, quoted status paths, git fallback", async () => {
  const h = await wsHarness({ BLUD_WORKSPACE_GIT_DIFF_MAX_BYTES: "16" });
  try {
    const repo = join(h.dirFor("acct1"), "repo");
    await mkdir(repo, { recursive: true });
    await hostGit(repo, ["init", "-b", "main"]);
    const big = Array.from({ length: 4000 }, (_, i) => "line " + i + " " + "x".repeat(40)).join("\n") + "\n";
    await writeFile(join(repo, "big.txt"), big);
    await hostGit(repo, ["add", "-A"]);
    await hostGit(repo, ["commit", "-m", "initial"]);
    await writeFile(join(repo, "big.txt"), big.replaceAll("line", "LINE"));
    // Filenames git quotes in porcelain output: a double quote
    // (JSON-parseable escape) and non-ASCII (octal escapes).
    await writeFile(join(repo, "a\"b.txt"), "quote\n");
    await writeFile(join(repo, "café.txt"), "accent\n");

    const git = (body: Record<string, unknown>): Promise<WsResult> =>
      ws(h, "POST", "/v1/workspace/git", { body });

    const diff = await git({ action: "diff", path: "repo" });
    assert.equal(diff.status, 200, diff.text);
    assert.equal(diff.body.truncated, true);
    assert.ok((diff.body.diff as string).length <= 16);

    const status = await git({ action: "status", path: "repo" });
    assert.equal(status.status, 200, status.text);
    const paths = (status.body.entries as Json[]).map((row) => String(row.path));
    assert.ok(paths.includes("big.txt"), paths.join(","));
    assert.ok(paths.includes("a\"b.txt"), "quoted path unescaped: " + paths.join(","));
    assert.ok(
      paths.some((path) => path.includes("303")),
      "octal-quoted path surfaced: " + paths.join(",")
    );
  } finally {
    await h.close();
  }

  // Without a git.real beside the wrapper, plain `git` from PATH runs.
  await withJailEnv(
    { BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" },
    async () => {
      const fallback = await wsHarness({}, { gitRealPath: "/nonexistent/git.real" });
      try {
        await mkdir(join(fallback.wsRoot, "repo"), { recursive: true });
        const result = await ws(fallback, "POST", "/v1/workspace/git", {
          who: "operator",
          body: { action: "init", path: "repo" }
        });
        assert.equal(result.status, 200, result.text);
        assert.equal(result.body.initialized, true);
      } finally {
        await fallback.close();
      }
    }
  );
});

/* ------------------------------------------------------------------ */
/* Workspace win32 branches (mocked process.platform, real code)      */
/* ------------------------------------------------------------------ */

/** Run with process.env vars set (undefined deletes), restoring after. */
async function withEnvVars<T>(
  changes: Record<string, string | undefined>,
  run: () => Promise<T>
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(changes)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Run with process.platform mocked (configurable on Node); always restored. */
async function withPlatform<T>(platform: string, run: () => Promise<T>): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", { value: original });
  }
}

test("workspace win32: spawnJailed gate refuses without allowance and non-privileged with it", async () => {
  const hostPlatform = process.platform;
  const h = await wsHarness();
  try {
    // No unjailed allowance at all (production): even the operator is
    // refused by spawnJailed's win32 gate (JailUnavailableError, whose
    // reason lands in the operator log) with a clean 503.
    await withEnvVars(
      {
        BLUD_ALLOW_UNJAILED: undefined,
        BLUD_MULTI_ACCOUNT: undefined,
        NODE_ENV: "production"
      },
      () =>
        withPlatform("win32", async () => {
          const result = await ws(h, "POST", "/v1/workspace/terminal", {
            who: "operator",
            body: { command: "echo hi" }
          });
          assert.equal(result.status, 503, result.text);
          assert.match(result.body.error, /refusing to run unjailed/);
          assert.ok(
            h.logs.some(
              (line) => line === "workspace jail unavailable: bubblewrap jail is Linux-only"
            ),
            h.logs.join("\n")
          );
        })
    );

    // Allowance set but the caller is a plain account: spawnJailed's
    // own UnjailedOperatorOnlyError gate refuses with 403. The route's
    // assertExecAllowed pre-refuses this same case whenever the jail
    // probe reports unavailable, so prime the probe cache as available
    // (fake bwrap on PATH, as in coverage100-computer.test.ts) — the
    // state where spawnJailed is the refusing layer, which is the
    // defense-in-depth branch under test.
    const bin = join(h.root, "fake-bin");
    await mkdir(bin, { recursive: true });
    const bwrap = join(bin, "bwrap");
    await writeFile(bwrap, "#!/bin/sh\nexit 0\n");
    await chmod(bwrap, 0o755);
    await withEnvVars({ PATH: bin, BLUD_JAIL: undefined }, async () => {
      resetJailProbeForTests();
      assert.equal(detectJail().available, true, "fake bwrap primes the probe cache");
    });
    try {
      await withEnvVars(
        { BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" },
        () =>
          withPlatform("win32", async () => {
            const result = await ws(h, "POST", "/v1/workspace/terminal", {
              who: "acct1",
              body: { command: "echo hi" }
            });
            assert.equal(result.status, 403, result.text);
            assert.match(result.body.error, /only available to this blud's owner/);
          })
      );
    } finally {
      resetJailProbeForTests();
    }
  } finally {
    await h.close();
  }
  assert.equal(process.platform, hostPlatform, "platform restored");
});

test("workspace win32: privileged terminal spawns unwrapped via ComSpec, Windows env copied", async () => {
  const h = await wsHarness();
  try {
    // Fake cmd.exe: reports its argv and the Windows env it received.
    const comspec = join(h.root, "cmd.exe");
    await writeFile(
      comspec,
      [
        "#!/bin/sh",
        'echo "argv:$*"',
        'echo "SystemRoot=$SystemRoot"',
        'echo "windir=$windir"',
        'echo "ComSpec=$ComSpec"',
        'echo "PATHEXT=$PATHEXT"',
        'echo "PATH=$PATH"',
        ""
      ].join("\n")
    );
    await chmod(comspec, 0o755);
    await withEnvVars(
      {
        BLUD_ALLOW_UNJAILED: "1",
        NODE_ENV: "production",
        ComSpec: comspec,
        SystemRoot: "/fake/windows",
        windir: "/fake/windows-alt",
        PATHEXT: ".EXE;.CMD;.BAT"
      },
      () =>
        withPlatform("win32", async () => {
          const result = await ws(h, "POST", "/v1/workspace/terminal", {
            who: "operator",
            body: { command: "echo hi" }
          });
          assert.equal(result.status, 200, result.text);
          const events = result.text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Json);
          const meta = events.find((event) => event.type === "meta");
          assert.equal(meta?.jailed, false, "win32 spawn is unwrapped: " + result.text);
          const stdout = events
            .filter((event) => event.type === "stdout")
            .map((event) => String(event.data))
            .join("");
          assert.ok(stdout.includes("argv:/d /s /c echo hi"), stdout);
          assert.match(stdout, /^SystemRoot=\/fake\/windows$/m);
          assert.match(stdout, /^windir=\/fake\/windows-alt$/m);
          assert.ok(stdout.includes("ComSpec=" + comspec), stdout);
          assert.match(stdout, /^PATHEXT=\.EXE;\.CMD;\.BAT$/m);
          assert.ok(stdout.includes("/fake/windows/System32"), stdout);
          const exit = events.find((event) => event.type === "exit");
          assert.equal(exit?.code, 0, result.text);
        })
    );
  } finally {
    await h.close();
  }
});

test("workspace win32: killTree kills the child directly, no process group", async () => {
  const hostPlatform = process.platform;
  // A real child dies by direct SIGKILL under the win32 branch.
  const child = spawn("/bin/sh", ["-c", "sleep 30"], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await withPlatform("win32", async () => {
    killTree(child);
  });
  await Promise.race([
    exited,
    sleep(3000).then(() => assert.fail("child not killed"))
  ]);
  assert.equal(child.signalCode, "SIGKILL");

  // A pid-bearing stand-in records exactly one direct kill; on POSIX
  // this pid would go through process.kill(-pid) instead.
  const calls: string[] = [];
  await withPlatform("win32", async () => {
    killTree({
      pid: 999_999,
      kill: (signal: string) => { calls.push(signal); return true; }
    } as never);
  });
  assert.deepEqual(calls, ["SIGKILL"]);
  assert.equal(process.platform, hostPlatform, "platform restored");
});

/* ------------------------------------------------------------------ */
/* Channel turn: non-final assistant text, empty turn → notice         */
/* ------------------------------------------------------------------ */

test("server: channel turn sends non-final assistant text, and an empty turn gets the failure notice", async () => {
  const sends: string[] = [];
  let inboundCount = 0;
  const adapter: ChannelAdapter = {
    id: "slack",
    verify: async () => undefined,
    parse: async (): Promise<InboundMessage[]> => {
      inboundCount += 1;
      return [
        {
          channel: "slack",
          externalId: "C" + inboundCount,
          replyTo: "C" + inboundCount,
          userId: "U1",
          text: "hello channel " + inboundCount,
          dedupeId: "Ev-reply-branch-" + inboundCount
        }
      ];
    },
    send: async (_replyTo, text) => {
      sends.push(text);
    }
  };
  const h = await serverHarness({ adapters: new Map([["slack", adapter]]) });
  const originalRun = h.agent.run;
  const post = async (): Promise<void> => {
    const res = await fetch(h.base + "/v1/webhooks/slack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "event_callback" })
    });
    assert.equal(res.status, 200);
    await h.server.drainWebhooks();
  };
  try {
    // A tool-call step whose preamble has text is an assistant message
    // but not a final reply: the text is still delivered to the user.
    h.agent.run = (async (
      sessionId: string,
      _text: string,
      emit: (event: unknown) => void
    ) => {
      emit({
        type: "message",
        sessionId,
        message: {
          role: "assistant",
          content: "preamble only",
          toolCalls: [{ id: "call_1", name: "noop", arguments: "{}" }],
          id: "msg_1",
          createdAt: new Date().toISOString()
        }
      });
      return [];
    }) as unknown as typeof h.agent.run;
    await post();
    assert.deepEqual(sends, ["preamble only"]);

    // A turn that emits nothing at all (no reply, no error) is logged
    // and the user gets the generic failure notice instead of silence.
    h.agent.run = (async () => []) as unknown as typeof h.agent.run;
    await post();
    assert.equal(sends.length, 2, sends.join(" | "));
    assert.match(sends[1] ?? "", /Sorry — something went wrong handling that message/);
    assert.ok(h.logs.some((line) => line.includes("turn failed for C2: empty reply")));
  } finally {
    h.agent.run = originalRun;
    await h.close();
  }
});
