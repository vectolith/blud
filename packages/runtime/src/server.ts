import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { realpath, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { PathGuardError, resolveWithinReal } from "@blud/computer/fs.js";
import type { Agent, AgentEvent, SessionRecord } from "@blud/core/agent.js";
import type { Config } from "@blud/core/config.js";
import type { Entity, Store } from "@blud/core/store.js";
import type { ToolRegistry } from "@blud/core/tools.js";
import type { SkillRegistry } from "@blud/skills";
import type { Scheduler } from "@blud/core/scheduler.js";
import type { ChannelAdapter, InboundMessage } from "@blud/transport";
import type { ChannelRegistry } from "./channel-registry.js";
import { newId, nowIso } from "@blud/core/ids.js";
import { Accounts, accountInputProblem, type Account } from "./accounts.js";
import {
  Connections,
  DeviceFlowStore,
  GITHUB_DEFAULT_SCOPE,
  pollGitHubDeviceFlow,
  startGitHubDeviceFlow,
  verifyGitHubToken,
  type DevicePollResult,
  type DeviceStart,
  type GitHubUser
} from "./connections.js";
import {
  channelScopeId,
  parseChannelAllowlist,
  senderAllowed,
  type ChannelAllowlist
} from "./channel-trust.js";
import { RateLimiter, TurnGate, envLimit, type RateLimitEntry } from "./rate-limit.js";
import { DedupeStore, type DedupeEntry } from "./dedupe.js";
import {
  RUNTIME_STATE_TABLE,
  StateWriter,
  stateKeyId,
  storeStateBackend,
  type PersistedEntry
} from "./persistent-state.js";
import { countedRun, createMetricsCounters, type MetricsCounters } from "./metrics.js";
import { SUPABASE_URL_DEFAULT, verifySupabaseToken } from "./supabase.js";
import { sendMail } from "./smtp.js";
import { appendShare, deleteSharesForAccount } from "./sharing.js";

const MAX_BODY_BYTES = 1024 * 1024;

export interface JobRecord {
  id: string;
  /** Owning account. Absent on operator/legacy jobs (operator-only). */
  accountId?: string;
  name: string;
  expression: string;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
}

export const JOBS = "jobs";

const EXPORT_TABLES = ["sessions", "session_state", "memories", JOBS, "channels"] as const;
const DELETE_ALL_CONFIRMATION = "DELETE ALL DATA";

export interface ServerDeps {
  config: Config;
  store: Store;
  agent: Agent;
  tools: ToolRegistry;
  skills: SkillRegistry;
  channels: ChannelRegistry;
  adapters: Map<string, ChannelAdapter>;
  scheduler: Scheduler;
  consoleDir: string;
  log: (message: string) => void;
  /** Sends the sign-up verification code. Defaults to SMTP using config.mail. */
  sendVerificationCode?: (email: string, code: string) => Promise<void>;
  /** Sends the password-reset code. Defaults to SMTP using config.mail. */
  sendPasswordResetCode?: (email: string, code: string) => Promise<void>;
  /**
   * Shared connections store. main.ts passes its own instance so cron jobs
   * it schedules/restores resolve the job owner's tokens from the same
   * store the server writes to. Defaults to a fresh store beside the data.
   */
  connections?: Connections;
  /** Sender allowlists per channel. Defaults to BLUD_CHANNEL_ALLOWLIST. */
  channelAllowlist?: ChannelAllowlist;
  /** Extra /healthz fields (e.g. Slack socket state), read per request. */
  health?: () => Record<string, unknown>;
  /**
   * Encrypted-snapshot backup status, read per deep-health request.
   * Disabled backup reports ok; blocked/never-succeeded fails deep
   * health so an operator monitor notices before the disk wipes.
   */
  backupStatus?: () => { ok: boolean; detail: string };
  /**
   * Webhook dedupe store. main.ts shares one instance between the HTTP
   * webhooks and the Slack socket pump so an event delivered both ways
   * still runs once. The server attaches the durable store backend
   * either way. Defaults to a fresh store.
   */
  webhookDedupe?: DedupeStore;
  /** Shared abuse-limit state (main.ts shares with the socket pump). */
  rateLimiter?: RateLimiter;
  turnGate?: TurnGate;
  /**
   * Shared operator counters. main.ts creates one object and passes it
   * here, to the cron runner and to the socket pump, so /v1/metrics
   * counts every turn source. Defaults to a fresh counters object.
   */
  counters?: MetricsCounters;
  /** GitHub API seams, injectable for tests. Defaults to the real API. */
  github?: {
    startDeviceFlow(clientId: string, scope: string): Promise<DeviceStart>;
    pollDeviceFlow(clientId: string, deviceCode: string): Promise<DevicePollResult>;
    verifyToken(token: string): Promise<GitHubUser | null>;
  };
}

export interface CronJobDeps {
  store: Store;
  agent: Agent;
  log: (message: string) => void;
  /** Shared operator counters, so cron turns count in /v1/metrics. */
  counters?: MetricsCounters;
  /** Token resolver for a job owner's platform connections, if available. */
  connectionTokenForAccount?: (
    accountId: string
  ) => (provider: string) => Promise<string | undefined>;
  /**
   * Deliver a finished job's result to its owner (e.g. by email).
   * Optional; failures are logged by runCronJob and never fail the job.
   * Without it, results live only in the cron session transcript.
   */
  deliverResult?: (job: JobRecord, resultText: string) => Promise<void>;
}

/**
 * The one cron runner, used by the jobs API, the schedule_create tool and
 * startup restore alike. The turn runs in a session owned by the job's
 * account (so workspace, memories and GitHub token are the owner's);
 * operator/legacy jobs run in the operator scope with no account token.
 */
export async function runCronJob(deps: CronJobDeps, jobId: string): Promise<void> {
  const job = await deps.store.get<JobRecord>(JOBS, jobId);
  if (!job || !job.enabled) return;
  deps.log("cron firing " + job.name + " (" + job.expression + ")");
  // Fresh session per run, as skills/scheduling.md promises: the prompt
  // stands alone, with no memory of previous runs (durable memories and
  // the workspace still carry over). Owner-scoped like the job.
  const session = await deps.agent.createSession(
    "cron",
    job.id + ":" + nowIso(),
    ["computer", "scheduling", "github", "web", "personal", "documents"],
    job.accountId
  );
  const connectionToken =
    job.accountId && deps.connectionTokenForAccount
      ? deps.connectionTokenForAccount(job.accountId)
      : undefined;
  let resultText = "";
  await countedRun(
    deps.counters,
    deps.agent,
    session.id,
    job.prompt,
    (event) => {
      if (event.type === "message" && event.message.role === "assistant" && event.message.content) {
        resultText = event.message.content;
      }
    },
    connectionToken ? { connectionToken } : {}
  );
  if (deps.deliverResult && resultText) {
    try {
      await deps.deliverResult(job, resultText);
    } catch (error) {
      deps.log("cron result delivery failed for " + job.name + ": " + String(error));
    }
  }
  // Only stamp lastRunAt if the job still exists: a delete during the run
  // must not resurrect it.
  const current = await deps.store.get<JobRecord>(JOBS, jobId);
  if (current) {
    current.lastRunAt = nowIso();
    await deps.store.put(JOBS, current);
  }
}

/**
 * Who is calling: the operator (BLUD_API_KEY, when set and presented
 * correctly), a signed-in account, or nobody. An empty API key authorizes
 * no one, and an account token never acts as the operator.
 */
type Principal =
  | { kind: "operator" }
  | { kind: "account"; account: Account }
  | { kind: "anonymous" };

function keyMatches(supplied: string, expected: string): boolean {
  const suppliedBytes = Buffer.from(supplied, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

function sessionVisible(who: Principal, session: SessionRecord): boolean {
  return who.kind === "operator" || (who.kind === "account" && session.accountId === who.account.id);
}

function jobVisible(who: Principal, job: JobRecord): boolean {
  return who.kind === "operator" || (who.kind === "account" && job.accountId === who.account.id);
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json"
};

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers
  });
  res.end(payload);
}

/** 429 with a Retry-After header (seconds, rounded up, at least 1). */
function tooMany(res: ServerResponse, retryAfterMs: number, error: string): void {
  json(res, 429, { error }, { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.replace(/^Bearer\s+/i, "").trim();
}

/** The runtime server, plus drain/ready hooks for tests and shutdown. */
export interface RuntimeServer extends Server {
  /** Resolve when every queued webhook turn has finished. For tests/shutdown. */
  drainWebhooks(): Promise<void>;
  /**
   * Resolve when persisted dedupe/rate-limit/idempotency state has
   * loaded from the store (never rejects; a load failure is logged and
   * the server continues with in-memory state). Requests wait for this
   * internally, so callers only need it before starting non-HTTP turn
   * sources (cron, socket pump) that share the same state.
   */
  ready(): Promise<void>;
  /** Resolve when every queued state write has landed in the store. */
  flushState(): Promise<void>;
}

export function createRuntimeServer(deps: ServerDeps): RuntimeServer {
  const { config, store, agent, tools, skills, channels, adapters, scheduler, consoleDir } = deps;

  // Sign-in accounts live beside the runtime data; a session token is a valid
  // bearer for the /v1 API, so an app never needs the runtime's own API key.
  const accounts = new Accounts(join(config.dataDir, "accounts.db"));
  // Platform connections (GitHub, ...) per signed-in account: tokens are only
  // looked up here when a tool runs for a turn that account owns.
  const connections = deps.connections ?? new Connections(join(config.dataDir, "connections.db"));
  const counters = deps.counters ?? createMetricsCounters();
  const cronDeps: CronJobDeps = {
    store,
    agent,
    log: deps.log,
    counters,
    connectionTokenForAccount: (accountId) => async (provider) => connections.token(accountId, provider)
  };
  const githubClientId = (config.env.GITHUB_CLIENT_ID ?? "").trim();
  const githubScope = (config.env.GITHUB_OAUTH_SCOPE ?? "").trim() || GITHUB_DEFAULT_SCOPE;
  const github = deps.github ?? {
    startDeviceFlow: startGitHubDeviceFlow,
    pollDeviceFlow: pollGitHubDeviceFlow,
    verifyToken: verifyGitHubToken
  };
  const deviceFlows = new DeviceFlowStore();
  const channelAllowlist = deps.channelAllowlist ?? parseChannelAllowlist(config.env);

  // Abuse/cost limits (env-tunable; see docs/DEVELOPMENT.md). Windows
  // persist in the runtime store (attached below), so a restart does
  // not reset an attacker's budget. Defaults are set so normal
  // console/mobile use never trips.
  const limiter =
    deps.rateLimiter ??
    new RateLimiter(Date.now, (error) =>
      deps.log("rate-limit state write failed: " + (error instanceof Error ? error.message : String(error)))
    );
  const limits = {
    chatPerMinute: envLimit(config.env, "BLUD_RATE_CHAT_PER_MINUTE", 30),
    chatIpPerMinute: envLimit(config.env, "BLUD_RATE_CHAT_IP_PER_MINUTE", 120),
    registerPerHour: envLimit(config.env, "BLUD_RATE_REGISTER_PER_HOUR", 5),
    resendPerDay: envLimit(config.env, "BLUD_RATE_RESEND_PER_DAY", 5),
    resendIpPerDay: envLimit(config.env, "BLUD_RATE_RESEND_IP_PER_DAY", 20),
    googlePer15Minutes: envLimit(config.env, "BLUD_RATE_GOOGLE_PER_15_MINUTES", 20),
    resetPerDay: envLimit(config.env, "BLUD_RATE_RESET_PER_DAY", 5),
    resetIpPerDay: envLimit(config.env, "BLUD_RATE_RESET_IP_PER_DAY", 20)
  };
  const turnGate =
    deps.turnGate ??
    new TurnGate(
      envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS", 8),
      envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS_PER_ACCOUNT", 2)
    );
  // Webhook dedupe (provider message ids) and async processing queue.
  // Ack-first dispatch: verify+parse+dedupe happen synchronously, the
  // provider gets its 200/deferred answer immediately, turns run after.
  const webhookDedupe =
    deps.webhookDedupe ??
    new DedupeStore({
      onPersistError: (error) =>
        deps.log("dedupe state write failed: " + (error instanceof Error ? error.message : String(error)))
    });
  const pendingWebhooks = new Set<Promise<void>>();
  const trackWebhook = (work: Promise<void>): void => {
    pendingWebhooks.add(work);
    void work.finally(() => pendingWebhooks.delete(work));
  };

  // Idempotency-Key dedupe for POST /v1/sessions/:id/messages: a retried
  // request with the same key replays the stored response instead of
  // running the turn twice. Records persist in the runtime store (see
  // persistent-state.ts), TTL-bounded, keyed by a hash of
  // session+key; the session id rides along so session/account
  // deletion can purge the stored response bodies with the session.
  // Only "done" records reload after a restart: a "pending" record
  // from a dead process is an interrupted turn, and forgetting it lets
  // the retry run instead of answering 409 until the TTL.
  type IdempotencyRecord = {
    state: "pending" | "done";
    at: number;
    sessionId: string;
    status?: number;
    body?: unknown;
    events?: AgentEvent[];
    ms?: number;
  };
  interface IdempotencyEntry extends PersistedEntry, IdempotencyRecord {
    kind: "idempotency";
  }
  const idempotency = new Map<string, IdempotencyRecord>();
  const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
  const idempotencyBackend = storeStateBackend<IdempotencyEntry>(store, "idempotency");
  const idempotencyWriter = new StateWriter((error) =>
    deps.log("idempotency state write failed: " + (error instanceof Error ? error.message : String(error)))
  );
  const idempotencyForgetId = (id: string): void => {
    if (idempotency.delete(id)) {
      idempotencyWriter.write(() => idempotencyBackend.remove(id));
    }
  };
  const idempotencySet = (id: string, record: IdempotencyRecord): void => {
    idempotency.delete(id);
    idempotency.set(id, record);
    const entry: IdempotencyEntry = {
      id,
      kind: "idempotency",
      ...record,
      expiresAt: record.at + IDEMPOTENCY_TTL_MS
    };
    idempotencyWriter.write(() => idempotencyBackend.put(entry));
  };
  const idempotencyGet = (id: string): IdempotencyRecord | undefined => {
    const record = idempotency.get(id);
    if (!record) return undefined;
    if (Date.now() - record.at > IDEMPOTENCY_TTL_MS) {
      idempotencyForgetId(id);
      return undefined;
    }
    return record;
  };
  const idempotencyPrune = (): void => {
    const now = Date.now();
    for (const [id, record] of idempotency) {
      if (now - record.at > IDEMPOTENCY_TTL_MS) idempotencyForgetId(id);
    }
    while (idempotency.size > 1000) {
      idempotencyForgetId(idempotency.keys().next().value as string);
    }
  };
  /** Purge stored responses for deleted sessions (bodies included). */
  const idempotencyPurgeSessions = (sessionIds: ReadonlySet<string>): void => {
    for (const [id, record] of idempotency) {
      if (sessionIds.has(record.sessionId)) idempotencyForgetId(id);
    }
  };
  const idempotencyLoad = async (): Promise<void> => {
    const entries = await idempotencyBackend.load();
    const now = Date.now();
    const live = entries
      .filter(
        (entry) =>
          entry.state === "done" &&
          typeof entry.at === "number" &&
          now - entry.at <= IDEMPOTENCY_TTL_MS
      )
      .sort((a, b) => a.at - b.at);
    const liveIds = new Set(live.map((entry) => entry.id));
    for (const entry of entries) {
      if (!liveIds.has(entry.id)) {
        idempotencyWriter.write(() => idempotencyBackend.remove(entry.id));
      }
    }
    for (const entry of live) {
      if (!idempotency.has(entry.id)) {
        const { id: _id, kind: _kind, expiresAt: _expiresAt, ...record } = entry;
        idempotency.set(entry.id, record);
      }
    }
    idempotencyPrune();
  };

  // Attach durable state and load it. Requests await stateReady (see
  // the handler) so no webhook/turn is admitted against a half-loaded
  // dedupe or rate-limit map; a load failure logs and continues with
  // in-memory state rather than refusing to serve.
  const stateReady: Promise<void> = Promise.all([
    webhookDedupe.init(storeStateBackend<DedupeEntry>(store, "dedupe")),
    limiter.init(storeStateBackend<RateLimitEntry>(store, "rate")),
    idempotencyLoad()
  ]).then(
    () => undefined,
    (error) => {
      deps.log(
        "persisted runtime state failed to load, continuing in-memory: " +
          (error instanceof Error ? error.message : String(error))
      );
    }
  );
  const idempotencyTimer = setInterval(() => idempotencyPrune(), 60 * 1000);
  idempotencyTimer.unref?.();
  const flushState = async (): Promise<void> => {
    await Promise.all([webhookDedupe.flush(), limiter.flush(), idempotencyWriter.flush()]);
  };

  /**
   * The public URL a webhook was delivered to, for signature schemes that
   * sign the URL (Twilio). BLUD_PUBLIC_URL (public origin, e.g.
   * https://blud.example.com) wins; forwarded proto/host are honoured
   * only with BLUD_TRUST_PROXY=1 (otherwise they are attacker-controlled);
   * the fallback is http://<Host>.
   */
  const webhookUrl = (req: IncomingMessage, path: string, search: string): string => {
    const base = (config.env.BLUD_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
    if (base) return base + path + search;
    const host = req.headers.host ?? "localhost";
    if (config.env.BLUD_TRUST_PROXY === "1") {
      const first = (value: string | string[] | undefined): string | undefined =>
        (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim() || undefined;
      const proto = first(req.headers["x-forwarded-proto"]) ?? "http";
      const forwardedHost = first(req.headers["x-forwarded-host"]) ?? host;
      return proto + "://" + forwardedHost + path + search;
    }
    return "http://" + host + path + search;
  };

  const LOGIN_WINDOW_MS = 15 * 60 * 1000;
  const LOGIN_MAX_ATTEMPTS = 10;

  /**
   * Client IP for rate limiting. X-Forwarded-For is only honoured when
   * BLUD_TRUST_PROXY=1: without a trusted proxy in front, the header is
   * attacker-controlled and would defeat per-IP limits. Behind Modal
   * (or any proxy) without it, remoteAddress is the proxy, so per-IP
   * buckets are effectively global — the per-account limits still bind.
   */
  const clientIp = (req: IncomingMessage): string => {
    if (config.env.BLUD_TRUST_PROXY === "1") {
      const forwarded = req.headers["x-forwarded-for"];
      const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
      if (first) return first;
    }
    return req.socket.remoteAddress ?? "unknown";
  };

  const sendVerificationCode =
    deps.sendVerificationCode ??
    (async (email: string, code: string): Promise<void> => {
      if (config.mail.host.length === 0 || config.mail.from.length === 0) {
        throw new Error("email sending is not configured");
      }
      await sendMail(
        {
          host: config.mail.host,
          port: config.mail.port,
          user: config.mail.user,
          pass: config.mail.pass,
          from: config.mail.from
        },
        {
          to: email,
          subject: "Your blud verification code",
          text:
            "Your blud verification code is " + code + "\n\n" +
            "Enter it on the sign-in screen within 15 minutes.\n\n" +
            "If you did not create a blud account, you can ignore this email."
        }
      );
    });

  const sendPasswordResetCode =
    deps.sendPasswordResetCode ??
    (async (email: string, code: string): Promise<void> => {
      if (config.mail.host.length === 0 || config.mail.from.length === 0) {
        throw new Error("email sending is not configured");
      }
      await sendMail(
        { host: config.mail.host, port: config.mail.port, user: config.mail.user, pass: config.mail.pass, from: config.mail.from },
        {
          to: email,
          subject: "Your blud password reset code",
          text:
            "Your blud password reset code is " + code + "\n\n" +
            "Enter it on the reset screen within 15 minutes. Resetting revokes every signed-in session.\n\n" +
            "If you did not ask to reset your password, you can ignore this email."
        }
      );
    });

      const principal = (req: IncomingMessage): Principal => {
        if (config.apiKey.length > 0) {
          const header = req.headers["x-blud-key"];
          if (typeof header === "string" && keyMatches(header, config.apiKey)) return { kind: "operator" };
          if (keyMatches(bearer(req), config.apiKey)) return { kind: "operator" };
        }
        const account = accounts.authenticate(bearer(req));
        return account ? { kind: "account", account } : { kind: "anonymous" };
      };

      // A signed-in account that has OPTED IN to sharing gets its prompt/answer
      // pairs appended to data/training/shares.jsonl. The account id is stored
      // server-side so opt-out/deletion can remove the turns; the training
      // export strips it. No email is stored with the pair.
      const shareTurn = (req: IncomingMessage, prompt: string, reply: string): void => {
        const text = reply.trim();
        if (text.length === 0) return;
        const account = accounts.authenticate(bearer(req));
        if (!account || !accounts.sharingEnabled(account.id)) return;
        try {
          appendShare(config.dataDir, { id: newId("share"), createdAt: nowIso(), accountId: account.id, prompt, reply: text });
        } catch (error) {
          deps.log("could not write shared turn: " + (error instanceof Error ? error.message : String(error)));
        }
      };

  // Per-request token resolver handed to the agent: a turn may only use the
  // connections of the account that owns the session, and only when that
  // same account is the caller. Operator/channel turns get no token.
  const runOptionsFor = (
    req: IncomingMessage,
    session: SessionRecord
  ): { connectionToken?: (provider: string) => Promise<string | undefined> } => {
    const account = accounts.authenticate(bearer(req));
    if (!account || !session.accountId || session.accountId !== account.id) return {};
    return { connectionToken: async (provider: string) => connections.token(account.id, provider) };
  };

  /**
   * Admission control for one agent turn: per-caller and per-IP rate
   * limits plus the concurrent-turn gate. Returns a release function
   * and an AbortSignal that fires when the client disconnects (so a
   * closed tab stops burning model/tool time), or null after answering
   * 429. `callerKey` is the account id, "operator", or a channel scope.
   */
  const acquireTurn = (
    req: IncomingMessage,
    res: ServerResponse,
    callerKey: string
  ): { release: () => void; signal: AbortSignal } | null => {
    const byCaller = limiter.check("chat|" + callerKey, limits.chatPerMinute);
    if (!byCaller.allowed) {
      tooMany(res, byCaller.retryAfterMs, "too many messages, slow down a little");
      return null;
    }
    const byIp = limiter.check("chat-ip|" + clientIp(req), limits.chatIpPerMinute);
    if (!byIp.allowed) {
      tooMany(res, byIp.retryAfterMs, "too many messages, slow down a little");
      return null;
    }
    const release = turnGate.acquire(callerKey);
    if (!release) {
      tooMany(res, 5000, "too many conversations running at once, try again in a moment");
      return null;
    }
    limiter.record("chat|" + callerKey, 60 * 1000);
    limiter.record("chat-ip|" + clientIp(req), 60 * 1000);
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    return { release, signal: controller.signal };
  };

  const jsonLogs = (config.env.BLUD_LOG_FORMAT ?? "").trim().toLowerCase() === "json";

  /**
   * agent.run with metrics interception; every server turn goes through
   * here, and cron/socket turns through the same countedRun with the
   * same shared counters (see metrics.ts).
   */
  const runTurn: typeof agent.run = (sessionId, text, emit, options) =>
    countedRun(counters, agent, sessionId, text, emit, options);

  // Deep-health model probe, cached so a monitoring loop cannot hammer
  // the model endpoint. Shallow /healthz never probes anything.
  let deepCache: { at: number; ok: boolean; detail: string } | undefined;
  const probeModel = async (): Promise<{ ok: boolean; detail: string }> => {
    if (config.model.provider === "echo") return { ok: true, detail: "echo provider" };
    if (deepCache && Date.now() - deepCache.at < 5000) return deepCache;
    let result: { ok: boolean; detail: string };
    try {
      const response = await fetch(config.model.baseUrl.replace(/\/+$/, "") + "/models", {
        headers: config.model.apiKey ? { authorization: "Bearer " + config.model.apiKey } : {},
        signal: AbortSignal.timeout(2000)
      });
      result = response.ok
        ? { ok: true, detail: "model endpoint answered " + response.status }
        : { ok: false, detail: "model endpoint answered " + response.status };
    } catch (error) {
      result = { ok: false, detail: "model endpoint unreachable: " + (error instanceof Error ? error.message : String(error)) };
    }
    deepCache = { at: Date.now(), ...result };
    return result;
  };

  const serveStatic = (res: ServerResponse, pathname: string): boolean => {
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (relative.includes("..")) return false;
    const target = resolve(join(consoleDir, relative));
    if (!target.startsWith(resolve(consoleDir))) return false;
    if (!existsSync(target) || !statSync(target).isFile()) return false;
    res.writeHead(200, { "content-type": MIME[extname(target)] ?? "application/octet-stream" });
    createReadStream(target).pipe(res);
    return true;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
      const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    // Request id: propagate a sane caller-supplied x-request-id, else
    // mint one. Echoed on every response and carried in the request
    // log line so a client report can be matched to server logs.
    const suppliedId = req.headers["x-request-id"];
    const requestId =
      typeof suppliedId === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(suppliedId)
        ? suppliedId
        : newId("req");
    res.setHeader("x-request-id", requestId);
    counters.requests += 1;
    const requestStartedAt = Date.now();
    res.on("finish", () => {
      if (res.statusCode >= 500) counters.responses5xx += 1;
      else if (res.statusCode >= 400) counters.responses4xx += 1;
      else if (res.statusCode >= 200) counters.responses2xx += 1;
      const ms = Date.now() - requestStartedAt;
      // Method/path/status/duration only: never bodies, query strings,
      // emails or credentials. Path is the matched pathname, so session
      // ids in it are the one identifier logged (needed to debug).
      if (jsonLogs) {
        deps.log(JSON.stringify({
          ts: new Date().toISOString(), level: "info", msg: "request",
          requestId, method, path, status: res.statusCode, ms
        }));
      } else {
        deps.log(method + " " + path + " " + res.statusCode + " " + ms + "ms req=" + requestId);
      }
    });

    try {
      // No request is admitted against half-loaded dedupe/rate-limit/
      // idempotency state. The load is a local store read and
      // stateReady never rejects, so this only bites at startup.
      await stateReady;
      if (path === "/healthz") {
        // Public liveness/readiness only: ok, version, uptime (plus deep
        // ok booleans below). Model/chain/usage/backup/socket details are
        // operator-only, behind the same BLUD_API_KEY gate as /v1/metrics
        // — the console and mobile app need none of them.
        const operator = principal(req).kind === "operator";
        let extra: Record<string, unknown> = {};
        if (operator) {
          try {
            extra = deps.health?.() ?? {};
          } catch {
            extra = {};
          }
        }
        const base = operator
          ? {
              version: "0.0.0",
              store: config.store.kind,
              model: config.model.model,
              uptimeSeconds: Math.round(process.uptime()),
              ...extra
            }
          : { version: "0.0.0", uptimeSeconds: Math.round(process.uptime()) };
        // ?deep=1 additionally probes the store and the model endpoint
        // (2s timeout, 5s cache) and answers 503 when either is down,
        // for readiness checks that must not route to a broken box.
        // The shallow form stays dependency-free for liveness.
        if (url.searchParams.get("deep") === "1") {
          let storeOk = true;
          let storeDetail = "ok";
          try {
            await store.ping?.();
          } catch (error) {
            storeOk = false;
            storeDetail = error instanceof Error ? error.message : String(error);
          }
          const model = await probeModel();
          let backup = { ok: true, detail: "not wired" };
          try {
            backup = deps.backupStatus?.() ?? backup;
          } catch {
            backup = { ok: false, detail: "backup status unavailable" };
          }
          const ok = storeOk && model.ok && backup.ok;
          json(res, ok ? 200 : 503, {
            ok,
            ...base,
            checks: operator
              ? {
                  store: { ok: storeOk, detail: storeDetail },
                  model,
                  backup
                }
              : {
                  store: { ok: storeOk },
                  model: { ok: model.ok },
                  backup: { ok: backup.ok }
                }
          });
          return;
        }
        json(res, 200, { ok: true, ...base });
        return;
      }

      if (method === "GET" && !path.startsWith("/v1/")) {
        if (serveStatic(res, path)) return;
      }

      // The live Slack app posts to /api/slack/events. Keep that path and the
      // shorter /slack/events so a cutover only changes the host, never the
      // request URL Slack has stored.
      const slackAlias =
        method === "POST" &&
        (path === "/api/slack/events" || path === "/slack/events");

      if (!path.startsWith("/v1/") && !slackAlias) {
        json(res, 404, { error: "not found" });
        return;
      }

          /* ---- accounts: the app signs in here; no runtime API key needed */

          if (path === "/v1/auth/register" && method === "POST") {
            let body: { email?: unknown; password?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { email?: unknown; password?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            const password = typeof body.password === "string" ? body.password : "";
            const problem = accountInputProblem(email, password);
            if (problem) {
              json(res, 400, { error: problem });
              return;
            }
            // Registration costs a scrypt hash and an email; cap it per IP.
            const registerLimit = limiter.hit(
              "register|" + clientIp(req),
              limits.registerPerHour,
              60 * 60 * 1000
            );
            if (!registerLimit.allowed) {
              tooMany(res, registerLimit.retryAfterMs, "too many accounts created from here, try again later");
              return;
            }
            // Enumeration-safe: the answer is the same 202 whatever the
            // email's state — new, unverified, or already verified — so
            // this endpoint cannot be used to probe which emails have
            // accounts. Internally: a new email creates the account and
            // mails a code; an unverified email re-mails a code subject
            // to the resend cooldown and daily cap (password unchanged);
            // a verified email changes nothing and gets no mail.
            // registerAttempt pays one scrypt hash in every path, and
            // the mail is fire-and-forget, so timing does not separate
            // the paths either. A mail failure is logged, not answered:
            // reporting it only for registerable emails would reopen
            // the oracle, and the user can simply ask again.
            const outcome = accounts.registerAttempt(email, password);
            if (outcome === "verified") {
              deps.log("register attempt for an already-verified email; no code sent");
            } else if (
              outcome === "created" ||
              limiter.check("resend|" + email, limits.resendPerDay).allowed
            ) {
              const started = accounts.startVerification(email);
              if (started.ok) {
                if (outcome === "unverified") {
                  limiter.record("resend|" + email, 24 * 60 * 60 * 1000);
                }
                void sendVerificationCode(email, started.code).catch((error) => {
                  deps.log(
                    "verification email failed: " +
                      (error instanceof Error ? error.message : String(error))
                  );
                });
              }
              // Cooldown (code sent <60s ago): silently keep the
              // existing code; the generic answer covers it.
            }
            // The register/resend rate windows must survive a restart
            // even if the process dies right after this answer.
            await limiter.flush();
            json(res, 202, {
              ok: true,
              message: "If that email can be registered, a verification code is on its way."
            });
            return;
          }

          if (path === "/v1/auth/verify" && method === "POST") {
            let body: { email?: unknown; code?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { email?: unknown; code?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            const code = typeof body.code === "string" ? body.code.trim() : "";
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              json(res, 400, { error: "enter a valid email address" });
              return;
            }
            if (!/^\d{6}$/.test(code)) {
              json(res, 400, { error: "enter the 6-digit code from the email" });
              return;
            }
            const key = "verify|" + email + "|" + clientIp(req);
            const attempt = limiter.check(key, LOGIN_MAX_ATTEMPTS);
            if (!attempt.allowed) {
              tooMany(res, attempt.retryAfterMs, "too many attempts, try again later");
              return;
            }
            const result = accounts.verifyCode(email, code);
            if (!result.ok) {
              limiter.record(key, LOGIN_WINDOW_MS);
              json(res, 400, { error: "the code is wrong or has expired" });
              return;
            }
            limiter.clear(key);
            json(res, 200, result.session);
            return;
          }

          if (path === "/v1/auth/resend" && method === "POST") {
            let body: { email?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { email?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              json(res, 400, { error: "enter a valid email address" });
              return;
            }
            // Daily caps on top of the 60s cooldown, so a mailbox cannot
            // be bombed with codes. The per-account cap answers with the
            // same generic body as unknown emails (no probing oracle).
            const resendIp = limiter.hit(
              "resend-ip|" + clientIp(req),
              limits.resendIpPerDay,
              24 * 60 * 60 * 1000
            );
            if (!resendIp.allowed) {
              tooMany(res, resendIp.retryAfterMs, "too many codes requested, try again later");
              return;
            }
            if (!limiter.check("resend|" + email, limits.resendPerDay).allowed) {
              json(res, 200, { pending: true, message: "if that account needs verification, a new code is on its way" });
              return;
            }
            const started = accounts.startVerification(email);
            if (started.ok) limiter.record("resend|" + email, 24 * 60 * 60 * 1000);
            if (!started.ok) {
              if (started.reason === "cooldown") {
                json(res, 429, { error: "wait a minute before requesting another code" });
                return;
              }
              // Unknown or already-verified accounts get the same answer, so this
              // endpoint cannot be used to probe which emails have accounts.
              json(res, 200, { pending: true, message: "if that account needs verification, a new code is on its way" });
              return;
            }
            try {
              await sendVerificationCode(email, started.code);
            } catch (error) {
              deps.log("verification email failed: " + (error instanceof Error ? error.message : String(error)));
              json(res, 502, { error: "could not send the verification email, try again" });
              return;
            }
            json(res, 200, { pending: true, message: "a new code is on its way" });
            return;
          }


          if (path === "/v1/auth/password-reset/request" && method === "POST") {
            let body: { email?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { email?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              json(res, 400, { error: "enter a valid email address" });
              return;
            }
            // Enumeration-safe: the answer is identical whether or not the
            // account exists, is on cooldown, or hit its daily cap. Only the
            // per-IP cap answers 429 (it reveals nothing about the email).
            const generic = { pending: true, message: "if that email has an account, a reset code is on its way" };
            const resetIp = limiter.hit("reset-ip|" + clientIp(req), limits.resetIpPerDay, 24 * 60 * 60 * 1000);
            if (!resetIp.allowed) {
              tooMany(res, resetIp.retryAfterMs, "too many codes requested, try again later");
              return;
            }
            if (!limiter.check("reset|" + email, limits.resetPerDay).allowed) {
              json(res, 200, generic);
              return;
            }
            const code = accounts.startPasswordReset(email);
            if (code) {
              limiter.record("reset|" + email, 24 * 60 * 60 * 1000);
              try {
                await sendPasswordResetCode(email, code);
              } catch (error) {
                deps.log("password reset email to " + email + " failed: " + (error instanceof Error ? error.message : String(error)));
              }
            }
            json(res, 200, generic);
            return;
          }

          if (path === "/v1/auth/password-reset/confirm" && method === "POST") {
            let body: { email?: unknown; code?: unknown; password?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { email?: unknown; code?: unknown; password?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            const code = typeof body.code === "string" ? body.code.trim() : "";
            const password = typeof body.password === "string" ? body.password : "";
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              json(res, 400, { error: "enter a valid email address" });
              return;
            }
            if (!/^\d{6}$/.test(code)) {
              json(res, 400, { error: "enter the 6-digit code from the email" });
              return;
            }
            if (password.length < 8) {
              json(res, 400, { error: "password must be at least 8 characters" });
              return;
            }
            const key = "reset-confirm|" + email + "|" + clientIp(req);
            const attempt = limiter.check(key, LOGIN_MAX_ATTEMPTS);
            if (!attempt.allowed) {
              tooMany(res, attempt.retryAfterMs, "too many attempts, try again later");
              return;
            }
            if (!accounts.resetPassword(email, code, password)) {
              limiter.record(key, LOGIN_WINDOW_MS);
              json(res, 400, { error: "the code is wrong or has expired" });
              return;
            }
            limiter.clear(key);
            json(res, 200, { reset: true, message: "password updated - sign in with the new password" });
            return;
          }

          if (path === "/v1/auth/login" && method === "POST") {
            let body: { email?: unknown; password?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { email?: unknown; password?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            const password = typeof body.password === "string" ? body.password : "";
            const key = "login|" + email + "|" + clientIp(req);
            const attempt = limiter.check(key, LOGIN_MAX_ATTEMPTS);
            if (!attempt.allowed) {
              tooMany(res, attempt.retryAfterMs, "too many attempts, try again later");
              return;
            }
            const result = accounts.login(email, password);
            if (!result.ok) {
              if (result.reason === "unverified") {
                json(res, 403, {
                  error: "confirm your email first - enter the 6-digit code we emailed you",
                  code: "email_unverified"
                });
                return;
              }
              limiter.record(key, LOGIN_WINDOW_MS);
              json(res, 401, { error: "email or password is wrong" });
              return;
            }
            limiter.clear(key);
            json(res, 200, result.session);
            return;
          }

          if (path === "/v1/auth/google" && method === "POST") {
            let body: { accessToken?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { accessToken?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const accessToken = typeof body.accessToken === "string" ? body.accessToken : "";
            if (!accessToken) {
              json(res, 400, { error: "missing access token" });
              return;
            }
            const googleLimit = limiter.hit(
              "google|" + clientIp(req),
              limits.googlePer15Minutes,
              LOGIN_WINDOW_MS
            );
            if (!googleLimit.allowed) {
              tooMany(res, googleLimit.retryAfterMs, "too many attempts, try again later");
              return;
            }
            const supabaseUrl = (config.env.BLUD_SUPABASE_URL ?? SUPABASE_URL_DEFAULT).trim();
            const identity = await verifySupabaseToken(accessToken, supabaseUrl, config.env.BLUD_SUPABASE_JWT_SECRET);
            if (!identity) {
              json(res, 401, { error: "could not verify the google sign-in" });
              return;
            }
            const session = accounts.signInWithGoogle(identity.email, identity.sub);
            if (!session) {
              json(res, 409, { error: "that email is linked to a different Google account" });
              return;
            }
            json(res, 200, session);
            return;
          }

          if (path === "/v1/auth/me" && method === "GET") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            const details = accounts.details(account.id);
            json(res, 200, { account: details ?? account });
            return;
          }

          if (path === "/v1/account/sharing" && method === "GET") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, {
              sharing: accounts.sharingEnabled(account.id),
              noticeRequired: accounts.sharingNoticeRequired(account.id)
            });
            return;
          }

          if (path === "/v1/account/sharing/notice" && method === "POST") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            accounts.markSharingNoticeSeen(account.id);
            json(res, 200, { sharing: accounts.sharingEnabled(account.id), noticeRequired: false });
            return;
          }

          if (path === "/v1/account/sharing" && method === "PUT") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { sharing?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { sharing?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            if (typeof body.sharing !== "boolean") {
              json(res, 400, { error: "sharing must be a boolean" });
              return;
            }
            accounts.setSharing(account.id, body.sharing);
            // Turning sharing off deletes this account's previously shared
            // turns (the attributable ones; see sharing.ts).
            const deletedShares = body.sharing ? 0 : deleteSharesForAccount(config.dataDir, account.id);
            json(res, 200, { sharing: body.sharing, noticeRequired: false, deletedShares });
            return;
          }

          /* ---- account lifecycle: password, sessions, export, deletion ---- */

          if (path === "/v1/account/password" && method === "POST") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { currentPassword?: unknown; newPassword?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { currentPassword?: unknown; newPassword?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
            const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
            if (newPassword.length < 8) {
              json(res, 400, { error: "password must be at least 8 characters" });
              return;
            }
            const details = accounts.details(account.id);
            if (!details?.hasPassword) {
              json(res, 400, { error: "this account signs in with Google and has no password - use password reset to set one", code: "no_password" });
              return;
            }
            const key = "change-password|" + account.id + "|" + clientIp(req);
            const attempt = limiter.check(key, LOGIN_MAX_ATTEMPTS);
            if (!attempt.allowed) {
              tooMany(res, attempt.retryAfterMs, "too many attempts, try again later");
              return;
            }
            if (!accounts.changePassword(account.id, currentPassword, newPassword, bearer(req))) {
              limiter.record(key, LOGIN_WINDOW_MS);
              json(res, 401, { error: "current password is wrong" });
              return;
            }
            limiter.clear(key);
            json(res, 200, { changed: true, message: "password changed - other sessions were signed out" });
            return;
          }

          if (path === "/v1/account/sessions" && method === "GET") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, { sessions: accounts.listSessions(account.id, bearer(req)) });
            return;
          }

          if (path === "/v1/account/sessions/revoke-all" && method === "POST") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { keepCurrent?: unknown } = {};
            try {
              const raw = await readBody(req);
              if (raw.trim()) body = JSON.parse(raw) as { keepCurrent?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            accounts.revokeAllSessions(account.id, body.keepCurrent === true ? bearer(req) : undefined);
            json(res, 200, { revoked: true, keptCurrent: body.keepCurrent === true });
            return;
          }

          const accountSessionMatch = /^\/v1\/account\/sessions\/([A-Za-z0-9_-]+)$/.exec(path);
          if (accountSessionMatch && method === "DELETE") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            const removed = accounts.revokeSession(account.id, accountSessionMatch[1] as string);
            json(res, removed ? 200 : 404, { removed });
            return;
          }

          if (path === "/v1/account/export" && method === "GET") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            const details = accounts.details(account.id);
            const owned = (rows: { accountId?: string }[]) => rows.filter((row) => row.accountId === account.id);
            const [allSessions, allMemories, allJobs] = await Promise.all([
              store.list<SessionRecord & { id: string }>("sessions"),
              store.list<{ id: string; accountId?: string }>("memories"),
              store.list<JobRecord>(JOBS)
            ]);
            json(res, 200, {
              schemaVersion: 1,
              exportedAt: nowIso(),
              account: details
                ? { id: details.id, email: details.email, hasPassword: details.hasPassword, googleLinked: details.googleLinked }
                : { id: account.id, email: account.email },
              settings: { sharing: accounts.sharingEnabled(account.id) },
              connections: connections.status(account.id),
              sessions: owned(allSessions),
              memories: owned(allMemories),
              jobs: owned(allJobs),
              note: "Server-side data only. Phone-app transcripts live on the phone and are exported by the app itself; workspace files and connection tokens are not included."
            });
            return;
          }

          if (path === "/v1/account" && method === "DELETE") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { password?: unknown; googleAccessToken?: unknown; confirmation?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { password?: unknown; googleAccessToken?: unknown; confirmation?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            if (body.confirmation !== "DELETE") {
              json(res, 400, { error: "confirmation must be DELETE" });
              return;
            }
            // Re-authentication: password accounts prove the password;
            // Google-only accounts prove a fresh Google identity for the
            // same account. Neither is optional.
            const details = accounts.details(account.id);
            let reauthed = false;
            if (details?.hasPassword) {
              const key = "delete-account|" + account.id + "|" + clientIp(req);
              const attempt = limiter.check(key, LOGIN_MAX_ATTEMPTS);
              if (!attempt.allowed) {
                tooMany(res, attempt.retryAfterMs, "too many attempts, try again later");
                return;
              }
              reauthed = typeof body.password === "string" && accounts.checkPassword(account.id, body.password);
              if (!reauthed) limiter.record(key, LOGIN_WINDOW_MS);
            } else if (typeof body.googleAccessToken === "string" && body.googleAccessToken.length > 0) {
              const googleLimit = limiter.hit("google|" + clientIp(req), limits.googlePer15Minutes, LOGIN_WINDOW_MS);
              if (!googleLimit.allowed) {
                tooMany(res, googleLimit.retryAfterMs, "too many attempts, try again later");
                return;
              }
              const supabaseUrl = (config.env.BLUD_SUPABASE_URL ?? SUPABASE_URL_DEFAULT).trim();
              const identity = await verifySupabaseToken(body.googleAccessToken, supabaseUrl, config.env.BLUD_SUPABASE_JWT_SECRET);
              reauthed = Boolean(identity && identity.email.trim().toLowerCase() === account.email.trim().toLowerCase());
            }
            if (!reauthed) {
              json(res, 401, {
                error: details?.hasPassword ? "enter your password to delete the account" : "confirm with Google to delete the account",
                code: "reauth_required"
              });
              return;
            }
            // Cascade: owned sessions + scratch state, memories, jobs
            // (unscheduled first), connections, workspace, shared turns,
            // then the account row and its tokens.
            const ownedSessions = (await store.list<SessionRecord>("sessions")).filter((row) => row.accountId === account.id);
            for (const session of ownedSessions) {
              await store.remove("sessions", session.id);
              const state = await store.list<{ id: string; sessionId?: string }>("session_state");
              for (const row of state) {
                if (row.sessionId === session.id || row.id.startsWith(session.id + ":")) {
                  await store.remove("session_state", row.id);
                }
              }
            }
            // Stored idempotency responses for the deleted sessions
            // duplicate their reply bodies; purge them too.
            idempotencyPurgeSessions(new Set(ownedSessions.map((session) => session.id)));
            await idempotencyWriter.flush();
            const ownedMemories = (await store.list<{ id: string; accountId?: string }>("memories")).filter(
              (row) => row.accountId === account.id
            );
            for (const memory of ownedMemories) await store.remove("memories", memory.id);
            const ownedJobs = (await store.list<JobRecord>(JOBS)).filter((row) => row.accountId === account.id);
            for (const job of ownedJobs) {
              scheduler.unschedule(job.id);
              await store.remove(JOBS, job.id);
            }
            connections.clear(account.id);
            const deletedShares = deleteSharesForAccount(config.dataDir, account.id);
            await rm(agent.workspaceDirFor(account.id), { recursive: true, force: true }).catch((error) =>
              deps.log("workspace delete for " + account.id + " failed: " + String(error))
            );
            accounts.deleteAccount(account.id);
            await store.vacuum?.().catch((error) => deps.log("vacuum after account delete failed: " + String(error)));
            json(res, 200, {
              deleted: true,
              sessions: ownedSessions.length,
              memories: ownedMemories.length,
              jobs: ownedJobs.length,
              deletedShares
            });
            return;
          }

          /* ---- platform connections: GitHub and friends */

          if (path === "/v1/connections" && method === "GET") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, { providers: connections.status(account.id), githubClientId: githubClientId || null });
            return;
          }

          if (path === "/v1/connections/github/token" && method === "POST") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { token?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { token?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const token = typeof body.token === "string" ? body.token.trim() : "";
            if (token.length === 0) {
              json(res, 400, { error: "token is required" });
              return;
            }
            const user = await github.verifyToken(token);
            if (!user) {
              json(res, 400, { error: "GitHub rejected that token" });
              return;
            }
            const connection = connections.set(account.id, "github", token, user.login, user.scopes);
            json(res, 200, { provider: "github", connected: true, login: connection.login });
            return;
          }

          if (path === "/v1/connections/github/device/start" && method === "POST") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            if (!githubClientId) {
              json(res, 400, { error: "GitHub sign-in is not configured on this server; connect with a personal access token instead." });
              return;
            }
            try {
              const started = await github.startDeviceFlow(githubClientId, githubScope);
              // The device_code stays server-side, bound to this account;
              // the client polls with the opaque flow id only.
              const flowId = deviceFlows.create(account.id, started.deviceCode, started.expiresIn);
              json(res, 200, {
                flowId,
                userCode: started.userCode,
                verificationUri: started.verificationUri,
                expiresIn: started.expiresIn,
                interval: started.interval
              });
            } catch (error) {
              json(res, 502, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
          }

          if (path === "/v1/connections/github/device/poll" && method === "POST") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            if (!githubClientId) {
              json(res, 400, { error: "GitHub sign-in is not configured on this server" });
              return;
            }
            let body: { flowId?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { flowId?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const flowId = typeof body.flowId === "string" ? body.flowId : "";
            if (!flowId) {
              json(res, 400, { error: "flowId is required" });
              return;
            }
            // Only the account that started the flow may poll it; unknown,
            // expired and other accounts' flows answer identically.
            const deviceCode = deviceFlows.lookup(flowId, account.id);
            if (!deviceCode) {
              json(res, 400, { error: "that GitHub sign-in flow has expired, start again" });
              return;
            }
            try {
              const polled = await github.pollDeviceFlow(githubClientId, deviceCode);
              if (polled.state !== "connected") {
                if (polled.state === "expired" || polled.state === "denied") deviceFlows.consume(flowId);
                json(res, 200, { state: polled.state });
                return;
              }
              deviceFlows.consume(flowId);
              const user = await github.verifyToken(polled.token);
              if (!user) {
                json(res, 502, { error: "GitHub returned a token that could not be verified" });
                return;
              }
              const scopes = polled.scopes.length > 0 ? polled.scopes : user.scopes;
              const connection = connections.set(account.id, "github", polled.token, user.login, scopes);
              json(res, 200, { state: "connected", provider: "github", connected: true, login: connection.login });
            } catch (error) {
              json(res, 502, { error: error instanceof Error ? error.message : String(error) });
            }
            return;
          }

          if (path === "/v1/connections/github" && method === "DELETE") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, { removed: connections.remove(account.id, "github") });
            return;
          }

          if (path === "/v1/auth/logout" && method === "POST") {
            accounts.logout(bearer(req));
            res.writeHead(204);
            res.end();
            return;
          }

          // Everything below needs a principal, except channel metadata
          // (the console's bootstrap, holds no secrets) and channel
          // webhooks, whose providers cannot present our credentials and
          // are authenticated by the adapter's own verify() instead.
          const who = principal(req);
          const channelMatch = /^\/v1\/channels\/([a-z0-9-]+)$/.exec(path);
          const webhookMatch = /^\/v1\/webhooks\/([a-z0-9-]+)$/.exec(path);
          const webhookChannel = webhookMatch ? webhookMatch[1] : slackAlias ? "slack" : undefined;
          const publicRead = method === "GET" && path === "/v1/channels";
          const isWebhook =
            webhookChannel !== undefined &&
            (method === "POST" || (method === "GET" && webhookChannel === "whatsapp"));
          if (!publicRead && !isWebhook && who.kind === "anonymous") {
            json(res, 401, { error: "sign in first" });
            return;
          }
          // Operator-only surface: channel toggles and whole-runtime data
          // export/deletion. Accounts get 403, never operator powers.
          const operatorOnly =
            (channelMatch !== null && (method === "POST" || method === "PATCH")) ||
            (path === "/v1/data/export" && method === "GET") ||
            (path === "/v1/data" && method === "DELETE") ||
            (path === "/v1/metrics" && method === "GET");
          if (operatorOnly && who.kind !== "operator") {
            json(res, 403, { error: "operator api key required" });
            return;
          }

      /* ---- channels */

      if (path === "/v1/channels" && method === "GET") {
        json(res, 200, { channels: await channels.list() });
        return;
      }

      if (channelMatch && (method === "POST" || method === "PATCH")) {
        const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
        if (typeof body.enabled !== "boolean") {
          json(res, 400, { error: "enabled must be a boolean" });
          return;
        }
        const definition = await channels.setEnabled(channelMatch[1] ?? "", body.enabled);
        json(res, 200, { channel: { ...definition, enabled: body.enabled } });
        return;
      }

      /* ---- introspection */

      if (path === "/v1/skills" && method === "GET") {
        json(res, 200, { skills: skills.listSkills() });
        return;
      }

      if (path === "/v1/tools" && method === "GET") {
        json(res, 200, { tools: tools.specs() });
        return;
      }

      // Operator-only process metrics: counts only, no content. Turn
      // and tool counters are the shared process counters, so cron and
      // Slack-socket turns count too when main.ts wires them (request
      // counters are HTTP-only by nature); model usage and socket
      // state ride along from deps.health when wired.
      if (path === "/v1/metrics" && method === "GET") {
        const [sessions, memories, jobs] = await Promise.all([
          store.list("sessions"),
          store.list("memories"),
          store.list(JOBS)
        ]);
        let extra: Record<string, unknown> = {};
        try {
          extra = deps.health?.() ?? {};
        } catch {
          extra = {};
        }
        json(res, 200, {
          uptimeSeconds: Math.round(process.uptime()),
          startedAt: counters.startedAt,
          store: config.store.kind,
          model: config.model.model,
          accounts: accounts.count(),
          sessions: sessions.length,
          memories: memories.length,
          jobs: jobs.length,
          jobsScheduled: scheduler.list().length,
          channelsRegistered: [...adapters.keys()],
          pendingWebhooks: pendingWebhooks.size,
          requests: counters.requests,
          responses: {
            "2xx": counters.responses2xx,
            "4xx": counters.responses4xx,
            "5xx": counters.responses5xx
          },
          turns: counters.turns,
          turnErrors: counters.turnErrors,
          toolCalls: counters.toolCalls,
          toolErrors: counters.toolErrors,
          ...extra
        });
        return;
      }

      /* ---- sessions */

      if (path === "/v1/sessions" && method === "GET") {
        const sessions = (await agent.listSessions())
          .filter((session) => sessionVisible(who, session) && session.messages.length > 0)
          .slice(0, 50)
          .map((session) => {
            const firstUser = session.messages.find((message) => message.role === "user");
            const preview = firstUser
              ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 80)
              : "";
            return {
              id: session.id,
              channel: session.channel,
              updatedAt: session.updatedAt,
              messages: session.messages.length,
              preview
            };
          });
        json(res, 200, { sessions });
        return;
      }

      if (path === "/v1/sessions" && method === "POST") {
        const body = JSON.parse(await readBody(req)) as { channel?: string; externalId?: string; skills?: string[] };
        if (typeof body.channel !== "string") {
          json(res, 400, { error: "channel is required" });
          return;
        }
        const session = await agent.createSession(
          body.channel,
          body.externalId,
          body.skills ?? [],
          who.kind === "account" ? who.account.id : undefined
        );
        json(res, 201, { session: { id: session.id, channel: session.channel } });
        return;
      }

      const sessionMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)$/.exec(path);
      if (sessionMatch && method === "GET") {
        const session = await agent.getSession(sessionMatch[1] as string);
        // 404, not 403: another account's session must not be enumerable.
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        json(res, 200, { session });
        return;
      }

      if (sessionMatch && method === "DELETE") {
        const sessionId = sessionMatch[1] as string;
        const session = await agent.getSession(sessionId);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        await store.remove("sessions", sessionId);
        const state = await store.list<{ id: string; sessionId?: string }>("session_state");
        for (const row of state) {
          if (row.sessionId === sessionId || row.id.startsWith(sessionId + ":")) await store.remove("session_state", row.id);
        }
        // Stored idempotency responses duplicate this session's reply
        // bodies; they go with the session.
        idempotencyPurgeSessions(new Set([sessionId]));
        await idempotencyWriter.flush();
        json(res, 200, { removed: true, sessionId });
        return;
      }

      /* ---- workspace file download (documents the media tools created) */

      // Authenticated exactly like the session routes above: the principal
      // gate already turned anonymous callers away with 401. An account can
      // only ever reach its own workspace; the operator (API key) reaches
      // the operator-scope workspace, never an account's files under it.
      if (path === "/v1/files/download" && method === "GET") {
        const requested = url.searchParams.get("path") ?? "";
        if (requested.length === 0) {
          json(res, 400, { error: "path is required" });
          return;
        }
        const root = agent.workspaceDirFor(who.kind === "account" ? who.account.id : undefined);
        // 404, not 403, for escapes and misses alike: what lives outside
        // (or in another account's workspace) must not be enumerable.
        let target: string;
        try {
          target = await resolveWithinReal(root, requested);
        } catch (error) {
          if (error instanceof PathGuardError) {
            json(res, 404, { error: "unknown file" });
            return;
          }
          throw error;
        }
        const info = await stat(target).catch(() => undefined);
        if (!info?.isFile()) {
          json(res, 404, { error: "unknown file" });
          return;
        }
        if (who.kind === "operator") {
          // Account workspaces live under <root>/accounts; a symlink in the
          // operator workspace must not become a route into one either, so
          // compare real paths, not the requested string.
          const [realRoot, realTarget] = await Promise.all([
            realpath(root).catch(() => resolve(root)),
            realpath(target).catch(() => target)
          ]);
          const rel = relative(realRoot, realTarget);
          if (rel === "accounts" || rel.startsWith("accounts" + sep)) {
            json(res, 404, { error: "unknown file" });
            return;
          }
        }
        const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
        if (info.size > MAX_DOWNLOAD_BYTES) {
          json(res, 413, { error: "file is too large to download" });
          return;
        }
        const DOWNLOAD_MIME: Record<string, string> = {
          ".md": "text/markdown; charset=utf-8",
          ".txt": "text/plain; charset=utf-8",
          ".html": "text/html; charset=utf-8",
          ".csv": "text/csv; charset=utf-8",
          ".json": "application/json",
          ".svg": "image/svg+xml",
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".pdf": "application/pdf"
        };
        const filename = basename(target).replace(/["\\\r\n]/g, "_") || "download";
        res.writeHead(200, {
          "content-type": DOWNLOAD_MIME[extname(target).toLocaleLowerCase()] ?? "application/octet-stream",
          "content-length": info.size,
          "content-disposition":
            'attachment; filename="' + filename + '"; filename*=UTF-8\'\'' + encodeURIComponent(filename),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff"
        });
        const stream = createReadStream(target);
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
      }

      /* ---- operator data export and deletion */

      if (path === "/v1/data/export" && method === "GET") {
        const tables = Object.fromEntries(
          await Promise.all(
            EXPORT_TABLES.map(async (table) => [table, await store.list<Entity>(table)] as const)
          )
        );
        json(res, 200, {
          schemaVersion: 1,
          exportedAt: nowIso(),
          store: config.store.kind,
          workspaceExcluded: true,
          tables
        });
        return;
      }

      if (path === "/v1/data" && method === "DELETE") {
        const body = JSON.parse(await readBody(req)) as { confirmation?: string };
        if (body.confirmation !== DELETE_ALL_CONFIRMATION) {
          json(res, 400, { error: "confirmation must be " + DELETE_ALL_CONFIRMATION });
          return;
        }
        for (const entry of scheduler.list()) scheduler.unschedule(entry.id);
        // runtime_state (dedupe/rate/idempotency) is operational state,
        // excluded from the export, but delete-all must still erase it:
        // idempotency records duplicate response bodies. Flush queued
        // writes first so none lands after the drop and resurrects a
        // row, then forget the in-memory copies too.
        await flushState();
        webhookDedupe.clearAll();
        limiter.clearAll();
        idempotency.clear();
        await flushState();
        for (const table of EXPORT_TABLES) await store.drop(table);
        await store.drop(RUNTIME_STATE_TABLE);
        // Physically erase: checkpoint + VACUUM (SQLite) / compaction
        // (file) so deleted bytes do not linger in freelist/WAL pages.
        await store.vacuum?.().catch((error) => deps.log("vacuum after delete-all failed: " + String(error)));
        json(res, 200, { removed: true, tables: [...EXPORT_TABLES, RUNTIME_STATE_TABLE] });
        return;
      }

      const messageMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/messages$/.exec(path);
      if (messageMatch && method === "POST") {
        const sessionId = messageMatch[1] as string;
        const body = JSON.parse(await readBody(req)) as { text?: string };
        const session = await agent.getSession(sessionId);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          json(res, 400, { error: "text is required" });
          return;
        }
        const wantsStream = (req.headers.accept ?? "").includes("text/event-stream");

        // Idempotency-Key: the SDK generates one per logical send and
        // reuses it across retries, so a retry after a timeout/429 must
        // not run the turn twice. Same key + session within the TTL
        // replays the stored response; while the first attempt is still
        // running it answers 409. Checked before admission control so a
        // replay costs no rate/gate budget.
        const idempotencyHeader = req.headers["idempotency-key"];
        const idempotencyKey =
          typeof idempotencyHeader === "string" && idempotencyHeader.trim().length > 0
            ? idempotencyHeader.trim()
            : undefined;
        if (idempotencyKey && idempotencyKey.length > 200) {
          json(res, 400, { error: "idempotency-key too long" });
          return;
        }
        const idemStoreKey = idempotencyKey
          ? stateKeyId("idempotency", sessionId + ":" + idempotencyKey)
          : undefined;
        if (idemStoreKey) {
          const existing = idempotencyGet(idemStoreKey);
          if (existing?.state === "pending") {
            json(res, 409, { error: "a request with this idempotency-key is already in progress" });
            return;
          }
          if (existing?.state === "done") {
            if (wantsStream && existing.events) {
              res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
                "x-accel-buffering": "no"
              });
              res.write(":open\n\n");
              for (const event of existing.events) {
                res.write("event: " + event.type + "\n");
                res.write("data: " + JSON.stringify(event) + "\n\n");
              }
              res.write("event: done\ndata: {\"ms\":" + (existing.ms ?? 0) + "}\n\n");
              res.end();
            } else {
              json(res, existing.status ?? 200, existing.body);
            }
            return;
          }
          // Synchronous check-and-set: no await between get and set.
          idempotencySet(idemStoreKey, { state: "pending", at: Date.now(), sessionId });
          idempotencyPrune();
          // The pending marker must be durable before the turn runs,
          // so a restart mid-turn is distinguishable from never-seen
          // (and the done record queued after it cannot overtake it).
          await idempotencyWriter.flush();
        }
        const idemDone = async (
          status: number,
          responseBody: unknown,
          events?: AgentEvent[],
          ms?: number
        ): Promise<void> => {
          if (idemStoreKey) {
            idempotencySet(idemStoreKey, {
              state: "done",
              at: Date.now(),
              sessionId,
              status,
              body: responseBody,
              ...(events ? { events } : {}),
              ...(ms !== undefined ? { ms } : {})
            });
            // Durable before the answer: a retry after a restart must
            // replay this response, not rerun the turn.
            await idempotencyWriter.flush();
          }
        };
        const idemForget = async (): Promise<void> => {
          // A failed turn may be retried with the same key.
          if (idemStoreKey) {
            idempotencyForgetId(idemStoreKey);
            await idempotencyWriter.flush();
          }
        };

        const turn = acquireTurn(req, res, who.kind === "account" ? who.account.id : "operator");
        if (!turn) {
          await idemForget();
          return;
        }
        if (!wantsStream) {
          try {
            const events: AgentEvent[] = await runTurn(sessionId, body.text, () => undefined, {
              ...runOptionsFor(req, session),
              signal: turn.signal
            });
            const lastReply = [...events].reverse().find(
              (event): event is Extract<AgentEvent, { type: "message" }> => event.type === "message" && event.message.role === "assistant"
            );
            shareTurn(req, body.text, lastReply ? lastReply.message.content : "");
            if (events.some((event) => event.type === "error")) await idemForget();
            else await idemDone(200, { events }, events);
            json(res, 200, { events });
          } catch (error) {
            await idemForget();
            throw error;
          } finally {
            turn.release();
          }
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no"
        });
        res.write(":open\n\n");
        const startedAt = Date.now();
        let reply = "";
        const collected: AgentEvent[] = [];
        const send = (event: AgentEvent) => {
          collected.push(event);
          if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
          if (res.writableEnded) return;
          res.write("event: " + event.type + "\n");
          res.write("data: " + JSON.stringify(event) + "\n\n");
        };
        // A CPU generation can run past a proxy's idle limit (Cloudflare cuts at
        // 100s), so keep bytes flowing while the model thinks.
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(":ping\n\n");
        }, 5000);
        try {
          await runTurn(sessionId, body.text, send, {
            ...runOptionsFor(req, session),
            signal: turn.signal
          });
          shareTurn(req, body.text, reply);
          const ms = Date.now() - startedAt;
          if (collected.some((event) => event.type === "error")) await idemForget();
          else await idemDone(200, { events: collected }, collected, ms);
          if (!res.writableEnded) res.write("event: done\ndata: {\"ms\":" + ms + "}\n\n");
        } catch (error) {
          await idemForget();
          if (!res.writableEnded) {
            res.write("event: error\ndata: " + JSON.stringify({ error: String(error) }) + "\n\n");
          }
        } finally {
          clearInterval(heartbeat);
          turn.release();
        }
        res.end();
        return;
      }

      /* ---- one-shot chat over the API channel */

      if (path === "/v1/chat" && method === "POST") {
        const body = JSON.parse(await readBody(req)) as { text?: string; sessionId?: string; skills?: string[] };
        if (typeof body.text !== "string") {
          json(res, 400, { error: "text is required" });
          return;
        }
        const turn = acquireTurn(req, res, who.kind === "account" ? who.account.id : "operator");
        if (!turn) return;
        const session = body.sessionId
          ? await agent.getSession(body.sessionId)
          : await agent.createSession(
              "api",
              undefined,
              body.skills ?? [],
              who.kind === "account" ? who.account.id : undefined
            );
        if (!session || !sessionVisible(who, session)) {
          turn.release();
          json(res, 404, { error: "unknown session" });
          return;
        }
        if ((req.headers.accept ?? "").includes("text/event-stream")) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no"
          });
          res.write(":open\n\n");
              const startedAt = Date.now();
              const heartbeat = setInterval(() => {
                if (!res.writableEnded) res.write(":ping\n\n");
              }, 5000);
              let reply = "";
              try {
                await runTurn(session.id, body.text, (event) => {
                  if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
                  if (res.writableEnded) return;
                  res.write("event: " + event.type + "\n");
                  res.write("data: " + JSON.stringify(event) + "\n\n");
                }, { ...runOptionsFor(req, session), signal: turn.signal });
                shareTurn(req, body.text, reply);
                if (!res.writableEnded) res.write("event: done\ndata: {\"ms\":" + (Date.now() - startedAt) + "}\n\n");
              } catch (error) {
            if (!res.writableEnded) {
              res.write("event: error\ndata: " + JSON.stringify({ error: String(error) }) + "\n\n");
            }
          } finally {
            clearInterval(heartbeat);
            turn.release();
          }
          res.end();
          return;
        }

        try {
          const events: AgentEvent[] = await runTurn(session.id, body.text, () => undefined, {
            ...runOptionsFor(req, session),
            signal: turn.signal
          });
          const replies = events.filter((event): event is Extract<AgentEvent, { type: "message" }> => event.type === "message");
          const last = [...replies].reverse().find((event) => event.message.role === "assistant");
          shareTurn(req, body.text, last ? last.message.content : "");
          json(res, 200, {
            sessionId: session.id,
            reply: last ? last.message.content : "",
            toolCalls: events.filter((event) => event.type === "tool_result").length,
            events: events.length
          });
        } finally {
          turn.release();
        }
        return;
      }

      /* ---- scheduler jobs */

      if (path === "/v1/jobs" && method === "GET") {
        const jobs = (await store.list<JobRecord>(JOBS)).filter((job) => jobVisible(who, job));
        const visibleIds = new Set(jobs.map((job) => job.id));
        json(res, 200, {
          jobs,
          scheduled: scheduler.list().filter((entry) => visibleIds.has(entry.id))
        });
        return;
      }

      if (path === "/v1/jobs" && method === "POST") {
        const body = JSON.parse(await readBody(req)) as { name?: string; expression?: string; prompt?: string };
        if (typeof body.expression !== "string" || typeof body.prompt !== "string") {
          json(res, 400, { error: "expression and prompt are required" });
          return;
        }
        const job: JobRecord = {
          id: newId("job"),
          ...(who.kind === "account" ? { accountId: who.account.id } : {}),
          name: body.name ?? "job",
          expression: body.expression,
          prompt: body.prompt,
          enabled: true,
          createdAt: nowIso()
        };
        try {
          scheduler.schedule(job.id, job.expression, () => runCronJob(cronDeps, job.id), {
            skipCurrentMinute: true
          });
        } catch (error) {
          json(res, 400, { error: "invalid cron expression: " + (error as Error).message });
          return;
        }
        await store.put(JOBS, job);
        json(res, 201, { job });
        return;
      }

      const jobMatch = /^\/v1\/jobs\/([A-Za-z0-9_-]+)$/.exec(path);
      if (jobMatch && method === "DELETE") {
        const id = jobMatch[1] as string;
        const job = await store.get<JobRecord>(JOBS, id);
        if (!job || !jobVisible(who, job)) {
          json(res, 404, { removed: false });
          return;
        }
        scheduler.unschedule(id);
        const existed = await store.remove(JOBS, id);
        json(res, existed ? 200 : 404, { removed: existed });
        return;
      }

      /* ---- channel webhooks (adapter-verified, no principal required) */

      // WhatsApp registration handshake: Meta GETs hub.challenge and
      // expects it echoed back, but only when hub.verify_token matches
      // WHATSAPP_VERIFY_TOKEN. Unset token fails closed — there is no
      // default anyone could guess.
      if (webhookChannel === "whatsapp" && method === "GET") {
        const adapter = adapters.get("whatsapp");
        if (!adapter) {
          json(res, 404, { error: "no adapter for whatsapp" });
          return;
        }
        if (!(await channels.isEnabled("whatsapp"))) {
          json(res, 403, { error: "channel disabled: whatsapp" });
          return;
        }
        const verifyToken = (config.env.WHATSAPP_VERIFY_TOKEN ?? "").trim();
        const mode = url.searchParams.get("hub.mode");
        const supplied = url.searchParams.get("hub.verify_token") ?? "";
        const challenge = url.searchParams.get("hub.challenge");
        if (!verifyToken || mode !== "subscribe" || !keyMatches(supplied, verifyToken)) {
          json(res, 403, { error: "whatsapp verification failed" });
          return;
        }
        if (!challenge) {
          json(res, 400, { error: "missing hub.challenge" });
          return;
        }
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end(challenge);
        return;
      }

      if (webhookChannel && method === "POST") {
        const channelId = webhookChannel;
        const adapter = adapters.get(channelId);
        if (!adapter) {
          json(res, 404, { error: "no adapter for " + channelId });
          return;
        }
        if (!(await channels.isEnabled(channelId))) {
          json(res, 403, { error: "channel disabled: " + channelId });
          return;
        }

        const raw = await readBody(req);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers.set(key, value);
          else if (Array.isArray(value)) headers.set(key, value.join(","));
        }

        // Ack-first dispatch, in three synchronous phases so a provider
        // retry after a 429 can still deliver everything: (1) verify +
        // parse + classify (allowlist, dedupe peek, rate check) with no
        // state mutated, (2) acquire turn-gate slots for the whole batch
        // or answer 429, (3) mark dedupe + record rate, ack, and process
        // each message asynchronously with per-message isolation.
        try {
          await adapter.verify(headers, raw, webhookUrl(req, path, url.search));
        } catch (error) {
          json(res, 401, { error: (error as Error).message });
          return;
        }

        let handshake: Record<string, unknown> | undefined;
        try {
          handshake = adapter.handshake?.(raw);
        } catch {
          handshake = undefined; // non-JSON body (Twilio form): no handshake
        }
        if (handshake) {
          json(res, 200, handshake);
          return;
        }
        // Slack url_verification fallback for adapters without handshake().
        let parsedRaw: { type?: string; challenge?: string } = {};
        try {
          parsedRaw = JSON.parse(raw || "{}") as { type?: string; challenge?: string };
        } catch {
          /* not JSON: no handshake */
        }
        if (parsedRaw.type === "url_verification") {
          json(res, 200, { challenge: parsedRaw.challenge ?? "" });
          return;
        }

        let ack: { body: Record<string, unknown>; process?: boolean } | undefined;
        try {
          ack = adapter.ack?.(raw);
        } catch {
          ack = undefined;
        }

        let inbound: InboundMessage[];
        try {
          inbound = await adapter.parse(headers, raw);
        } catch (error) {
          deps.log("channel " + channelId + ": parse failed: " + (error as Error).message);
          json(res, 400, { error: "could not parse webhook payload" });
          return;
        }

        interface QueuedTurn {
          message: InboundMessage;
          scope: string;
          release: () => void;
        }
        const candidates: { message: InboundMessage; scope: string }[] = [];
        let dropped = 0;
        let duplicates = 0;
        const pendingByScope = new Map<string, number>();
        for (const message of inbound) {
          // Sender trust: with an allowlist configured for this channel,
          // unlisted senders are dropped silently — logged, no reply, so
          // the configuration is not leaked to them.
          if (!senderAllowed(channelAllowlist, channelId, message.userId)) {
            dropped += 1;
            deps.log(
              "channel " + channelId + ": dropped message from unlisted sender " + (message.userId ?? "(unknown)")
            );
            continue;
          }
          if (message.dedupeId && webhookDedupe.has(channelId + ":" + message.dedupeId)) {
            duplicates += 1;
            continue;
          }
          // Each sender runs in their own scope: isolated workspace and
          // memories, no account privileges, no connection token, and no
          // schedule_create (unattended recurring turns are not a channel
          // sender's to create).
          const scope = channelScopeId(channelId, message.userId, message.externalId);
          const alreadyPending = pendingByScope.get(scope) ?? 0;
          if (!limiter.check("chat|" + scope, Math.max(0, limits.chatPerMinute - alreadyPending)).allowed) {
            dropped += 1;
            deps.log("channel " + channelId + ": dropped message from " + scope + " (rate limit)");
            continue;
          }
          pendingByScope.set(scope, alreadyPending + 1);
          candidates.push({ message, scope });
        }

        const queued: QueuedTurn[] = [];
        for (const candidate of candidates) {
          const release = turnGate.acquire(candidate.scope);
          if (!release) {
            for (const held of queued) held.release();
            // Busy: 429 lets the provider retry instead of losing it.
            // Nothing was marked deduped or rate-recorded, so the retry
            // delivers the whole batch again.
            tooMany(res, 5000, "busy");
            return;
          }
          queued.push({ ...candidate, release });
        }
        for (const turn of queued) {
          if (turn.message.dedupeId) webhookDedupe.mark(channelId + ":" + turn.message.dedupeId);
          limiter.record("chat|" + turn.scope, 60 * 1000);
        }
        // Dedupe marks and rate records must be durable before the
        // ack: if the process dies after acking, the provider's retry
        // (or its absence) must not turn into a second run.
        await Promise.all([webhookDedupe.flush(), limiter.flush()]);

        const processTurn = async (turn: QueuedTurn): Promise<void> => {
          const { message, scope, release } = turn;
          try {
            const session = await agent.sessionFor(channelId, message.externalId, ["computer"], scope);
            let reply = "";
            let turnError: string | undefined;
            await runTurn(
              session.id,
              message.text,
              (event) => {
                if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
                // The agent reports model failures as error events, not
                // throws; either way the user gets a failure notice.
                if (event.type === "error") turnError = event.message;
              },
              { excludeTools: ["schedule_create", "reminder_create", "schedule_list", "schedule_delete", "delegate", "delegate_parallel"] }
            );
            if (turnError) throw new Error(turnError);
            if (reply.trim().length > 0) await adapter.send(message.replyTo, reply, message.threadId);
            else throw new Error("empty reply");
          } catch (error) {
            // Per-message isolation: one failure neither 500s the batch
            // (already acked) nor blocks the other messages. Best-effort
            // failure notice so the user is not left with silence.
            deps.log(
              "channel " + channelId + ": turn failed for " + message.externalId + ": " +
                (error instanceof Error ? error.message : String(error))
            );
            try {
              await adapter.send(
                message.replyTo,
                "Sorry — something went wrong handling that message. Please try again.",
                message.threadId
              );
            } catch (noticeError) {
              deps.log(
                "channel " + channelId + ": failure notice failed: " +
                  (noticeError instanceof Error ? noticeError.message : String(noticeError))
              );
            }
          } finally {
            release();
          }
        };
        for (const turn of queued) trackWebhook(processTurn(turn));

        // Discord's deferred response (ack.process) is the whole body;
        // other providers get the accepted/dropped accounting.
        json(res, 200, ack?.process ? ack.body : { accepted: queued.length, dropped, duplicates });
        return;
      }

      json(res, 404, { error: "not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.log("request failed: " + method + " " + path + ": " + message);
      if (res.headersSent) {
        res.end();
        return;
      }
      json(res, 500, { error: message });
    }
  });

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  const runtimeServer = server as RuntimeServer;
  runtimeServer.drainWebhooks = async (): Promise<void> => {
    while (pendingWebhooks.size > 0) {
      await Promise.allSettled([...pendingWebhooks]);
    }
  };
  runtimeServer.ready = () => stateReady;
  runtimeServer.flushState = flushState;
  // close() first lands queued state writes and stops the prune
  // timers, then closes the listener: a caller that closes the server
  // and then the store (shutdown, tests) must not race writes that
  // were still queued behind the last response.
  const originalClose = server.close.bind(server);
  runtimeServer.close = ((callback?: (error?: Error) => void) => {
    void (async () => {
      clearInterval(idempotencyTimer);
      await Promise.allSettled([webhookDedupe.close(), limiter.close(), idempotencyWriter.flush()]);
      originalClose(callback);
    })();
    return runtimeServer;
  }) as RuntimeServer["close"];
  return runtimeServer;
}

export type { SessionRecord };
