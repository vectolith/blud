import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createReadStream, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { brotliCompressSync, constants as zlibConstants, createGzip, gzipSync } from "node:zlib";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP } from "node:net";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { PathGuardError, resolveWithinReal } from "@blud/computer/fs.js";
import { isBlockedAddress } from "@blud/computer/http.js";
import {
  friendlyModelError,
  type Agent,
  type AgentEvent,
  type AgentRunOptions,
  type SessionRecord
} from "@blud/core/agent.js";
import type { Attachment, UserQuotaUsage } from "@blud/core/model.js";
import type { Config } from "@blud/core/config.js";
import type { Entity, Store } from "@blud/core/store.js";
import { ToolError, type ToolContext, type ToolRegistry } from "@blud/core/tools.js";
import { browserManager } from "@blud/core/browser.js";
import { BROWSER_FRAMES_TABLE, type BrowserFrameRecord } from "@blud/core/tools/browser.js";
import type { SkillRegistry } from "@blud/skills";
import { parseCron, type Scheduler } from "@blud/core/scheduler.js";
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
import { encodeOAuthCredential } from "@blud/core/tools/oauth.js";
import { SUPABASE_URL_DEFAULT, verifySupabaseToken } from "./supabase.js";
import { sendMail } from "./smtp.js";
import { appendShare, deleteSharesForAccount } from "./sharing.js";
import {
  PUSH_SUBSCRIPTIONS_TABLE,
  ensureVapidKeys,
  notifyAccount,
  pushSubject,
  subscriptionId,
  subscriptionProblem,
  type PushSubscriptionRecord
} from "./push.js";
import {
  EXTRACTED_TEXT_CAP,
  FEEDBACK_TABLE,
  HEARTBEAT_TABLE,
  PROJECTS_TABLE,
  SESSION_META_TABLE,
  SETTINGS_TABLE,
  UPLOADS_TABLE,
  UPLOAD_LIMITS,
  classifyUpload,
  extractPdfText,
  normalizeTags,
  parseImportedConversations,
  sanitizeUploadName,
  scanArtifacts,
  sessionExportMarkdown,
  verifyUploadBytes,
  type FeedbackRecord,
  type ProjectRecord,
  type SessionMetaRecord,
  type SettingsRecord,
  type UploadRecord
} from "./user-data.js";
import { WorkspaceApi, WORKSPACE_ENV_TABLE } from "./workspace.js"; // workspace coding-environment wiring
import { ConnectorService, ConnectorServiceError } from "./connectors.js";
import {
  ACTIVITY_TABLE,
  APPROVALS_TABLE,
  IDEA_DISMISSALS_TABLE,
  Approvals,
  SessionQueues,
  approvalTimeoutMs,
  buildIdeas,
  recordActivity,
  type ActivityRecord,
  type IdeaDismissal
} from "./design.js";
import {
  CONNECTOR_TOOL_PROVIDERS,
  type ConnectorFetch
} from "@blud/core/tools/connectors.js";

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
  kind?: string;
  lastError?: string;
  /** Daily run accounting (UTC day + count) for frequency caps. */
  runDay?: string;
  runsToday?: number;
  /** Reminder retry attempts. */
  attempts?: number;
  /** Disabled by an owner suspension; re-enabled on unsuspend. */
  suspendedDisabled?: boolean;
}

/** Estimated fires/day upper bound for a cron expression. */
export function cronFiresPerDay(expression: string): number {
  const parsed = parseCron(expression);
  return parsed.minutes.size * parsed.hours.size;
}

export const JOBS = "jobs";

// Operator export/delete-all tables. push_vapid is deliberately absent
// from the export (it holds the VAPID private key); delete-all drops
// it separately below.
const EXPORT_TABLES = [
  "sessions",
  "session_state",
  "memories",
  JOBS,
  "channels",
  UPLOADS_TABLE,
  PROJECTS_TABLE,
  SETTINGS_TABLE,
  SESSION_META_TABLE,
  PUSH_SUBSCRIPTIONS_TABLE,
  HEARTBEAT_TABLE,
  "todos",
  "goals",
  "tracking",
  "people",
  "notes",
  ACTIVITY_TABLE,
  APPROVALS_TABLE,
  IDEA_DISMISSALS_TABLE,
  BROWSER_FRAMES_TABLE
] as const;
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
  /** Called after a session is issued (login/verify/Google) so main can
      snapshot immediately — a deploy/restart restoring an older snapshot
      must not roll back a just-issued session into a forced re-login. */
  onSessionIssued?: () => void;
  /**
   * Called after ANY account's stored credential changes: connector
   * connect/disconnect/token-refresh, GitHub device connect/remove,
   * logout/session-revoke/password-reset/account-delete. main wires
   * this to a prompt debounced snapshot so connect-once survives
   * host sleep/suspension/redeploy for every user, not just the
   * owner. Reason is operator-log material only (no secrets/ids).
   */
  onCredentialChanged?: (reason: string) => void;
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
  /** How long an idle queue drain queues for a turn slot (default 5 min). */
  gateWaitMs?: number;
  /**
   * Shared operator counters. main.ts creates one object and passes it
   * here, to the cron runner and to the socket pump, so /v1/metrics
   * counts every turn source. Defaults to a fresh counters object.
   */
  counters?: MetricsCounters;
  /**
   * Equal per-user quota slice usage for one account (no model
   * names). Absent when no model chain is configured.
   */
  userUsage?: (accountId: string) => UserQuotaUsage;
  /** GitHub API seams, injectable for tests. Defaults to the real API. */
  github?: {
    startDeviceFlow(clientId: string, scope: string): Promise<DeviceStart>;
    pollDeviceFlow(clientId: string, deviceCode: string): Promise<DevicePollResult>;
    verifyToken(token: string): Promise<GitHubUser | null>;
  };
  /** External-image proxy fetch seam, injectable for tests. */
  imageProxyFetch?: (url: string) => Promise<ProxiedImage>;
  /** Connector provider fetch seam, injectable for tests. Defaults to the SSRF-guarded fetch. */
  connectorFetch?: ConnectorFetch;
  /** Cloudflare Turnstile siteverify fetch seam, injectable for tests. */
  turnstileFetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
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
  /** Connected provider ids for a job owner (one lookup, no probing). */
  connectedProvidersForAccount?: (accountId: string) => Iterable<string>;
  /** Mark a job owner's stored connection stale (provider rejected its token). */
  connectionStaleForAccount?: (
    accountId: string
  ) => (provider: string) => Promise<void> | void;
  /** Clear a job owner's stale mark after a live provider success. */
  connectionVerifiedForAccount?: (
    accountId: string
  ) => (provider: string) => Promise<void> | void;
  /** Owner-account check (exec-gate privilege) for a job's account. */
  isOwnerAccount?: (accountId: string) => boolean;
  /** Suspended-account check: a suspended account's jobs never run. */
  isSuspendedAccount?: (accountId: string) => boolean;
  /**
   * Deliver a finished job's result to its owner (e.g. by email).
   * Optional; failures are logged by runCronJob and never fail the job.
   * Without it, results live only in the cron session transcript.
   */
  deliverResult?: (job: JobRecord, resultText: string) => Promise<void>;
  /** Shared concurrent-turn gate; cron turns count against it. */
  turnGate?: TurnGate;
  /** How long a cron run queues for a turn slot (default 5 min). */
  gateWaitMs?: number;
  /** Per-account daily budget check+record; false = exhausted. */
  budget?: (accountKey: string) => boolean;
  maxRunsPerDay?: number;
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
  if (job.accountId && deps.isSuspendedAccount?.(job.accountId)) return;
  const accountKey = job.accountId ?? "operator";
  const today = new Date().toISOString().slice(0, 10);
  const runsToday = job.runDay === today ? (job.runsToday ?? 0) : 0;
  const maxRuns = deps.maxRunsPerDay ?? 300;
  if (job.kind !== "reminder" && runsToday >= maxRuns) {
    deps.log("cron job " + job.name + " skipped: daily run cap (" + maxRuns + ") reached");
    return;
  }
  if (deps.budget && !deps.budget(accountKey)) {
    deps.log("cron job " + job.name + " skipped: per-account daily budget exhausted");
    return;
  }
  // Queue briefly for a turn slot instead of skipping the run:
  // on a sleeping/busy free host the gate is often full for a
  // moment, and a dropped cron occurrence never comes back.
  const release = deps.turnGate
    ? await deps.turnGate.acquireAsync(accountKey, { timeoutMs: deps.gateWaitMs ?? 5 * 60 * 1000 })
    : () => undefined;
  if (!release) {
    deps.log("cron job " + job.name + " skipped: turn gate full after queueing");
    throw new Error("turn gate full");
  }
  try {
    deps.log("cron firing " + job.name + " (" + job.expression + ")");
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
    const connectedProviders =
      job.accountId && deps.connectedProvidersForAccount
        ? () => (deps.connectedProvidersForAccount as (id: string) => Iterable<string>)(job.accountId as string)
        : undefined;
    const connectionStale =
      job.accountId && deps.connectionStaleForAccount
        ? deps.connectionStaleForAccount(job.accountId)
        : undefined;
    const connectionVerified =
      job.accountId && deps.connectionVerifiedForAccount
        ? deps.connectionVerifiedForAccount(job.accountId)
        : undefined;
    let resultText = "";
    let finalReply = false;
    let turnError: string | undefined;
    try {
      await countedRun(
        deps.counters,
        deps.agent,
        session.id,
        job.prompt,
        (event) => {
          if (event.type === "message" && event.message.role === "assistant" && event.message.content) {
            resultText = event.message.content;
            if (!event.message.toolCalls?.length) finalReply = true;
          }
          if (event.type === "error") turnError = event.message;
        },
        {
          ...(connectionToken ? { connectionToken } : {}),
          ...(connectedProviders ? { connectedProviders } : {}),
          ...(connectionStale ? { connectionStale } : {}),
          ...(connectionVerified ? { connectionVerified } : {}),
          // Owner account's cron turns keep its unjailed-exec
          // privilege; data scope stays the job account's own.
          ...(job.accountId && deps.isOwnerAccount?.(job.accountId)
            ? { owner: true }
            : {})
        }
      );
      // A delivered final reply is the one presentation: an error
      // event after it must not turn the job into a failure notice
      // stacked on top of its own answer.
      if (turnError && !finalReply) throw new Error(turnError);
      if (turnError) deps.log("cron job " + job.name + " error after final reply (suppressed): " + turnError);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      deps.log("cron job " + job.name + " failed: " + raw);
      // lastError and the failure notice are user-visible: the
      // agent's own error text is already friendly; anything else
      // maps through friendlyModelError or a generic line, never raw.
      const message =
        turnError && raw === turnError
          ? raw
          : (friendlyModelError(error) ??
            "Something went wrong while running it — it will try again on its next schedule.");
      const current = await deps.store.get<JobRecord>(JOBS, jobId).catch(() => undefined);
      if (current) {
        current.lastError = message.slice(0, 500);
        current.lastRunAt = nowIso();
        current.runDay = today;
        current.runsToday = runsToday + 1;
        await deps.store.put(JOBS, current).catch(() => undefined);
      }
      if (deps.deliverResult) {
        await deps.deliverResult(job, "Scheduled task \"" + job.name + "\" failed: " + message.slice(0, 300))
          .catch(() => undefined);
      }
      throw error;
    }
    if (deps.deliverResult && resultText) {
      try {
        await deps.deliverResult(job, resultText);
      } catch (error) {
        deps.log("cron result delivery failed for " + job.name + ": " + String(error));
      }
    }
    const current = await deps.store.get<JobRecord>(JOBS, jobId);
    if (current) {
      current.lastRunAt = nowIso();
      delete current.lastError;
      current.runDay = today;
      current.runsToday = runsToday + 1;
      await deps.store.put(JOBS, current);
    }
    // Retention: keep only the newest 20 cron sessions per job.
    try {
      const mine = (await deps.store.list<SessionRecord>("sessions"))
        .filter((row) => row.channel === "cron" && (row.externalId ?? "").startsWith(job.id + ":"))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      for (const old of mine.slice(20)) await deps.store.remove("sessions", old.id);
    } catch { /* retention is best-effort */ }
  } finally {
    release();
  }
}

/**
 * Who is calling: the operator (BLUD_API_KEY, when set and presented
 * correctly), a signed-in account, or nobody. An empty API key authorizes
 * no one, and an account token never acts as the operator. `owner`
 * marks the owner account (Accounts.isOwner): exec-gate privilege
 * only — scopeOf/sessionVisible/operator-only routes deliberately
 * ignore it, so the owner sees exactly its own account data.
 */
type Principal =
  | { kind: "operator" }
  | { kind: "account"; account: Account; owner: boolean }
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
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webp": "image/webp"
};

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  // Large JSON (catalogs, histories) gzips several-fold; host
  // egress is metered, so compress when the client accepts it.
  // Accept-Encoding is stashed on the response by the handler.
  const accept = (res as ServerResponse & { bludAcceptEncoding?: string }).bludAcceptEncoding ?? "";
  if (payload.length >= 1024 && /(^|,)\s*gzip\s*(;|,|$)/.test(accept) && !headers["content-encoding"]) {
    const gzipped = gzipSync(payload, { level: 6 });
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": gzipped.length,
      "content-encoding": "gzip",
      vary: "Accept-Encoding",
      "cache-control": "no-store",
      ...headers
    });
    res.end(gzipped);
    return;
  }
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

/**
 * One SSE frame in ONE write: splitting event/data across writes
 * lets a heartbeat comment land between them and doubles syscalls
 * on the token-delta path. No-op once the response has ended.
 */
function sse(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
}

/**
 * Transport-level turn failure frame (the agent itself reports turn
 * failures as classified error events; this is only for throws
 * around it). Same contract as AgentEvent error: user-safe message
 * plus code/retryable, `error` kept for older clients. Callers must
 * NOT send this after a final assistant reply already streamed —
 * that stacks a generic error card on the answer (duplication bug);
 * they send `done` instead and log the throw.
 */
function sseTurnError(res: ServerResponse, message: string): void {
  sse(res, "error", { error: message, message, code: "turn_failed", retryable: true });
}

/** True for a final assistant reply (not a tool-call step preamble). */
function isFinalReply(event: AgentEvent): boolean {
  return (
    event.type === "message" &&
    event.message.role === "assistant" &&
    !event.message.toolCalls?.length &&
    event.message.content.trim().length > 0
  );
}

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no"
} as const;

/* ---- workspace disk quota, enforced on every write path ----
 * workspace.ts putFile was the only gated writer; uploads, terminal/
 * git/dev-server, and every write-capable agent tool (exec, fs_write,
 * app builder, artifacts/documents/media, screenshots) could grow a
 * workspace without bound. The gate lives here because server.ts /
 * main.ts are where those paths are wired: routes pre-flight below,
 * and main.ts wraps the tool registry with
 * wrapToolsWithWorkspaceQuota. Same env knob, default and counting
 * rules as workspace.ts (bounded walk; node_modules/.git/.next/dist/
 * .tmp not counted) so every path agrees on "used". The operator
 * scope root also holds accounts/<id> tenant workspaces; those are
 * excluded from the operator's own usage (each tenant is gated on
 * its own root). Checks are pre-flight: a single exec/clone can
 * still overshoot mid-run, but no new write starts once the quota
 * is reached, and the error says so honestly. */
const WORKSPACE_QUOTA_SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", ".tmp"]);

export function workspaceQuotaBytes(env: Record<string, string | undefined>): number {
  const value = Number((env.BLUD_WORKSPACE_QUOTA_BYTES ?? "").trim());
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 500 * 1024 * 1024;
}

export async function workspaceUsageBytes(
  root: string,
  options: { excludeAccountsDir?: boolean } = {}
): Promise<number> {
  let total = 0;
  let seen = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12 || seen > 20000) return;
    const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (child.isSymbolicLink()) continue;
      if (depth === 0 && options.excludeAccountsDir && child.name === "accounts") continue;
      seen += 1;
      const full = join(dir, child.name);
      if (child.isDirectory()) {
        if (!WORKSPACE_QUOTA_SKIP_DIRS.has(child.name)) await walk(full, depth + 1);
      } else if (child.isFile()) {
        const info = await lstat(full).catch(() => undefined);
        total += info?.size ?? 0;
      }
    }
  };
  await walk(root, 0);
  return total;
}

/**
 * Null when a write of `additionalBytes` (0 = "any write at all")
 * fits under the quota, else the honest refusal message.
 */
export async function workspaceQuotaProblem(
  env: Record<string, string | undefined>,
  root: string,
  additionalBytes: number,
  options: { excludeAccountsDir?: boolean } = {}
): Promise<string | null> {
  const quota = workspaceQuotaBytes(env);
  const used = await workspaceUsageBytes(root, options);
  if (used + additionalBytes <= quota && used < quota) return null;
  if (additionalBytes === 0 && used < quota) return null;
  return (
    "workspace disk quota reached (" + used + " of " + quota +
    " bytes used, BLUD_WORKSPACE_QUOTA_BYTES) — delete some workspace files first"
  );
}

/** Tools that can write into ctx.workspaceDir (directly or by running code). */
const WORKSPACE_WRITE_TOOLS = new Set([
  "exec",
  "run_code",
  "test_run",
  "fs_write",
  "file_edit",
  "app_create",
  "document_create",
  "spreadsheet_create",
  "chart_create",
  "image_generate",
  "qr_code",
  "data_analyze",
  "browser_screenshot",
  "call_skill_function",
  "git_commit",
  "background_task",
  "devserver"
]);

/**
 * Wrap a tool registry so write-capable tools refuse (ToolError,
 * shown to the model/user verbatim) once the caller's workspace is
 * at quota, or when the call's own payload alone would cross it
 * (args JSON length is a lower-bound estimate for content-carrying
 * tools like fs_write/app_create; exec-style tools are best-effort
 * pre-flight). Read-only tools are never gated, so the agent can
 * still inspect and the user can delete files to get back under.
 * Idempotent per registry.
 */
export function wrapToolsWithWorkspaceQuota(
  tools: ToolRegistry,
  env: Record<string, string | undefined>
): void {
  const marker = tools as ToolRegistry & { __bludQuotaWrapped?: boolean };
  if (marker.__bludQuotaWrapped) return;
  marker.__bludQuotaWrapped = true;
  const original = tools.call.bind(tools);
  tools.call = async (
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext
  ): Promise<unknown> => {
    if (WORKSPACE_WRITE_TOOLS.has(name) && ctx.workspaceDir) {
      let estimate = 0;
      try {
        estimate = JSON.stringify(args)?.length ?? 0;
      } catch {
        estimate = 0;
      }
      const problem = await workspaceQuotaProblem(env, ctx.workspaceDir, estimate, {
        excludeAccountsDir: !ctx.accountId
      });
      if (problem) throw new ToolError(problem);
    }
    return original(name, args, ctx);
  };
}

/**
 * Parse a JSON request body as an object. Malformed JSON throws
 * SyntaxError (mapped to 400 by the top-level handler); a literal
 * null/array/scalar body reads as {} so field validation, not a
 * TypeError 500, answers it.
 */
async function readJson(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<any> {
  const parsed: unknown = JSON.parse(await readBody(req, maxBytes));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

async function readBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<string> {
  // Reject on the declared length before buffering, then copy into
  // ONE preallocated buffer. The old chunks[] + Buffer.concat +
  // toString held an upload body (up to 8 MB base64 JSON) three
  // times over before JSON.parse made a fourth copy of the string.
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("request body too large");
  }
  const capacity =
    Number.isFinite(declared) && declared > 0
      ? Math.min(declared, maxBytes)
      : Math.min(maxBytes, 64 * 1024);
  const body = Buffer.alloc(capacity);
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    if (size + buffer.length > maxBytes) throw new Error("request body too large");
    if (size + buffer.length > body.length) {
      // Chunked / understated length: concat fallback, still capped.
      const rest: Buffer[] = [body.subarray(0, size), buffer];
      let total = size + buffer.length;
      for await (const more of req) {
        const piece = more as Buffer;
        total += piece.length;
        if (total > maxBytes) throw new Error("request body too large");
        rest.push(piece);
      }
      return Buffer.concat(rest, total).toString("utf8");
    }
    buffer.copy(body, size);
    size += buffer.length;
  }
  return body.subarray(0, size).toString("utf8");
}

/* ---- external markdown image proxy ----
 * Console CSP img-src is 'self' data: blob:, so a tap-to-load
 * external https image in chat markdown could never actually load.
 * Widening img-src to https: would let any rendered markdown (or
 * artifact frame inheriting the CSP) auto-load tracking pixels.
 * Instead the console points the tapped image at
 * GET /v1/image-proxy?url=... (same-origin, session cookie rides
 * along, CSP unchanged) and the server fetches it with the same
 * SSRF discipline as push delivery / @blud/computer/http: https
 * only, port 443 only, no embedded credentials, resolve once and
 * refuse if ANY address is non-public, dial only a validated
 * address (SNI/cert identity still the hostname), re-validate
 * every redirect hop, cap size/time, and serve only allowlisted
 * image content types. Nothing is fetched until the user taps. */
export interface ProxiedImage {
  contentType: string;
  body: Buffer;
}

export class ImageProxyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Transport seams for fetchProxiedImage, injectable for tests (the
 * same pattern as the github/connectorFetch seams above): the real
 * fetcher is https-on-443 to a validated public address with full
 * certificate verification, which no hermetic test can stand up, so
 * tests inject a resolver plus a request function that dials a local
 * TLS origin while every validation/pinning/cap/redirect rule above
 * still runs for real. Production callers pass nothing and get DNS +
 * https.request + the 10s budget, unchanged.
 */
export interface ImageProxyDeps {
  lookup?: (
    hostname: string,
    options: { all: true; verbatim: true }
  ) => Promise<{ address: string; family: number }[]>;
  request?: typeof httpsRequest;
  timeoutMs?: number;
}

const IMAGE_PROXY_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_PROXY_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml"
]);

function imageProxyTarget(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ImageProxyError(400, "image url is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ImageProxyError(400, "only https images can be loaded");
  }
  if (parsed.username || parsed.password) {
    throw new ImageProxyError(400, "image url must not contain credentials");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new ImageProxyError(400, "only standard https port images can be loaded");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (
    host.length === 0 ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    (isIP(host) !== 0 && isBlockedAddress(host))
  ) {
    throw new ImageProxyError(400, "image host must be public");
  }
  return parsed;
}

async function fetchImageHop(
  parsed: URL,
  signal: AbortSignal,
  deps: ImageProxyDeps
): Promise<{ status: number; location?: string; contentType: string; body: Buffer }> {
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const resolveHost: NonNullable<ImageProxyDeps["lookup"]> =
    deps.lookup ?? ((hostname, options) => dnsLookup(hostname, options));
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await resolveHost(host, { all: true, verbatim: true }).catch(() => {
        throw new ImageProxyError(502, "image host could not be resolved");
      });
  if (addresses.length === 0 || addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new ImageProxyError(400, "image host must be public");
  }
  let lastError: Error | undefined;
  for (const pinned of addresses) {
    try {
      return await new Promise((resolvePromise, reject) => {
        const req = (deps.request ?? httpsRequest)(
          {
            protocol: "https:",
            hostname: host,
            port: 443,
            path: parsed.pathname + parsed.search,
            method: "GET",
            headers: {
              accept: "image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml,image/*;q=0.8",
              "user-agent": "blud-image-proxy"
            },
            signal,
            agent: false,
            lookup: ((_host: string, options: unknown, callback?: unknown) => {
              const cb = (typeof options === "function" ? options : callback) as (
                err: Error | null,
                address?: string | { address: string; family: number }[],
                family?: number
              ) => void;
              const opts = (typeof options === "object" && options !== null ? options : {}) as {
                all?: boolean;
              };
              if (opts.all) cb(null, [pinned]);
              else cb(null, pinned.address, pinned.family);
            }) as never,
            autoSelectFamily: false,
            ...(isIP(host) ? {} : { servername: host }),
            rejectUnauthorized: true
          } as unknown as HttpsRequestOptions,
          (res) => {
            const status = res.statusCode ?? 0;
            const location = res.headers.location;
            const contentType = String(res.headers["content-type"] ?? "")
              .split(";")[0]
              ?.trim()
              .toLowerCase() ?? "";
            if (status >= 300 && status < 400 && location) {
              res.destroy();
              resolvePromise({ status, location, contentType, body: Buffer.alloc(0) });
              return;
            }
            const declared = Number(res.headers["content-length"]);
            if (Number.isFinite(declared) && declared > IMAGE_PROXY_MAX_BYTES) {
              res.destroy();
              reject(new ImageProxyError(502, "image is larger than the 10MB proxy limit"));
              return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            res.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total > IMAGE_PROXY_MAX_BYTES) {
                res.destroy();
                reject(new ImageProxyError(502, "image is larger than the 10MB proxy limit"));
                return;
              }
              chunks.push(chunk);
            });
            res.on("end", () =>
              resolvePromise({ status, contentType, body: Buffer.concat(chunks) })
            );
            res.on("error", reject);
          }
        );
        req.on("error", reject);
        req.end();
      });
    } catch (error) {
      if (error instanceof ImageProxyError) throw error;
      if (signal.aborted) throw new ImageProxyError(502, "image fetch timed out");
      lastError = error instanceof Error ? error : new Error(String(error));
      // TLS/certificate failures are final, like @blud/computer/http.
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE"].includes(code)) {
        break;
      }
    }
  }
  throw new ImageProxyError(
    502,
    "image could not be fetched" + (lastError ? ": " + lastError.message : "")
  );
}

export async function fetchProxiedImage(
  rawUrl: string,
  deps: ImageProxyDeps = {}
): Promise<ProxiedImage> {
  let current = imageProxyTarget(rawUrl);
  const signal = AbortSignal.timeout(deps.timeoutMs ?? 10_000);
  for (let hop = 0; ; hop += 1) {
    const result = await fetchImageHop(current, signal, deps);
    if (result.status >= 300 && result.status < 400 && result.location) {
      if (hop >= 3) throw new ImageProxyError(502, "image redirected too many times");
      let next: string;
      try {
        next = new URL(result.location, current).toString();
      } catch {
        throw new ImageProxyError(502, "image redirect was invalid");
      }
      current = imageProxyTarget(next);
      continue;
    }
    if (result.status !== 200) {
      throw new ImageProxyError(502, "image host answered " + result.status);
    }
    if (!IMAGE_PROXY_TYPES.has(result.contentType)) {
      throw new ImageProxyError(502, "that URL is not an image (" + (result.contentType || "no content type") + ")");
    }
    if (result.body.length === 0) throw new ImageProxyError(502, "image was empty");
    return { contentType: result.contentType, body: result.body };
  }
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.replace(/^Bearer\s+/i, "").trim();
}

/* Console session cookie: the browser's primary credential. localStorage
   tokens are lost to quota eviction / Safari ITP / private-mode quirks,
   which bounced users to the login page on refresh; an httpOnly cookie
   survives refresh and is not readable by page script. Bearer tokens
   still work unchanged for mobile/API clients. */
export const SESSION_COOKIE = "blud_session";
const SESSION_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
function cookieValue(req: IncomingMessage, name: string): string {
  const header = req.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return ""; }
    }
  }
  return "";
}
function cookieToken(req: IncomingMessage): string {
  return cookieValue(req, SESSION_COOKIE);
}
/** Binds a web-started OAuth flow to the initiating browser. */
const OAUTH_STATE_COOKIE = "blud_oauth_state";
function oauthStateCookieHeader(req: IncomingMessage, state: string): string {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  const secure = proto === "https" ? "; Secure" : "";
  const value = state ? encodeURIComponent(state) : "";
  const maxAge = state ? 600 : 0;
  return OAUTH_STATE_COOKIE + "=" + value + "; HttpOnly; Path=/v1/connectors; SameSite=Lax; Max-Age=" + maxAge + secure;
}
/** Account session token from Authorization header or session cookie. */
function authToken(req: IncomingMessage): string {
  return bearer(req) || cookieToken(req);
}
function sessionCookieHeader(req: IncomingMessage, token: string): string {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  // Secure whenever the deployment is https, even if a proxy hop
  // dropped x-forwarded-proto: BLUD_PUBLIC_URL is the operator's
  // declared public origin.
  const publicHttps = (process.env.BLUD_PUBLIC_URL ?? "").trim().startsWith("https://");
  const secure = proto === "https" || publicHttps ? "; Secure" : "";
  const value = token ? encodeURIComponent(token) : "";
  const maxAge = token ? SESSION_COOKIE_MAX_AGE : 0;
  return SESSION_COOKIE + "=" + value + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + maxAge + secure;
}
/** Cookie-authenticated mutations need a same-origin Origin (CSRF):
    SameSite=Lax already blocks cross-site POST cookies; this is the
    second lock for same-site subdomain tricks. Bearer calls exempt. */
function cookieCsrfBlocked(req: IncomingMessage): boolean {
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  if (bearer(req) || !cookieToken(req)) return false;
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host !== (req.headers.host ?? ""); } catch { return true; }
}

/**
 * The OAuth callback landing page: the provider redirects the user's
 * browser here, so the answer is a small self-contained HTML page
 * (no scripts, no external assets, nothing secret) that sends them
 * back to the console. Inline style only, under a default-src 'none'
 * CSP set by the route.
 */
function oauthCallbackPage(heading: string, message: string): string {
  const escape = (value: string): string =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return (
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>" + escape(heading) + " — blud</title>" +
    "<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#111;color:#eee}" +
    "main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.4rem}p{color:#bbb;line-height:1.5}" +
    "a{color:#7ab8ff}</style></head><body><main><h1>" + escape(heading) + "</h1><p>" +
    escape(message) + "</p><p><a href=\"/\">Back to blud</a> · <a href=\"blud://connectors\">Open the blud app</a></p></main></body></html>"
  );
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
  // Cloudflare Turnstile on email sign-up, env-gated: BOTH keys set
  // turns it on (console renders the widget, register verifies the
  // token server-side); anything else is honestly off — no widget,
  // no check, no fake pass. One key alone logs a warning so a
  // half-configured deployment is visible, not silently unprotected
  // by surprise.
  const turnstileSiteKey = (config.env.BLUD_TURNSTILE_SITE_KEY ?? "").trim();
  const turnstileSecret = (config.env.BLUD_TURNSTILE_SECRET ?? "").trim();
  const turnstileEnabled = turnstileSiteKey.length > 0 && turnstileSecret.length > 0;
  if (!turnstileEnabled && (turnstileSiteKey || turnstileSecret)) {
    deps.log("warning: Turnstile is off — set BOTH BLUD_TURNSTILE_SITE_KEY and BLUD_TURNSTILE_SECRET to enable it");
  }
  const verifyTurnstile = async (token: string, remoteIp: string): Promise<boolean> => {
    if (!turnstileEnabled) return true;
    if (!token || token.length > 4096) return false;
    try {
      const form = new URLSearchParams({ secret: turnstileSecret, response: token });
      if (isIP(remoteIp)) form.set("remoteip", remoteIp);
      const doFetch = deps.turnstileFetch ?? ((url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => fetch(url, init));
      const res = await doFetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return false;
      const body = await res.json() as { success?: unknown; action?: unknown };
      if (body.success !== true) return false;
      // The console widget is rendered with action "register"; a
      // token minted for another action on this site key is refused.
      if (typeof body.action === "string" && body.action !== "" && body.action !== "register") return false;
      return true;
    } catch {
      return false; // fail closed: unreachable verifier = no sign-up
    }
  };
  // Platform connections (GitHub, ...) per signed-in account: tokens are only
  // looked up here when a tool runs for a turn that account owns.
  const connections = deps.connections ?? new Connections(join(config.dataDir, "connections.db"));
  const counters = deps.counters ?? createMetricsCounters();
  const githubClientId = (config.env.GITHUB_CLIENT_ID ?? "").trim();
  const githubScope = (config.env.GITHUB_OAUTH_SCOPE ?? "").trim() || GITHUB_DEFAULT_SCOPE;
  const github = deps.github ?? {
    startDeviceFlow: startGitHubDeviceFlow,
    pollDeviceFlow: pollGitHubDeviceFlow,
    verifyToken: verifyGitHubToken
  };
  const deviceFlows = new DeviceFlowStore();
  // Connectors catalog/API logic: per-account status derived from the
  // encrypted connections store + operator OAuth env; credentials are
  // verified live before they are stored (see connectors.ts).
  const connectorService = new ConnectorService({
    connections,
    env: config.env,
    ...(deps.connectorFetch ? { fetchFn: deps.connectorFetch } : {}),
    verifyGitHubToken: (token) => github.verifyToken(token),
    log: deps.log
  });
  // Prompt-snapshot trigger for credential changes (see
  // ServerDeps.onCredentialChanged). Route handlers below call it
  // directly for session/account events; the connections store
  // hook covers credential writes themselves.
  const credentialChanged = (reason: string): void => {
    try { deps.onCredentialChanged?.(reason); } catch { /* snapshot trigger must never break a request */ }
  };
  // The connections store fires this after every landed credential
  // write (connect/refresh-rotation/verified/stale/disconnect, any
  // account), including off-route refreshes during turns.
  connections.setOnCredentialChanged((event) =>
    credentialChanged(event.reason + ":" + event.provider)
  );
  const cronDeps: CronJobDeps = {
    store,
    agent,
    log: deps.log,
    counters,
    // freshToken refreshes an expiring OAuth grant before the tool runs.
    connectionTokenForAccount: (accountId) => async (provider) =>
      connectorService.freshToken(accountId, provider),
    connectedProvidersForAccount: (accountId) => connections.connectedProviderIds(accountId),
    connectionStaleForAccount: (accountId) => (provider) => {
      if (connections.markStale(accountId, provider)) credentialChanged("stale:" + provider);
    },
    connectionVerifiedForAccount: (accountId) => (provider) => {
      connections.clearStale(accountId, provider);
    },
    isOwnerAccount: (accountId) => accounts.details(accountId, config.env)?.isOwner ?? false,
    isSuspendedAccount: (accountId) => accounts.isSuspended(accountId),
    // Jobs created through this API deliver like main.ts-scheduled ones:
    // web push to the owner's subscriptions plus email when SMTP is
    // configured. Each channel is independent; one failing never
    // blocks the other (runCronJob logs a delivery throw).
    deliverResult: async (job, resultText) => {
      if (!job.accountId) return;
      await notifyAccount(
        { store, subject: pushSubject(config.env, config.mail.from), log: deps.log },
        job.accountId,
        { title: "blud: " + job.name, body: resultText.slice(0, 240), url: "/", tag: job.id }
      );
      if (!config.mail.host || !config.mail.from) return;
      const owner = accounts.details(job.accountId);
      if (!owner?.email) return;
      await sendMail(
        {
          host: config.mail.host,
          port: config.mail.port,
          user: config.mail.user,
          pass: config.mail.pass,
          from: config.mail.from
        },
        {
          to: owner.email,
          subject: "blud: " + job.name,
          text: resultText + "\n\n— scheduled task \"" + job.name + "\" run by blud."
        }
      );
    }
  };
  const channelAllowlist = deps.channelAllowlist ?? parseChannelAllowlist(config.env);

  // ---- workspace coding environment (workspace.ts) ----
  const workspaceApi = new WorkspaceApi({
    store,
    workspaceDirFor: (accountId) => agent.workspaceDirFor(accountId),
    env: config.env,
    apiKey: config.apiKey,
    log: deps.log
  });

  // Agent dev-server tool: same WorkspaceApi machinery (jail,
  // memory gate, preview proxy) the console uses, so the model can
  // start and check the preview it built. Registered here because
  // the WorkspaceApi lives with the server; idempotent across
  // server instances sharing one registry.
  if (!tools.get("devserver")) {
    tools.register({
      name: "devserver",
      group: "code",
      keywords: ["dev server", "preview", "start server", "localhost", "serve", "vite", "next dev"],
      description:
        "Start, stop, restart or inspect this workspace's dev server and its authenticated preview. action=start runs the package.json dev/start script (or command) in cwd and returns status with previewPath to share with the user; action=logs returns recent output; action=status/stop do what they say. One dev server per account; it stops after its TTL or on restart.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["start", "stop", "restart", "status", "logs"] },
          command: { type: "string", description: "Command to run (default: npm run dev/start). $PORT/$HOST are injected." },
          cwd: { type: "string", description: "Workspace-relative project directory." },
          port: { type: "number", description: "Port to claim (default: allocated)." },
          tail: { type: "number", description: "Log lines for action=logs (default 200, max 500)." }
        },
        required: ["action"]
      },
      async run(args, ctx) {
        const action = typeof args.action === "string" ? args.action : "";
        try {
          return await workspaceApi.agentDevServer(ctx.accountId, ctx.owner === true, {
            action,
            ...(typeof args.command === "string" ? { command: args.command } : {}),
            ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
            ...(typeof args.port === "number" ? { port: args.port } : {}),
            ...(typeof args.tail === "number" ? { tail: args.tail } : {})
          });
        } catch (error) {
          throw new ToolError(error instanceof Error ? error.message : String(error));
        }
      }
    });
  }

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
    resetIpPerDay: envLimit(config.env, "BLUD_RATE_RESET_IP_PER_DAY", 20),
    imageProxyPerHour: envLimit(config.env, "BLUD_RATE_IMAGE_PROXY_PER_HOUR", 300),
    // Connect/test make live provider calls with a user-supplied
    // credential/endpoint: bound credential guessing and endpoint
    // probing per account.
    connectorPerMinute: envLimit(config.env, "BLUD_RATE_CONNECTOR_PER_MINUTE", 20),
    // Aggregate login ceilings: per-(email+IP) alone allows password
    // spraying (many emails, one IP) and distributed guessing (one
    // email, many IPs). Generous caps, failures only.
    loginIpPer15Minutes: envLimit(config.env, "BLUD_RATE_LOGIN_IP_PER_15_MINUTES", 60),
    loginEmailPer15Minutes: envLimit(config.env, "BLUD_RATE_LOGIN_EMAIL_PER_15_MINUTES", 30),
    // Sybil brakes: a global daily signup ceiling (rotating IPs cannot
    // mint unlimited quota slices) and bounds on expensive account ops.
    registerGlobalPerDay: envLimit(config.env, "BLUD_RATE_REGISTER_GLOBAL_PER_DAY", 200),
    exportPerHour: envLimit(config.env, "BLUD_RATE_EXPORT_PER_HOUR", 5),
    reportPerDay: envLimit(config.env, "BLUD_RATE_REPORT_PER_DAY", 20)
  };
  const DISPOSABLE_EMAIL_DOMAINS = new Set([
    "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com",
    "throwawaymail.com", "yopmail.com", "sharklasers.com", "getnada.com",
    "maildrop.cc", "dispostable.com", "fakeinbox.com", "trashmail.com"
  ]);
  // Tool calls/results never reach account clients raw: name + status
  // only (Browser card keeps its page url/title). Arguments and result
  // payloads can carry paths and connector data beyond the reply.
  const sanitizeEvent = (event: AgentEvent): AgentEvent => {
    if (event.type === "tool_call") {
      let args = "{}";
      if (event.name === "browser_open") {
        try { const u = JSON.parse(event.arguments || "{}").url; if (typeof u === "string") args = JSON.stringify({ url: u }); } catch { /* keep empty */ }
      }
      return { ...event, arguments: args };
    }
    if (event.type === "tool_result") {
      let result = "";
      if (event.name.startsWith("browser_")) {
        try {
          const parsed = JSON.parse(event.result || "{}");
          const snap = parsed.snapshot || parsed;
          result = JSON.stringify({ url: snap.url ?? "", title: snap.title ?? "" });
        } catch { /* keep empty */ }
      }
      const { error, ...rest } = event as typeof event & { error?: unknown };
      return { ...rest, result } as AgentEvent;
    }
    return event;
  };
  const turnGate =
    deps.turnGate ??
    new TurnGate(
      envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS", 16),
      envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS_PER_ACCOUNT", 4)
    );
  cronDeps.turnGate = turnGate;
  cronDeps.budget = (accountKey) =>
    limiter.hit(
      "cron-day|" + accountKey,
      envLimit(config.env, "BLUD_CRON_RUNS_PER_ACCOUNT_PER_DAY", 500),
      24 * 60 * 60 * 1000
    ).allowed;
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
    principalKey?: string;
    bodyHash?: string;
    status?: number;
    body?: unknown;
    events?: AgentEvent[];
    ms?: number;
  };
  interface IdempotencyEntry extends PersistedEntry, IdempotencyRecord {
    kind: "idempotency";
  }
  const idempotency = new Map<string, IdempotencyRecord>();
  const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
  const IDEMPOTENCY_PENDING_LEASE_MS = 15 * 60 * 1000;
  const idempotencyExpiry = (record: IdempotencyRecord): number =>
    record.at + (record.state === "pending" ? IDEMPOTENCY_PENDING_LEASE_MS : IDEMPOTENCY_TTL_MS);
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
      expiresAt: idempotencyExpiry(record)
    };
    idempotencyWriter.write(() => idempotencyBackend.put(entry));
    // Enforce the cap on insert, not just on the minute timer: a
    // burst of keyed sends could otherwise hold far more than 1000
    // stored response bodies in RAM (and queue them to disk).
    if (idempotency.size > 1000) idempotencyPrune();
  };
  const idempotencyGet = (id: string): IdempotencyRecord | undefined => {
    const record = idempotency.get(id);
    if (!record) return undefined;
    if (Date.now() > idempotencyExpiry(record)) {
      idempotencyForgetId(id);
      return undefined;
    }
    return record;
  };
  const idempotencyPrune = (): void => {
    const now = Date.now();
    for (const [id, record] of idempotency) {
      if (now > idempotencyExpiry(record)) idempotencyForgetId(id);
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
          (entry.state === "done" || entry.state === "pending") &&
          typeof entry.at === "number" &&
          now <= idempotencyExpiry(entry)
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
    const host = req.headers.host ?? "localhost";
    if (config.env.BLUD_TRUST_PROXY === "1") {
      const first = (value: string | string[] | undefined): string | undefined =>
        (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim() || undefined;
      const forwardedHost = first(req.headers["x-forwarded-host"]);
      // The origin the browser actually used wins over a possibly
      // stale BLUD_PUBLIC_URL (host migration left the old domain in
      // env: OAuth redirect_uri then pointed at the dead host and
      // Google exchange failed redirect_uri_mismatch). Only a real
      // forwarded host counts; bare Host falls through to the pin.
      if (forwardedHost) {
        const proto = first(req.headers["x-forwarded-proto"]) ?? "https";
        return proto + "://" + forwardedHost + path + search;
      }
    }
    const base = (config.env.BLUD_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
    if (base) return base + path + search;
    if (config.env.BLUD_TRUST_PROXY === "1") {
      const proto =
        String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() || "http";
      return proto + "://" + host + path + search;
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
        const account = accounts.authenticate(authToken(req));
        return account
          ? { kind: "account", account, owner: accounts.isOwner(account, config.env) }
          : { kind: "anonymous" };
      };

      // A signed-in account that has OPTED IN to sharing gets its prompt/answer
      // pairs appended to data/training/shares.jsonl. The account id is stored
      // server-side so opt-out/deletion can remove the turns; the training
      // export strips it. No email is stored with the pair.
      const shareTurn = (req: IncomingMessage, prompt: string, reply: string): void => {
        const text = reply.trim();
        if (text.length === 0) return;
        const account = accounts.authenticate(authToken(req));
        if (!account || !accounts.sharingEnabled(account.id)) return;
        try {
          appendShare(config.dataDir, { id: newId("share"), createdAt: nowIso(), accountId: account.id, prompt, reply: text });
        } catch (error) {
          deps.log("could not write shared turn: " + (error instanceof Error ? error.message : String(error)));
        }
      };

  // Per-request options handed to the agent: a turn may only use the
  // connections of the account that owns the session, and only when that
  // same account is the caller. Operator/channel turns get no token.
  // The owner flag rides the same session-ownership check, so an
  // owner caller running someone else's session gains nothing.
  const runOptionsFor = (
    req: IncomingMessage,
    session: SessionRecord
  ): {
    connectionToken?: (provider: string) => Promise<string | undefined>;
    connectedProviders?: () => string[];
    connectionStale?: (provider: string) => void;
    connectionVerified?: (provider: string) => void;
    owner?: boolean;
  } => {
    const account = accounts.authenticate(authToken(req));
    if (!account || !session.accountId || session.accountId !== account.id) return {};
    return {
      connectionToken: async (provider: string) => connectorService.freshToken(account.id, provider),
      connectedProviders: () => connections.connectedProviderIds(account.id),
      connectionStale: (provider: string) => {
        if (connections.markStale(account.id, provider)) credentialChanged("stale:" + provider);
      },
      connectionVerified: (provider: string) => {
        connections.clearStale(account.id, provider);
      },
      ...(accounts.isOwner(account, config.env) ? { owner: true } : {})
    };
  };

  /* ---- console user-data helpers (uploads/projects/settings/...) ---- */

  // Scope of a principal for user-data collections, mirroring the
  // memory/personal tenancy rule: an account's id, or undefined for
  // the operator scope. Rows match only on exact scope equality, so
  // the operator's UI panels show operator-scope data, never an
  // account's (operator powers stay on the operator-only routes).
  const scopeOf = (who: Principal): string | undefined =>
    who.kind === "account" ? who.account.id : undefined;
  const inScope = (who: Principal, record: { accountId?: string }): boolean =>
    (record.accountId ?? undefined) === scopeOf(who);
  const ownerField = (who: Principal): { accountId?: string } => {
    const scope = scopeOf(who);
    return scope ? { accountId: scope } : {};
  };
  const scopedList = async <T extends { id: string; accountId?: string }>(
    who: Principal,
    table: string
  ): Promise<T[]> => (await store.list<T>(table)).filter((row) => inScope(who, row));
  const scopedGet = async <T extends { id: string; accountId?: string }>(
    who: Principal,
    table: string,
    id: string
  ): Promise<T | undefined> => {
    const row = await store.get<T>(table, id);
    return row && inScope(who, row) ? row : undefined;
  };

  const sessionMeta = async (sessionId: string): Promise<SessionMetaRecord | undefined> =>
    store.get<SessionMetaRecord>(SESSION_META_TABLE, sessionId);
  const allSessionMeta = async (): Promise<Map<string, SessionMetaRecord>> =>
    new Map((await store.list<SessionMetaRecord>(SESSION_META_TABLE)).map((row) => [row.id, row]));

  const settingsFor = async (who: Principal): Promise<SettingsRecord> => {
    const id = scopeOf(who) ?? "operator";
    const stored = await store.get<SettingsRecord>(SETTINGS_TABLE, id);
    if (stored && inScope(who, stored)) return stored;
    return { id, ...ownerField(who), customInstructions: "", updatedAt: nowIso() };
  };
  const settingsView = (settings: SettingsRecord) => ({
    customInstructions: settings.customInstructions,
    persona: settings.persona ?? null,
    showTools: settings.showTools ?? true,
    assistantName: settings.assistantName ?? null,
    mascotVariant: settings.mascotVariant ?? "classic",
    proactivity: settings.proactivity ?? "quiet",
    caution: settings.caution ?? "balanced",
    morningBriefing: settings.morningBriefing ?? false
  });

  /**
   * Agent.run options (core AgentRunOptions: attachments, mode,
   * customInstructions, projectInstructions). ChatAttachment adds the
   * PDF extraction flag; core's Attachment kind has no "pdf", so PDFs
   * ride as kind "file" with their extracted text (or none, honestly
   * flagged extracted:false).
   */
  interface ChatAttachment extends Attachment {
    extracted?: boolean;
  }
  type ExtendedRunOptions = AgentRunOptions & { attachments?: ChatAttachment[] };

  const ATTACHMENT_TEXT_CAP = 100_000;
  /**
   * Image attachment RAM caps. Each image is read whole and held as
   * a base64 dataUrl (4/3x) in the attachment, the stored session,
   * and the model request — 10 ids x 4 MB uploads was ~53 MB of
   * strings before the turn even started. Core caps one dataUrl at
   * 3M chars (~2.25 MB of bytes) and stored images at 6M chars per
   * session; enforce the same bounds HERE, before reading files,
   * with an honest 413 instead of a downstream validation failure.
   */
  const MAX_IMAGE_ATTACHMENT_BYTES = 2_250_000;
  const MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES = 4_500_000;
  /** Resolve upload ids in the caller's scope to agent attachments. */
  const resolveAttachments = async (
    who: Principal,
    ids: string[]
  ): Promise<ChatAttachment[] | null> => {
    // Count cap (16) enforced by the chat route before this runs.
    const attachments: ChatAttachment[] = [];
    let imageBytesTotal = 0;
    for (const id of ids) {
      const upload = await scopedGet<UploadRecord>(who, UPLOADS_TABLE, id);
      if (!upload) return null;
      const attachment: ChatAttachment = {
        id: upload.id,
        name: upload.name,
        mime: upload.mime,
        kind: upload.kind === "pdf" ? "file" : upload.kind
      };
      if (upload.kind === "image") {
        if (upload.size > MAX_IMAGE_ATTACHMENT_BYTES) {
          throw new Error(
            "image attachment " + upload.name + " is too large to send to the model (" +
              Math.round(upload.size / 1024) + " KB, max " +
              Math.round(MAX_IMAGE_ATTACHMENT_BYTES / 1024) +
              " KB); downscale it before attaching"
          );
        }
        imageBytesTotal += upload.size;
        if (imageBytesTotal > MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES) {
          throw new Error(
            "image attachments are too large in total (max " +
              Math.round(MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES / 1024) +
              " KB of images per message); attach fewer or smaller images"
          );
        }
        // Symlink-aware: a planted uploads/ link must not let an
        // attachment read outside the caller's workspace.
        const bytes = await resolveWithinReal(agent.workspaceDirFor(scopeOf(who)), upload.path)
          .then((target) => readFile(target))
          .catch(() => undefined);
        if (!bytes) return null;
        attachment.dataUrl = "data:" + upload.mime + ";base64," + bytes.toString("base64");
      } else if (upload.text !== undefined) {
        attachment.text =
          upload.text.length > ATTACHMENT_TEXT_CAP
            ? upload.text.slice(0, ATTACHMENT_TEXT_CAP) + "\n[truncated]"
            : upload.text;
        if (upload.kind === "pdf") attachment.extracted = upload.extracted ?? true;
      } else if (upload.kind === "pdf") {
        // Honest: stored, downloadable, but no text could be extracted.
        attachment.extracted = false;
      }
      attachments.push(attachment);
    }
    return attachments;
  };

  /** Custom + project instructions for a turn, from the caller's scope. */
  const instructionsFor = async (
    who: Principal,
    projectId: string | undefined
  ): Promise<{ customInstructions?: string; projectInstructions?: string }> => {
    const settings = await settingsFor(who);
    const out: { customInstructions?: string; projectInstructions?: string } = {};
    const custom = [
      settings.assistantName?.trim()
        ? "Your name for this user is " + settings.assistantName.trim() +
          ". Use it when you introduce yourself or sign off."
        : "",
      settings.customInstructions.trim(),
      settings.persona?.trim() ?? ""
    ]
      .filter(Boolean)
      .join("\n\n");
    if (custom) out.customInstructions = custom;
    if (projectId) {
      const project = await scopedGet<ProjectRecord>(who, PROJECTS_TABLE, projectId);
      if (project?.instructions.trim()) out.projectInstructions = project.instructions;
    }
    return out;
  };

  /**
   * Admission control for one agent turn: per-caller and per-IP rate
   * limits plus the concurrent-turn gate. Returns a release function
   * and an AbortSignal that fires when the client disconnects (so a
   * closed tab stops burning model/tool time), or null after answering
   * 429. `callerKey` is the account id, "operator", or a channel scope.
   */
  const deletedAccounts = new Set<string>();
  // Per-session mutex shared by regenerate/edit (truncate+rerun) and
  // ordinary message/chat/webhook turns: one lock path, so the two
  // can never interleave on a transcript. Entries are dropped when
  // the chain drains so the map cannot grow per session forever.
  const sessionLocks = new Map<string, Promise<unknown>>();
  const withSessionLock = async <T,>(id: string, fn: () => Promise<T>): Promise<T> => {
    const previous = sessionLocks.get(id) ?? Promise.resolve();
    let releaseLock!: () => void;
    const mine = new Promise<void>((resolvePromise) => { releaseLock = resolvePromise; });
    const chained = previous.then(() => mine);
    sessionLocks.set(id, chained);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      releaseLock();
      if (sessionLocks.get(id) === chained) sessionLocks.delete(id);
    }
  };
  const activeTurns = new Map<string, Set<AbortController>>();
  const acquireTurn = (
    req: IncomingMessage,
    res: ServerResponse,
    callerKey: string
  ): { release: () => void; signal: AbortSignal } | null => {
    if (deletedAccounts.has(callerKey)) {
      json(res, 403, { error: "this account has been deleted" });
      return null;
    }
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
    let controllers = activeTurns.get(callerKey);
    if (!controllers) { controllers = new Set(); activeTurns.set(callerKey, controllers); }
    controllers.add(controller);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        controllers.delete(controller);
        if (controllers.size === 0) activeTurns.delete(callerKey);
        release();
      },
      signal: controller.signal
    };
  };

  const jsonLogs = (config.env.BLUD_LOG_FORMAT ?? "").trim().toLowerCase() === "json";

  /**
   * agent.run with metrics interception; every server turn goes through
   * here, and cron/socket turns through the same countedRun with the
   * same shared counters (see metrics.ts).
   */
  const runTurn: typeof agent.run = (sessionId, text, emit, options) =>
    countedRun(counters, agent, sessionId, text, emit, options);

  /* ---- design backend: queue, approvals, activity ---- */

  const queues = new SessionQueues();
  const approvals = new Approvals(store, approvalTimeoutMs(config.env));
  // Boot cleanup: approvals orphaned by a restart past their
  // deadline expire now, not whenever someone next lists them.
  void approvals.expireStale().catch(() => undefined);
  // Live SSE streams per session, so a queue POST from another request
  // can push a queue event into the running turn's stream.
  const queueListeners = new Map<string, Set<(type: string, data: unknown) => void>>();
  const emitQueueState = (sessionId: string): void => {
    const data = { type: "queue", ...queues.state(sessionId) };
    for (const listener of queueListeners.get(sessionId) ?? []) listener("queue", data);
  };

  const activityFor = async (
    who: Principal,
    kind: string,
    summary: string,
    sessionId?: string
  ): Promise<void> => {
    const scope = scopeOf(who);
    await recordActivity(store, {
      ...(scope ? { accountId: scope } : {}),
      kind,
      summary,
      ...(sessionId ? { sessionId } : {})
    }).catch(() => undefined);
  };

  type ExtraEmit = (type: string, data: unknown) => void;

  /** Approval gate for one chat turn: record + SSE card + activity. */
  const approvalGateFor = (
    who: Principal,
    sessionId: string,
    emitExtra?: ExtraEmit,
    chatTitle?: string
  ) =>
    async (request: {
      tool: string;
      args: Record<string, unknown>;
      classification: { category: string; gated: boolean; action: string };
      signal?: AbortSignal;
    }): Promise<"approve" | "reject" | "expire"> => {
      const scope = scopeOf(who);
      const decision = await approvals.request(
        {
          ...(scope ? { accountId: scope } : {}),
          sessionId,
          tool: request.tool,
          args: request.args,
          classification: request.classification as never,
          ...(chatTitle ? { chatTitle } : {}),
          requestedBy:
            who.kind === "account" ? who.account.email : "operator"
        },
        async (approval) => {
          emitExtra?.("approval_required", { type: "approval_required", approval });
          await activityFor(who, "approval_requested", "Approval requested: " + approval.action + " (" + approval.target + ")", sessionId);
        },
        request.signal
      );
      await activityFor(who, "approval_decided", "Approval " + decision + ": " + request.classification.action, sessionId);
      return decision;
    };

  /** Full run options for a chat turn: connections, caution, gate, instructions. */
  const turnOptionsFor = async (
    req: IncomingMessage,
    who: Principal,
    session: SessionRecord,
    input: {
      signal: AbortSignal;
      projectId?: string;
      attachments?: ChatAttachment[];
      mode?: "chat" | "research";
      emitExtra?: ExtraEmit;
    }
  ): Promise<ExtendedRunOptions> => ({
    ...runOptionsFor(req, session),
    signal: input.signal,
    caution: (await settingsFor(who)).caution ?? "balanced",
    approvalGate: approvalGateFor(who, session.id, input.emitExtra, session.title),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(await instructionsFor(who, input.projectId))
  });

  /**
   * Run one turn, then drain the session queue deterministically
   * (steer before task, FIFO within kind) as follow-up turns in the
   * same stream/response. With no first text, the queue itself is
   * drained from the top (idle-enqueue drain). Queued turns are
   * their own turns: the first turn's attachments and mode never
   * ride along. A steer item runs as a follow-up turn after the
   * current one — it is NOT injected mid-turn — and its prefix says
   * exactly that. An aborted turn stops the drain — queued items
   * remain until a later turn drains them or they are deleted.
   */
  const runWithQueue = async (input: {
    who: Principal;
    sessionId: string;
    text?: string;
    emit: (event: AgentEvent) => void;
    emitExtra?: ExtraEmit;
    options: ExtendedRunOptions;
  }): Promise<AgentEvent[]> => {
    const { who, sessionId } = input;
    if (input.emitExtra) {
      let listeners = queueListeners.get(sessionId);
      if (!listeners) {
        listeners = new Set();
        queueListeners.set(sessionId, listeners);
      }
      listeners.add(input.emitExtra);
    }
    queues.setRunning(sessionId, true);
    emitQueueState(sessionId);
    const events: AgentEvent[] = [];
    // Queued turns get the turn's plumbing (signal, gate, caution,
    // instructions) but never its attachments or research mode.
    const queuedOptions: ExtendedRunOptions = {
      ...input.options,
      attachments: undefined,
      mode: undefined
    };
    try {
      let text = input.text;
      let queued = text === undefined;
      for (;;) {
        if (text === undefined) {
          const next = queues.takeNext(sessionId);
          if (!next) break;
          emitQueueState(sessionId);
          text =
            next.kind === "steer"
              ? "[Queued steering update from the user, sent during the previous turn — apply it now]\n" +
                next.text
              : next.text;
        }
        const turnEvents = await runTurn(
          sessionId,
          text,
          input.emit,
          (queued ? queuedOptions : input.options) as Parameters<Agent["run"]>[3]
        );
        events.push(...turnEvents);
        await activityFor(who, "turn_completed", queued ? "Queued turn completed" : "Turn completed", sessionId);
        if (input.options.signal?.aborted) break;
        text = undefined;
        queued = true;
      }
    } finally {
      queues.setRunning(sessionId, false);
      emitQueueState(sessionId);
      if (input.emitExtra) {
        const listeners = queueListeners.get(sessionId);
        listeners?.delete(input.emitExtra);
        if (listeners && listeners.size === 0) queueListeners.delete(sessionId);
      }
    }
    return events;
  };

  /**
   * Drain the queue now when no turn is running: an item enqueued
   * while idle must run promptly, not sit until the NEXT message
   * and then run after it (out of order). The running flag and the
   * session-lock position are claimed synchronously, before the
   * enqueue response returns, so a message sent right after cannot
   * overtake the queued item. The caller checks idle synchronously
   * in the same tick, so the claim cannot race another drain.
   */
  const startQueueDrain = (
    req: IncomingMessage,
    who: Principal,
    session: SessionRecord
  ): void => {
    const sessionId = session.id;
    const callerKey = who.kind === "account" ? who.account.id : "operator";
    queues.setRunning(sessionId, true);
    emitQueueState(sessionId);
    const controller = new AbortController();
    let controllers = activeTurns.get(callerKey);
    if (!controllers) { controllers = new Set(); activeTurns.set(callerKey, controllers); }
    controllers.add(controller);
    void withSessionLock(sessionId, async () => {
      // Same admission as a chat turn (rate limit + turn gate), just
      // not tied to a response that has already returned. A deferred
      // drain leaves the item queued for the next turn's drain.
      let drained = false;
      let release: (() => void) | null = null;
      try {
        if (!limiter.check("chat|" + callerKey, limits.chatPerMinute).allowed) {
          deps.log("queue drain deferred: chat rate limit for " + callerKey);
          return;
        }
        release = await turnGate.acquireAsync(callerKey, {
          signal: controller.signal,
          timeoutMs: deps.gateWaitMs ?? 5 * 60 * 1000
        });
        if (!release) {
          deps.log("queue drain deferred: turn gate full for " + callerKey);
          return;
        }
        limiter.record("chat|" + callerKey, 60 * 1000);
        const row = await sessionMeta(sessionId);
        const options = await turnOptionsFor(req, who, session, {
          signal: controller.signal,
          projectId: row?.projectId
        });
        drained = true;
        await runWithQueue({
          who,
          sessionId,
          emit: () => undefined,
          options
        });
      } finally {
        release?.();
        // runWithQueue clears running in its own finally; deferred
        // or failed paths clear the claim here, inside the lock, so
        // a later turn's flag is never touched.
        if (!drained) {
          queues.setRunning(sessionId, false);
          emitQueueState(sessionId);
        }
      }
    })
      .catch((error) => {
        deps.log(
          "queue drain failed: " + (error instanceof Error ? error.message : String(error))
        );
      })
      .finally(() => {
        controllers.delete(controller);
        if (controllers.size === 0) activeTurns.delete(callerKey);
      });
  };

  const sessionKindOf = (
    session: SessionRecord,
    row: SessionMetaRecord | undefined
  ): "main" | "side" => row?.kind ?? session.kind ?? "side";

  /**
   * The scope's one persistent main chat, created on first ask.
   * Serialized per scope so concurrent asks cannot mint two mains.
   */
  const ensureMainSession = async (
    who: Principal,
    title?: string
  ): Promise<{ session: SessionRecord; row: SessionMetaRecord }> =>
    withSessionLock("main:" + (scopeOf(who) ?? "operator"), async () => {
      const meta = await allSessionMeta();
      const mine = (await agent.listSessions())
        .filter((session) => (session.accountId ?? undefined) === scopeOf(who) && sessionKindOf(session, meta.get(session.id)) === "main")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      let session = mine[0];
      if (!session) {
        session = await agent.createSession(
          "api",
          undefined,
          [],
          scopeOf(who),
          { kind: "main", title: title ?? "Main chat" }
        );
      }
      let row = meta.get(session.id);
      if (!row || row.kind !== "main" || row.archived) {
        row = {
          ...(row ?? { id: session.id, ...ownerField(who), updatedAt: nowIso() }),
          kind: "main",
          archived: false,
          updatedAt: nowIso()
        };
        await store.put(SESSION_META_TABLE, row);
      }
      return { session, row };
    });

  // Deep-health model probe, cached so a monitoring loop cannot hammer
  // the model endpoint. Shallow /healthz never probes anything.
  let deepCache: { at: number; ok: boolean; detail: string } | undefined;
  let deepInFlight: Promise<{ ok: boolean; detail: string }> | undefined;
  const probeModel = async (): Promise<{ ok: boolean; detail: string }> => {
    if (config.model.provider === "echo") return { ok: true, detail: "echo provider" };
    if (deepCache && Date.now() - deepCache.at < 30000) return deepCache;
    if (deepInFlight) return deepInFlight;
    deepInFlight = probeModelUncached().finally(() => { deepInFlight = undefined; });
    return deepInFlight;
  };
  const probeModelUncached = async (): Promise<{ ok: boolean; detail: string }> => {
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

  /* ---- static console files ----
   * The console is a fixed set of shipped files, so it is read ONCE
   * at boot into an in-memory map (body + pre-gzipped variant +
   * content-hash etag): no sync fs, no path resolution and no
   * compression work per request. Trade-off: editing console/
   * needs a restart to take effect, same as any shipped asset.
   * A symlink inside the console dir must not serve files outside
   * it, so every entry is realpath-checked against the root here.
   */
  interface StaticFile {
    body: Buffer;
    gzip?: Buffer;
    brotli?: Buffer;
    etag: string;
    type: string;
    cache: string;
    modified: string;
  }
  const COMPRESSIBLE = new Set([".html", ".css", ".js", ".json", ".svg", ".txt", ".xml"]);
  const staticFiles = new Map<string, StaticFile>();
  try {
    const root = resolve(consoleDir);
    const realRoot = realpathSync(root);
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        const key = prefix + "/" + entry.name;
        if (entry.isDirectory()) {
          walk(full, key);
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const real = realpathSync(full);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) continue;
        const stat = statSync(real);
        if (!stat.isFile()) continue;
        const body = readFileSync(real);
        const ext = extname(entry.name).toLowerCase();
        // HTML, the service worker and the manifest must revalidate
        // every load (a stale shell pins users to an old console);
        // etag 304s make that cheap. Icons/mascot art are stable
        // URLs, so a day of caching plus revalidation is safe.
        const revalidate = ext === ".html" || entry.name === "sw.js" || entry.name === "manifest.json";
        staticFiles.set(key, {
          body,
          gzip: COMPRESSIBLE.has(ext) && body.length >= 1024 ? gzipSync(body, { level: 9 }) : undefined,
          brotli: COMPRESSIBLE.has(ext) && body.length >= 1024
            ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } })
            : undefined,
          etag: '"' + createHash("sha256").update(body).digest("hex").slice(0, 32) + '"',
          type: MIME[ext] ?? "application/octet-stream",
          cache: revalidate ? "no-cache" : "public, max-age=2592000, stale-while-revalidate=86400",
          modified: stat.mtime.toUTCString()
        });
      }
    };
    walk(root, "");
  } catch (error) {
    deps.log("console static files unavailable: " + (error instanceof Error ? error.message : String(error)));
  }

  // The console is one inline-script HTML file, so script/style need
  // 'unsafe-inline'; everything else is locked to self. img/media
  // allow data:/blob: for attachment thumbnails and generated
  // artifact images; external markdown images load same-origin
  // through /v1/image-proxy on explicit tap, so img-src never needs
  // https: (which would allow tracking-pixel auto-load).
  // connect-src adds the Supabase auth origin the
  // console fetches directly (SUPABASE_URL in console/index.html —
  // keep the two in sync). frame-src blob:/data: covers sandboxed
  // srcdoc artifact frames and the same-origin app preview.
  // Turnstile (only when enabled) loads its script/frame from
  // challenges.cloudflare.com; the origin is added to exactly the
  // directives the widget needs and nowhere else.
  const turnstileOrigin = turnstileEnabled ? " https://challenges.cloudflare.com" : "";
  const CONSOLE_CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'" + turnstileOrigin,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' https://ayckgdgzmpdxeyygirzc.supabase.co" + turnstileOrigin,
    "frame-src 'self' blob: data:" + turnstileOrigin,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ");

  const serveStatic = (req: IncomingMessage, res: ServerResponse, pathname: string): boolean => {
    const CLEAN: Record<string,string> = { "/about": "/about.html", "/terms": "/terms.html", "/privacy": "/privacy.html" };
    let key = pathname === "/" ? "/index.html" : (CLEAN[pathname] ?? pathname);
    try {
      key = decodeURIComponent(key);
    } catch {
      return false;
    }
    const file = staticFiles.get(key);
    if (!file) return false;
    const acceptEncoding = String(req.headers["accept-encoding"] ?? "");
    const accepts = (coding: string): boolean =>
      acceptEncoding
        .split(",")
        .some((part) => {
          const [token, ...params] = part.trim().split(";");
          return token === coding && !params.some((param) => /^\s*q=0(\.0+)?\s*$/.test(param));
        });
    // Brotli first (smaller shell = less host egress), gzip fallback.
    const encoding = accepts("br") && file.brotli !== undefined
      ? "br"
      : accepts("gzip") && file.gzip !== undefined
        ? "gzip"
        : undefined;
    const etag = encoding ? file.etag.slice(0, -1) + "-" + encoding + '"' : file.etag;
    const headers: Record<string, string> = {
      "content-type": file.type,
      "cache-control": file.cache,
      etag,
      "last-modified": file.modified,
      vary: "Accept-Encoding",
      "content-security-policy": CONSOLE_CSP,
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      // Microphone stays available to self (voice input); the rest
      // of the powerful features the console never uses are off.
      "permissions-policy":
        "camera=(), microphone=(self), geolocation=(), payment=(), usb=(), display-capture=(), interest-cohort=()"
    };
    // HSTS only over HTTPS (direct or via the TLS proxy's forwarded
    // proto): sending it over plain HTTP is ignored by browsers and
    // would strand a local http deployment if it ever took effect.
    const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
    if (forwardedProto === "https") {
      headers["strict-transport-security"] = "max-age=31536000; includeSubDomains";
    }
    if (key === "/sw.js") headers["service-worker-allowed"] = "/";
    const ifNoneMatch = String(req.headers["if-none-match"] ?? "");
    const fresh = ifNoneMatch
      .split(",")
      .some((candidate) => {
        const value = candidate.trim().replace(/^W\//, "");
        return value === "*" || value === etag;
      });
    if (fresh) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    const body = encoding === "br" && file.brotli ? file.brotli
      : encoding === "gzip" && file.gzip ? file.gzip : file.body;
    headers["content-length"] = String(body.length);
    if (encoding) headers["content-encoding"] = encoding;
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  };

  const server = createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://" + (req.headers.host ?? "localhost"));
    } catch {
      json(res, 400, { error: "bad request URL" });
      return;
    }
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
    (res as ServerResponse & { bludAcceptEncoding?: string }).bludAcceptEncoding =
      String(req.headers["accept-encoding"] ?? "");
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
      if (path.startsWith("/v1/") && cookieCsrfBlocked(req)) {
        json(res, 403, { error: "cross-origin request blocked" });
        return;
      }
      if (path === "/healthz") {
        // Public liveness only: ok, version, uptime (plus store kind).
        // Model/chain/usage/backup/socket details and the ?deep=1
        // dependency checks are operator-only, behind the same
        // BLUD_API_KEY gate as /v1/metrics — the console and mobile
        // app need none of them.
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
              version: "1.1.0",
              node: process.version,
              store: config.store.kind,
              model: config.model.model,
              uptimeSeconds: Math.round(process.uptime()),
              ...extra
            }
          : {
              version: "1.1.0",
              // Store kind is harmless (and the CI smoke greps it);
              // model/chain/backup/socket detail stays operator-only.
              store: config.store.kind,
              uptimeSeconds: Math.round(process.uptime())
            };
        // ?deep=1 additionally probes the store and the model endpoint
        // (2s timeout, 30s cache) and answers 503 when either is down,
        // for readiness checks that must not route to a broken box.
        // Operator-gated like /v1/metrics: even the per-check ok
        // booleans tell an anonymous caller which dependency is down,
        // and each probe is work an unauthenticated loop can trigger.
        // The shallow form stays public and dependency-free.
        if (url.searchParams.get("deep") === "1") {
          if (!operator) {
            json(res, 403, { error: "operator api key required" });
            return;
          }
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
            checks: {
              store: { ok: storeOk, detail: storeDetail },
              model,
              backup
            }
          });
          return;
        }
        json(res, 200, { ok: true, ...base });
        return;
      }

      if ((method === "GET" || method === "HEAD") && !path.startsWith("/v1/")) {
        if (serveStatic(req, res, path)) return;
      }

      // The live Slack app posts to /api/slack/events. Keep that path and the
      // shorter /slack/events so a cutover only changes the host, never the
      // request URL Slack has stored.
      const slackAlias =
        method === "POST" &&
        (path === "/api/slack/events" || path === "/slack/events");

      if (!path.startsWith("/v1/") && !slackAlias) {
        // Humans following a stale/typo link get a branded page with a
        // way back in; API-ish callers keep the JSON error.
        if ((method === "GET" || method === "HEAD") && String(req.headers.accept ?? "").includes("text/html")) {
          const notFound = staticFiles.get("/404.html");
          if (notFound) {
            res.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
            res.end(method === "HEAD" ? undefined : notFound.body);
            return;
          }
        }
        json(res, 404, { error: "not found" });
        return;
      }

          /* ---- accounts: the app signs in here; no runtime API key needed */

          // Public sign-up config: whether Turnstile is on and the
          // (public) site key to render. The secret never leaves the
          // server; when off, siteKey is null and no widget renders.
          if (path === "/v1/auth/config" && method === "GET") {
            json(res, 200, {
              turnstile: {
                enabled: turnstileEnabled,
                siteKey: turnstileEnabled ? turnstileSiteKey : null
              }
            });
            return;
          }

          if (path === "/v1/auth/register" && method === "POST") {
            let body: { email?: unknown; password?: unknown; turnstileToken?: unknown };
            try {
              body = await readJson(req) as { email?: unknown; password?: unknown; turnstileToken?: unknown };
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
            // Turnstile (when both env keys are set): the widget
            // token is verified server-side before any account work.
            // Failure reveals nothing about the email.
            if (turnstileEnabled) {
              const token = typeof body.turnstileToken === "string" ? body.turnstileToken : "";
              if (!(await verifyTurnstile(token, clientIp(req)))) {
                json(res, 400, {
                  error: "complete the verification check and try again",
                  code: "turnstile_failed"
                });
                return;
              }
            }
            // Disposable mailboxes + a global daily ceiling: answer the
            // same generic 202 (no enumeration oracle), create nothing.
            const emailDomain = email.split("@")[1] ?? "";
            if (
              DISPOSABLE_EMAIL_DOMAINS.has(emailDomain) ||
              !limiter.hit("register-global", limits.registerGlobalPerDay, 24 * 60 * 60 * 1000).allowed
            ) {
              deps.log("register refused by sybil brake (disposable domain or global cap)");
              await limiter.flush();
              json(res, 202, {
                ok: true,
                message: "If that email can be registered, a verification code is on its way."
              });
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
            const outcome = await accounts.registerAttempt(email, password);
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
              body = await readJson(req) as { email?: unknown; code?: unknown };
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
              if (result.reason === "suspended") {
                json(res, 403, { error: "this account is suspended", code: "account_suspended" });
                return;
              }
              limiter.record(key, LOGIN_WINDOW_MS);
              json(res, 400, { error: "the code is wrong or has expired" });
              return;
            }
            limiter.clear(key);
            // Verification invalidated the pre-verification password
            // (pre-registration guard in accounts.ts): the owner sets
            // a real one via password reset. Flag it so clients can
            // route straight there instead of a dead login form.
            deps.onSessionIssued?.();
            json(res, 200, { ...result.session, passwordResetRequired: true }, { "set-cookie": sessionCookieHeader(req, result.session.token) });
            return;
          }

          if (path === "/v1/auth/resend" && method === "POST") {
            let body: { email?: unknown };
            try {
              body = await readJson(req) as { email?: unknown };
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
                json(res, 200, { pending: true, message: "if that account needs verification, a new code is on its way" });
                return;
              }
              // Unknown or already-verified accounts get the same answer, so this
              // endpoint cannot be used to probe which emails have accounts.
              json(res, 200, { pending: true, message: "if that account needs verification, a new code is on its way" });
              return;
            }
            // Fire-and-forget: awaiting SMTP only when the account
            // exists would make response time enumerate accounts.
            void sendVerificationCode(email, started.code).catch((error) => deps.log("verification email failed: " + (error instanceof Error ? error.message : String(error))));
            json(res, 200, { pending: true, message: "if that account needs verification, a new code is on its way" });
            return;
          }


          if (path === "/v1/auth/password-reset/request" && method === "POST") {
            let body: { email?: unknown };
            try {
              body = await readJson(req) as { email?: unknown };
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
              void sendPasswordResetCode(email, code).catch((error) => deps.log("password reset email failed: " + (error instanceof Error ? error.message : String(error))));
            }
            json(res, 200, generic);
            return;
          }

          if (path === "/v1/auth/password-reset/confirm" && method === "POST") {
            let body: { email?: unknown; code?: unknown; password?: unknown };
            try {
              body = await readJson(req) as { email?: unknown; code?: unknown; password?: unknown };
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
            if (!await accounts.resetPassword(email, code, password)) {
              limiter.record(key, LOGIN_WINDOW_MS);
              json(res, 400, { error: "the code is wrong or has expired" });
              return;
            }
            limiter.clear(key);
            credentialChanged("password-reset");
            json(res, 200, { reset: true, message: "password updated - sign in with the new password" });
            return;
          }

          if (path === "/v1/auth/login" && method === "POST") {
            let body: { email?: unknown; password?: unknown };
            try {
              body = await readJson(req) as { email?: unknown; password?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
            const password = typeof body.password === "string" ? body.password : "";
            const key = "login|" + email + "|" + clientIp(req);
            const ipKey = "login-ip|" + clientIp(req);
            const emailKey = "login-email|" + email;
            const attempt = limiter.check(key, LOGIN_MAX_ATTEMPTS);
            const ipAttempt = limiter.check(ipKey, limits.loginIpPer15Minutes);
            const emailAttempt = limiter.check(emailKey, limits.loginEmailPer15Minutes);
            if (!attempt.allowed || !ipAttempt.allowed || !emailAttempt.allowed) {
              const retry = Math.max(attempt.retryAfterMs, ipAttempt.retryAfterMs, emailAttempt.retryAfterMs);
              tooMany(res, retry, "too many attempts, try again later");
              return;
            }
            const result = await accounts.login(email, password);
            if (!result.ok) {
              if (result.reason === "suspended") {
                json(res, 403, { error: "this account is suspended", code: "account_suspended" });
                return;
              }
              if (result.reason === "reset-required") {
                // Correct password, but it predates the
                // pre-registered-password fix and may not be the
                // owner's: no session until they reset via the
                // emailed-code flow (console routes there on this
                // code). Not an enumeration oracle — the password
                // already matched.
                json(res, 403, {
                  error: "for your security, set a new password — we will email you a reset code",
                  code: "password_reset_required"
                });
                return;
              }
              if (result.reason === "unverified") {
                // Only reached with the correct password (accounts.ts
                // checks it first), so this is not an enumeration
                // oracle; it routes the owner to verification.
                json(res, 403, {
                  error: "confirm your email first - enter the 6-digit code we emailed you",
                  code: "email_unverified"
                });
                return;
              }
              limiter.record(key, LOGIN_WINDOW_MS);
              limiter.record(ipKey, LOGIN_WINDOW_MS);
              limiter.record(emailKey, LOGIN_WINDOW_MS);
              json(res, 401, { error: "email or password is wrong" });
              return;
            }
            limiter.clear(key);
            limiter.clear(emailKey);
            deps.onSessionIssued?.();
            json(res, 200, result.session, { "set-cookie": sessionCookieHeader(req, result.session.token) });
            return;
          }

          if (path === "/v1/auth/google" && method === "POST") {
            let body: { accessToken?: unknown };
            try {
              body = await readJson(req) as { accessToken?: unknown };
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
            if (accounts.isSuspendedIdentity(identity.email, identity.sub)) {
              json(res, 403, { error: "this account is suspended", code: "account_suspended" });
              return;
            }
            const session = accounts.signInWithGoogle(identity.email, identity.sub);
            if (!session) {
              json(res, 409, { error: "that email is linked to a different Google account" });
              return;
            }
            deps.onSessionIssued?.();
            json(res, 200, session, { "set-cookie": sessionCookieHeader(req, session.token) });
            return;
          }

          if (path === "/v1/auth/me" && method === "GET") {
            const presented = authToken(req);
            const account = accounts.authenticate(presented);
            if (!account) {
              json(res, 401, { error: "sign in first" },
                cookieToken(req) ? { "set-cookie": sessionCookieHeader(req, "") } : {});
              return;
            }
            // Sliding renewal + cookie migration: a still-valid
            // localStorage session gains the httpOnly cookie here, so
            // the next refresh survives even if storage is evicted.
            if (accounts.touchSession(presented)) credentialChanged("session-renewed");
            const details = accounts.details(account.id, config.env);
            json(res, 200, { account: details ?? account },
              { "set-cookie": sessionCookieHeader(req, presented) });
            return;
          }

          if (path === "/v1/account/sharing" && method === "GET") {
            const account = accounts.authenticate(authToken(req));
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
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            accounts.markSharingNoticeSeen(account.id);
            json(res, 200, { sharing: accounts.sharingEnabled(account.id), noticeRequired: false });
            return;
          }

          if (path === "/v1/account/sharing" && method === "PUT") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { sharing?: unknown };
            try {
              body = await readJson(req) as { sharing?: unknown };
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
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { currentPassword?: unknown; newPassword?: unknown };
            try {
              body = await readJson(req) as { currentPassword?: unknown; newPassword?: unknown };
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
              json(res, 400, { error: "this account has no password yet - use password reset to set one", code: "no_password" });
              return;
            }
            const key = "change-password|" + account.id + "|" + clientIp(req);
            const attempt = limiter.check(key, LOGIN_MAX_ATTEMPTS);
            if (!attempt.allowed) {
              tooMany(res, attempt.retryAfterMs, "too many attempts, try again later");
              return;
            }
            if (!await accounts.changePassword(account.id, currentPassword, newPassword, bearer(req))) {
              limiter.record(key, LOGIN_WINDOW_MS);
              json(res, 401, { error: "current password is wrong" });
              return;
            }
            limiter.clear(key);
            workspaceApi.invalidateScope(account.id);
            json(res, 200, { changed: true, message: "password changed - other sessions were signed out" });
            return;
          }

          if (path === "/v1/account/sessions" && method === "GET") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, { sessions: accounts.listSessions(account.id, bearer(req)) });
            return;
          }

          if (path === "/v1/account/sessions/revoke-all" && method === "POST") {
            const account = accounts.authenticate(authToken(req));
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
            credentialChanged("sessions-revoked");
            if (body.keepCurrent !== true) workspaceApi.invalidateScope(account.id);
            json(res, 200, { revoked: true, keptCurrent: body.keepCurrent === true });
            return;
          }

          const accountSessionMatch = /^\/v1\/account\/sessions\/([A-Za-z0-9_-]+)$/.exec(path);
          if (accountSessionMatch && method === "DELETE") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            const removed = accounts.revokeSession(account.id, accountSessionMatch[1] as string);
            json(res, removed ? 200 : 404, { removed });
            return;
          }

          if (path === "/v1/account/export" && method === "GET") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            const exportLimit = limiter.hit("export|" + account.id, limits.exportPerHour, 60 * 60 * 1000);
            if (!exportLimit.allowed) {
              tooMany(res, exportLimit.retryAfterMs, "export is limited to a few times an hour, try again later");
              return;
            }
            const details = accounts.details(account.id);
            const owned = (rows: { accountId?: string }[]) => rows.filter((row) => row.accountId === account.id);
            // Sequential load+filter: Promise.all held EVERY
            // account's sessions/memories/uploads in RAM at once
            // just to keep one account's rows.
            const ownSessions = owned(await store.list<SessionRecord & { id: string }>("sessions"));
            const ownMemories = owned(await store.list<{ id: string; accountId?: string }>("memories"));
            const ownJobs = owned(await store.list<JobRecord>(JOBS));
            const ownProjects = owned(await store.list<ProjectRecord>(PROJECTS_TABLE));
            const ownUploads = owned(await store.list<UploadRecord>(UPLOADS_TABLE));
            const ownMeta = owned(await store.list<SessionMetaRecord>(SESSION_META_TABLE));
            const ownSettings = await store.get<SettingsRecord>(SETTINGS_TABLE, account.id);
            const ownTodos = owned(await store.list<{ id: string; accountId?: string }>("todos"));
            const ownGoals = owned(await store.list<{ id: string; accountId?: string }>("goals"));
            const ownTracking = owned(await store.list<{ id: string; accountId?: string }>("tracking"));
            const ownPeople = owned(await store.list<{ id: string; accountId?: string }>("people"));
            const ownNotes = owned(await store.list<{ id: string; accountId?: string }>("notes"));
            const ownActivity = owned(await store.list<{ id: string; accountId?: string }>(ACTIVITY_TABLE));
            json(res, 200, {
              schemaVersion: 1,
              exportedAt: nowIso(),
              account: details
                ? { id: details.id, email: details.email, hasPassword: details.hasPassword, googleLinked: details.googleLinked }
                : { id: account.id, email: account.email },
              settings: {
                sharing: accounts.sharingEnabled(account.id),
                ...(ownSettings ? settingsView(ownSettings) : {})
              },
              connections: connections.status(account.id),
              connectors: connectorService.catalog(account.id),
              sessions: ownSessions,
              sessionMeta: ownMeta,
              memories: ownMemories,
              jobs: ownJobs,
              projects: ownProjects,
              // Upload metadata only; the files themselves are workspace
              // files, excluded like the rest (see note below). The
              // extracted text is included so the export stays useful.
              uploads: ownUploads,
              todos: ownTodos,
              goals: ownGoals,
              tracking: ownTracking,
              people: ownPeople,
              notes: ownNotes,
              activity: ownActivity,
              note: "Server-side data only. Phone-app transcripts live on the phone and are exported by the app itself; workspace files and connection tokens are not included."
            });
            return;
          }

          // Content/abuse report: any signed-in user can flag output or
          // behaviour; stored for operator review, rate-limited, capped.
          if (path === "/v1/report" && method === "POST") {
            const account = accounts.authenticate(authToken(req));
            if (!account) { json(res, 401, { error: "sign in first" }); return; }
            const reportLimit = limiter.hit("report|" + account.id, limits.reportPerDay, 24 * 60 * 60 * 1000);
            if (!reportLimit.allowed) { tooMany(res, reportLimit.retryAfterMs, "too many reports today, try again later"); return; }
            let body: { reason?: unknown; detail?: unknown; sessionId?: unknown };
            try { body = await readJson(req) as typeof body; } catch { json(res, 400, { error: "invalid JSON body" }); return; }
            const reason = typeof body.reason === "string" ? body.reason.slice(0, 120) : "";
            const detail = typeof body.detail === "string" ? body.detail.slice(0, 4000) : "";
            if (!reason && !detail) { json(res, 400, { error: "describe what you are reporting" }); return; }
            const id = "report-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
            await store.put("reports", {
              id, accountId: account.id, reason, detail,
              sessionId: typeof body.sessionId === "string" ? body.sessionId.slice(0, 120) : null,
              createdAt: nowIso(), status: "open"
            });
            deps.log("content report filed: " + id);
            json(res, 202, { ok: true, id });
            return;
          }

          /* ---- owner moderation: accounts + reports ----
           * Owner-only means the signed-in owner account
           * (accounts.isOwner) — not the operator API key and not any
           * other account. This is the one place the owner sees other
           * accounts, and only moderation fields (no chats/files). */
          if (path.startsWith("/v1/owner/")) {
            const who = principal(req);
            if (who.kind !== "account") {
              json(res, 401, { error: "sign in first" });
              return;
            }
            if (!who.owner) {
              json(res, 403, { error: "only this blud's owner can do that" });
              return;
            }
            if (path === "/v1/owner/accounts" && method === "GET") {
              const limit = Number(url.searchParams.get("limit") ?? 200);
              const offset = Number(url.searchParams.get("offset") ?? 0);
              json(res, 200, {
                accounts: accounts.listForOwner(config.env, limit, offset),
                total: accounts.count()
              });
              return;
            }
            const suspendMatch = /^\/v1\/owner\/accounts\/([A-Za-z0-9_-]+)\/(suspend|unsuspend)$/.exec(path);
            if (suspendMatch && method === "POST") {
              const targetId = suspendMatch[1] as string;
              const suspend = suspendMatch[2] === "suspend";
              if (suspend && targetId === who.account.id) {
                json(res, 400, { error: "you cannot suspend your own owner account" });
                return;
              }
              const updated = accounts.setSuspended(targetId, suspend, config.env);
              if (!updated) {
                json(res, 404, { error: "account not found" });
                return;
              }
              if (suspend) {
                // Sessions are already revoked by setSuspended;
                // also stop in-flight turns and scheduled jobs so a
                // suspended account does no further work. Jobs are
                // disabled (marked) rather than deleted, so
                // unsuspend restores exactly what suspension stopped
                // and a restart in between cannot re-arm them.
                for (const controller of activeTurns.get(targetId) ?? []) {
                  controller.abort(new Error("account suspended"));
                }
                for (const job of (await store.list<JobRecord>(JOBS)).filter((row) => row.accountId === targetId)) {
                  scheduler.unschedule(job.id);
                  if (job.enabled) {
                    job.enabled = false;
                    job.suspendedDisabled = true;
                    await store.put(JOBS, job);
                  }
                }
                workspaceApi.invalidateScope(targetId);
                credentialChanged("account-suspended");
              } else {
                for (const job of (await store.list<JobRecord>(JOBS)).filter((row) => row.accountId === targetId && row.suspendedDisabled)) {
                  job.enabled = true;
                  delete job.suspendedDisabled;
                  await store.put(JOBS, job);
                  try {
                    scheduler.schedule(job.id, job.expression, () => runCronJob(cronDeps, job.id), {
                      skipCurrentMinute: true
                    });
                  } catch { /* invalid stored expression: stays enabled for boot to log/skip */ }
                }
                credentialChanged("account-unsuspended");
              }
              deps.log("owner " + (suspend ? "suspended" : "unsuspended") + " account " + targetId);
              json(res, 200, { account: updated });
              return;
            }
            if (path === "/v1/owner/reports" && method === "GET") {
              const status = url.searchParams.get("status") ?? "";
              type ReportRecord = {
                id: string; accountId?: string; reason?: string; detail?: string;
                sessionId?: string | null; createdAt?: string; status?: string;
                actionedAt?: string; actionedBy?: string;
              };
              const rows = (await store.list<ReportRecord>("reports"))
                .filter((row) => !status || (row.status ?? "open") === status)
                .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
                .slice(0, 200)
                .map((row) => ({
                  ...row,
                  reporterEmail: row.accountId
                    ? accounts.details(row.accountId, config.env)?.email ?? null
                    : null
                }));
              json(res, 200, { reports: rows });
              return;
            }
            const reportMatch = /^\/v1\/owner\/reports\/([A-Za-z0-9_-]+)$/.exec(path);
            if (reportMatch && method === "POST") {
              let body: { status?: unknown };
              try { body = await readJson(req) as { status?: unknown }; }
              catch { json(res, 400, { error: "invalid JSON body" }); return; }
              if (body.status !== "dismissed" && body.status !== "actioned" && body.status !== "open") {
                json(res, 400, { error: "status must be dismissed, actioned or open" });
                return;
              }
              const report = await store.get<{ id: string } & Record<string, unknown>>("reports", reportMatch[1] as string);
              if (!report) {
                json(res, 404, { error: "report not found" });
                return;
              }
              report.status = body.status;
              report.actionedAt = nowIso();
              report.actionedBy = who.account.id;
              await store.put("reports", report);
              deps.log("owner set report " + String(report.id) + " to " + String(body.status));
              json(res, 200, { report });
              return;
            }
            json(res, 404, { error: "not found" });
            return;
          }

          if (path === "/v1/account" && method === "DELETE") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            let body: { password?: unknown; googleAccessToken?: unknown; confirmation?: unknown };
            try {
              body = await readJson(req) as { password?: unknown; googleAccessToken?: unknown; confirmation?: unknown };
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
              reauthed = typeof body.password === "string" && await accounts.checkPassword(account.id, body.password);
              if (!reauthed) limiter.record(key, LOGIN_WINDOW_MS);
            } else if (typeof body.googleAccessToken === "string" && body.googleAccessToken.length > 0) {
              const googleLimit = limiter.hit("google|" + clientIp(req), limits.googlePer15Minutes, LOGIN_WINDOW_MS);
              if (!googleLimit.allowed) {
                tooMany(res, googleLimit.retryAfterMs, "too many attempts, try again later");
                return;
              }
              const supabaseUrl = (config.env.BLUD_SUPABASE_URL ?? SUPABASE_URL_DEFAULT).trim();
              const identity = await verifySupabaseToken(body.googleAccessToken, supabaseUrl, config.env.BLUD_SUPABASE_JWT_SECRET);
              reauthed = Boolean(
                identity && accounts.checkGoogleIdentity(account.id, identity.email, identity.sub)
              );
            }
            if (!reauthed) {
              json(res, 401, {
                error: details?.hasPassword
                  ? "enter your password to delete the account"
                  : details?.googleLinked
                    ? "confirm with Google to delete the account"
                    : "set a password via password reset first, then delete the account",
                code: "reauth_required"
              });
              return;
            }
            // Tombstone + revoke FIRST: no new turn/persist for this
            // account from here on, in-flight turns abort, jobs stop.
            deletedAccounts.add(account.id);
            accounts.revokeAllSessions(account.id);
            credentialChanged("account-deleted");
            workspaceApi.invalidateScope(account.id);
            for (const controller of activeTurns.get(account.id) ?? []) {
              controller.abort(new Error("account deleted"));
            }
            for (const job of (await store.list<JobRecord>(JOBS)).filter((row) => row.accountId === account.id)) {
              scheduler.unschedule(job.id);
            }
            // Cascade: owned sessions + scratch state, memories, jobs,
            // connections, workspace, shared turns, then account row.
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
            // Console user-data: uploads metadata (files go with the
            // workspace below), projects, settings, session meta, push
            // subscriptions, heartbeat state, personal records.
            for (const table of [
              UPLOADS_TABLE,
              PROJECTS_TABLE,
              SESSION_META_TABLE,
              PUSH_SUBSCRIPTIONS_TABLE,
              WORKSPACE_ENV_TABLE,
              "todos",
              "goals",
              "tracking",
              "people",
              "notes",
              ACTIVITY_TABLE,
              APPROVALS_TABLE,
              IDEA_DISMISSALS_TABLE
            ]) {
              const rows = (await store.list<{ id: string; accountId?: string }>(table)).filter(
                (row) => row.accountId === account.id
              );
              for (const row of rows) await store.remove(table, row.id);
            }
            for (const frame of await store.list<BrowserFrameRecord>(BROWSER_FRAMES_TABLE).catch(() => [])) {
              if ((frame as { accountId?: string }).accountId === account.id) await store.remove(BROWSER_FRAMES_TABLE, frame.id).catch(() => undefined);
            }
            await store.remove(SETTINGS_TABLE, account.id);
            await store.remove(HEARTBEAT_TABLE, account.id);
            connections.clear(account.id);
            const deletedShares = deleteSharesForAccount(config.dataDir, account.id);
            await rm(agent.workspaceDirFor(account.id), { recursive: true, force: true }).catch((error) =>
              deps.log("workspace delete for " + account.id + " failed: " + String(error))
            );
            workspaceApi.invalidateScope(account.id);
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

          if (path === "/v1/browser/preview" && method === "GET") {
            const account = accounts.authenticate(authToken(req));
            if (!account) { json(res, 401, { error: "sign in first" }); return; }
            const preview = await browserManager.preview(account.id).catch(() => null);
            json(res, 200, preview ?? { active: false, url: "", title: "", image: null });
            return;
          }

          if (path === "/v1/connections" && method === "GET") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, { providers: connections.status(account.id), githubClientId: githubClientId || null });
            return;
          }

          // Pasted-token connect is gone (OAuth only): refuse with a
          // classified 410 and store nothing. GitHub connects via
          // device sign-in below (or OAuth); an already-stored
          // credential is untouched.
          if (path === "/v1/connections/github/token" && method === "POST") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            await readJson(req).catch(() => undefined);
            const message =
              "GitHub connects with sign-in only — pasted tokens are no longer accepted. " +
              "Use Connect GitHub in Settings → Connectors.";
            json(res, 410, {
              error: message,
              message,
              code: "oauth_only",
              action: "connect_github",
              retryable: false
            });
            return;
          }

          if (path === "/v1/connections/github/device/start" && method === "POST") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            if (!githubClientId) {
              json(res, 503, { error: "GitHub sign-in isn't set up on this server" });
              return;
            }
            const deviceLimit = limiter.hit(
              "connector|" + account.id,
              limits.connectorPerMinute,
              60 * 1000
            );
            if (!deviceLimit.allowed) {
              tooMany(res, deviceLimit.retryAfterMs, "too many connector attempts, try again later");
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
              deps.log("github device flow failed: " + (error instanceof Error ? error.message : String(error)));
              json(res, 502, { error: "GitHub sign-in didn't work just now — try again in a moment" });
            }
            return;
          }

          if (path === "/v1/connections/github/device/poll" && method === "POST") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            if (!githubClientId) {
              json(res, 503, { error: "GitHub sign-in isn't set up on this server" });
              return;
            }
            let body: { flowId?: unknown };
            try {
              body = await readJson(req) as { flowId?: unknown };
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
              // Expiring-token GitHub apps: store the OAuth envelope
              // so refresh can renew it; classic apps keep bare token.
              const stored = polled.refreshToken
                ? encodeOAuthCredential(
                    {
                      accessToken: polled.token,
                      refreshToken: polled.refreshToken,
                      expiresAt: polled.expiresAt
                    },
                    {}
                  )
                : polled.token;
              const connection = connections.set(account.id, "github", stored, user.login, scopes);
              credentialChanged("connect:github");
              json(res, 200, { state: "connected", provider: "github", connected: true, login: connection.login });
            } catch (error) {
              deps.log("github device flow failed: " + (error instanceof Error ? error.message : String(error)));
              json(res, 502, { error: "GitHub sign-in didn't work just now — try again in a moment" });
            }
            return;
          }

          if (path === "/v1/connections/github" && method === "DELETE") {
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            const removed = connections.remove(account.id, "github");
            if (removed) credentialChanged("disconnect:github");
            json(res, 200, { removed });
            return;
          }

          /* ---- connectors catalog: offered platforms, real status ---- */

          const connectorMatch =
            /^\/v1\/connectors(?:\/([a-z0-9_]+)(?:\/(connect|test|oauth\/start|oauth\/callback))?)?$/.exec(path);
          if (connectorMatch) {
            const connectorId = connectorMatch[1];
            const connectorAction = connectorMatch[2];
            // The OAuth callback arrives as a provider redirect in the
            // user's browser: no auth header rides along. The
            // single-use state minted at start binds the grant to the
            // account, so this one GET is answered without a session
            // and renders a small HTML landing page.
            if (connectorId && connectorAction === "oauth/callback" && method === "GET") {
              const sendPage = (status: number, heading: string, message: string): void => {
                res.writeHead(status, {
                  "content-type": "text/html; charset=utf-8",
                  "cache-control": "no-store",
                  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
                  "x-content-type-options": "nosniff",
                  "referrer-policy": "no-referrer",
                  "set-cookie": oauthStateCookieHeader(req, "")
                });
                res.end(oauthCallbackPage(heading, message));
              };
              try {
                // Shopify requires HMAC verification of the callback
                // query with the app secret before trusting it.
                if (connectorId === "shopify") {
                  const secret = (config.env.SHOPIFY_OAUTH_CLIENT_SECRET ?? "").trim();
                  const supplied = url.searchParams.get("hmac") ?? "";
                  const pairs = [...url.searchParams.entries()]
                    .filter(([key]) => key !== "hmac" && key !== "signature")
                    .sort(([a], [b]) => (a < b ? -1 : 1))
                    .map(([key, value]) => key + "=" + value)
                    .join("&");
                  const expected = secret
                    ? createHmac("sha256", secret).update(pairs).digest("hex")
                    : "";
                  const ok =
                    expected.length === supplied.length &&
                    expected.length > 0 &&
                    timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
                  const stamp = Number(url.searchParams.get("timestamp") ?? 0);
                  if (!ok || !stamp || Math.abs(Date.now() / 1000 - stamp) > 3600) {
                    sendPage(400, "Connection not completed", "Shopify sign-in could not be verified. Start the connection again from Connectors.");
                    return;
                  }
                }
                const providerError =
                  url.searchParams.get("error") ??
                  url.searchParams.get("error_description") ??
                  url.searchParams.get("error_message") ??
                  undefined;
                const callbackFields: Record<string, string> = {};
                for (const key of ["teamId", "configurationId", "team_id"]) {
                  const value = url.searchParams.get(key);
                  if (value) callbackFields[key] = value;
                }
                const entry = await connectorService.handleOAuthCallback(connectorId, {
                  ...(url.searchParams.get("code") ? { code: url.searchParams.get("code") as string } : {}),
                  ...(url.searchParams.get("state") ? { state: url.searchParams.get("state") as string } : {}),
                  ...(providerError ? { error: providerError.slice(0, 120) } : {}),
                  ...(cookieValue(req, OAUTH_STATE_COOKIE)
                    ? { cookieState: cookieValue(req, OAUTH_STATE_COOKIE) }
                    : {}),
                  ...(Object.keys(callbackFields).length ? { callbackFields } : {}),
                  redirectUri: webhookUrl(req, path, "")
                });
                credentialChanged("connect:" + connectorId);
                sendPage(
                  200,
                  "Connected",
                  entry.name + " is connected" +
                    (entry.accountLabel ? " as " + entry.accountLabel : "") +
                    ". You can close this tab and return to blud."
                );
              } catch (error) {
                if (!(error instanceof ConnectorServiceError)) throw error;
                if (error.detail) deps.log("connector " + connectorId + ": " + error.detail);
                sendPage(error.status, "Connection not completed", error.message);
              }
              return;
            }
            const account = accounts.authenticate(authToken(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            try {
              if (!connectorId && method === "GET") {
                json(res, 200, { connectors: connectorService.catalog(account.id) });
                return;
              }
              if (connectorId && !connectorAction && method === "DELETE") {
                const result = await connectorService.disconnectAsync(account.id, connectorId);
                credentialChanged("disconnect:" + connectorId);
                json(res, 200, result);
                return;
              }
              if (connectorId && connectorAction && method === "POST") {
                const limit = limiter.hit(
                  "connector|" + account.id,
                  limits.connectorPerMinute,
                  60 * 1000
                );
                if (!limit.allowed) {
                  tooMany(res, limit.retryAfterMs, "too many connector attempts, try again later");
                  return;
                }
                if (connectorAction === "test") {
                  const result = await connectorService.test(account.id, connectorId);
                  // Test may have refreshed (rotated) the stored grant.
                  credentialChanged("test:" + connectorId);
                  json(res, 200, result);
                  return;
                }
                if (connectorAction === "oauth/start") {
                  let startBody: { shop?: unknown };
                  try {
                    startBody = (await readJson(req)) as typeof startBody;
                  } catch {
                    json(res, 400, { error: "invalid JSON body" });
                    return;
                  }
                  // The redirect URI is this server's own public origin
                  // (BLUD_PUBLIC_URL, else trusted-proxy headers, else
                  // the Host) + the callback path — the exact value the
                  // operator registers on the provider app. OAuth codes
                  // must never land on a plaintext non-local origin.
                  const redirectUri = webhookUrl(
                    req,
                    "/v1/connectors/" + connectorId + "/oauth/callback",
                    ""
                  );
                  const redirect = new URL(redirectUri);
                  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname);
                  if (redirect.protocol !== "https:" && !localHost) {
                    json(res, 400, {
                      error:
                        "OAuth sign-in needs this server on an https origin (set BLUD_PUBLIC_URL to its public https URL), or localhost for development.",
                      code: "oauth_redirect_insecure"
                    });
                    return;
                  }
                  // Web console starts carry an Origin; bind those
                  // flows to this browser so a leaked authorize URL
                  // cannot link someone else's account into it.
                  const browserBound = Boolean(req.headers.origin);
                  const started = connectorService.startOAuth(account.id, connectorId, {
                    ...(typeof startBody.shop === "string" ? { shop: startBody.shop } : {}),
                    redirectUri,
                    ...(browserBound ? { browserBound: true } : {})
                  });
                  json(
                    res,
                    200,
                    { authorizeUrl: started.authorizeUrl, redirectUri },
                    browserBound
                      ? { "set-cookie": oauthStateCookieHeader(req, started.state) }
                      : {}
                  );
                  return;
                }
                // Pasted-credential connect is gone (OAuth only):
                // drain whatever was sent, then the service refuses
                // with 410 oauth_only and stores nothing.
                await readJson(req).catch(() => undefined);
                const connector = await connectorService.connect(account.id, connectorId);
                credentialChanged("connect:" + connectorId);
                json(res, 200, { connector });
                return;
              }
              json(res, 404, { error: "not found" });
              return;
            } catch (error) {
              if (error instanceof ConnectorServiceError) {
                // Detail is operator-log material (provider status);
                // the client gets the friendly classified payload.
                if (error.detail) {
                  deps.log("connector " + (connectorId ?? "?") + ": " + error.detail);
                }
                json(res, error.status, {
                  error: error.message,
                  message: error.message,
                  code: error.code,
                  ...(error.action ? { action: error.action } : {}),
                  ...(error.appUrl ? { appUrl: error.appUrl } : {}),
                  ...(error.env ? { env: error.env } : {}),
                  retryable: error.retryable
                });
                return;
              }
              throw error;
            }
          }

          if (path === "/v1/auth/logout" && method === "POST") {
            const loggingOut = accounts.authenticate(authToken(req));
            accounts.logout(authToken(req));
            if (loggingOut) credentialChanged("logout");
            if (loggingOut) workspaceApi.invalidateScope(loggingOut.id);
            res.writeHead(204, { "set-cookie": sessionCookieHeader(req, "") });
            res.end();
            return;
          }

          // Everything below needs a principal, except channel metadata
          // (the console's bootstrap, holds no secrets) and channel
          // webhooks, whose providers cannot present our credentials and
          // are authenticated by the adapter's own verify() instead.
          let who = principal(req);
          // Preview iframes authenticate with the signed preview cookie
          // (issued by POST /v1/workspace/preview-token); it is honored
          // ONLY for the preview proxy path, nothing else.
          if (
            who.kind === "anonymous" &&
            (path === "/v1/workspace/preview" || path.startsWith("/v1/workspace/preview/"))
          ) {
            const previewWho = workspaceApi.principalForPreviewCookie(req.headers.cookie);
            // Preview cookies authorize the proxy only, never exec:
            // owner is always false on this path.
            if (previewWho) {
              who =
                previewWho.kind === "operator"
                  ? previewWho
                  : { kind: "account", account: previewWho.account, owner: false };
            }
          }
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

      // ---- workspace coding environment: files/terminal/devserver/git/env ----
      // Behind the principal gate above (anonymous already 401'd);
      // workspace.ts scopes every route to the caller's workspace.
      if ((path === "/v1/workspace" || path.startsWith("/v1/workspace/")) && who.kind !== "anonymous") {
        // Disk-quota pre-flight for the routes that run code or fetch
        // trees (terminal, dev server, git incl. clone): putFile
        // already gates itself in workspace.ts, and file DELETE /
        // tree / read stay open so an over-quota user can clean up.
        // Best-effort: a command already running can overshoot, but
        // no new one starts at/over quota.
        if (
          method === "POST" &&
          (path === "/v1/workspace/terminal" ||
            path === "/v1/workspace/devserver" ||
            path === "/v1/workspace/git")
        ) {
          const problem = await workspaceQuotaProblem(
            config.env,
            agent.workspaceDirFor(scopeOf(who)),
            0,
            { excludeAccountsDir: who.kind !== "account" }
          );
          if (problem) {
            json(res, 413, { error: problem });
            return;
          }
        }
        await workspaceApi.handle(req, res, url, path, who);
        return;
      }

      /* ---- external markdown images: tap-to-load via proxy ----
       * Behind the principal gate (anonymous already 401'd); the
       * console <img> carries the session cookie same-origin, so
       * CSP img-src stays 'self' and nothing loads until tapped. */
      if (path === "/v1/image-proxy" && method === "GET") {
        const target = url.searchParams.get("url") ?? "";
        if (!target || target.length > 4096) {
          json(res, 400, { error: "image url is required" });
          return;
        }
        const proxyLimit = limiter.hit(
          "image-proxy|" + (who.kind === "account" ? who.account.id : "operator"),
          limits.imageProxyPerHour,
          60 * 60 * 1000
        );
        if (!proxyLimit.allowed) {
          tooMany(res, proxyLimit.retryAfterMs, "too many image loads, try again later");
          return;
        }
        try {
          const image = await (deps.imageProxyFetch ?? fetchProxiedImage)(target);
          res.writeHead(200, {
            "content-type": image.contentType,
            "content-length": image.body.length,
            "cache-control": "private, max-age=3600",
            "x-content-type-options": "nosniff",
            // A proxied SVG navigated to directly must not run script
            // in this origin; as an <img> it never could.
            "content-security-policy": "default-src 'none'; sandbox",
            "cross-origin-resource-policy": "same-origin",
            "referrer-policy": "no-referrer"
          });
          res.end(image.body);
        } catch (error) {
          if (error instanceof ImageProxyError) {
            json(res, error.status, { error: error.message });
          } else {
            deps.log(
              "image proxy failed: " + (error instanceof Error ? error.message : String(error))
            );
            json(res, 502, { error: "image could not be fetched" });
          }
        }
        return;
      }

      /* ---- channels */

      if (path === "/v1/channels" && method === "GET") {
        const list = await channels.list();
        // Anonymous callers (console bootstrap / CI smoke) get names
        // only; enabled state and capabilities are for principals.
        // Reality rule: a channel with no configured adapter is not
        // "enabled" and claims no capabilities — the static catalog
        // describes what it WOULD do once the operator configures it
        // (setupRequired), not what this deployment can do now.
        // Web chat, the API and cron are intrinsic to this server.
        const intrinsic = new Set(["web-chat", "api", "cron"]);
        json(res, 200, {
          channels:
            who.kind === "anonymous"
              ? list.map((channel) => ({ id: channel.id, label: channel.label }))
              : list.map((channel) => {
                  const configured = intrinsic.has(channel.id) || adapters.has(channel.id);
                  return {
                    ...channel,
                    configured,
                    enabled: configured && channel.enabled,
                    capabilities: configured
                      ? channel.capabilities.filter(
                          (capability) =>
                            capability !== "socket-mode" ||
                            Boolean((config.env.SLACK_APP_TOKEN ?? "").trim())
                        )
                      : []
                  };
                })
        });
        return;
      }

      if (channelMatch && (method === "POST" || method === "PATCH")) {
        const body = await readJson(req) as { enabled?: boolean };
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
        // The tool list is a capability claim, so it matches what a
        // turn for this principal could really invoke: connector
        // tools appear only when this account has that platform
        // connected (the operator principal has no account
        // connections, so connector tools are absent there too —
        // the catalog at /v1/connectors is the per-account truth).
        const browserConfigured =
          config.browser.chain.length > 0 || config.browser.chromiumPath.trim().length > 0;
        const specs = tools.specs().filter((spec) => {
          if (spec.name.startsWith("browser_") && !browserConfigured) return false;
          const provider = CONNECTOR_TOOL_PROVIDERS.get(spec.name);
          if (!provider) return true;
          return who.kind === "account" && Boolean(connections.get(who.account.id, provider));
        });
        json(res, 200, { tools: specs });
        return;
      }

      // On-device model tool fork: ONE cheap allowlisted tool first
      // (weather, free). Auth is the principal gate above (Bearer
      // session token on mobile); anything not allowlisted is 403,
      // never a general tool-exec surface. Mid-turn disconnect
      // aborts the tool via req close.
      if (path === "/v1/tools/call" && method === "POST") {
        const limit = limiter.hit(
          "tool-call|" + (who.kind === "account" ? who.account.id : "operator"), 60, 60 * 60 * 1000);
        if (!limit.allowed) { tooMany(res, limit.retryAfterMs, "too many tool calls, try again later"); return; }
        let body: { name?: unknown; arguments?: unknown };
        try { body = await readJson(req) as typeof body; }
        catch { json(res, 400, { error: "invalid JSON body" }); return; }
        const name = typeof body.name === "string" ? body.name : "";
        if (name !== "weather") { json(res, 403, { error: "tool not allowlisted for on-device calls" }); return; }
        const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
          ? body.arguments as Record<string, unknown> : {};
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(new Error("tool timed out")), 15000);
        req.on("close", () => ctl.abort(new Error("client disconnected")));
        try {
          const result = await tools.call(name, args, {
            workspaceDir: agent.workspaceDirFor(scopeOf(who)),
            store, config, channel: "api",
            ...(who.kind === "account" ? { accountId: who.account.id } : {}),
            signal: ctl.signal
          });
          if (!res.writableEnded) json(res, 200, { name, result });
        } catch (error) {
          if (!res.writableEnded) {
            json(res, error instanceof ToolError ? 400 : 502,
              { error: error instanceof Error ? error.message : "tool failed" });
          }
        } finally { clearTimeout(timer); }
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
        // ?q= full-text search over own sessions (title + message
        // bodies); ?archived=1 lists archived only, ?archived=all
        // lists everything, default hides archived. ?limit= ≤ 200.
        const query = (url.searchParams.get("q") ?? "").trim().slice(0, 200).toLocaleLowerCase();
        const offset = Math.max(0, Math.trunc(Number(url.searchParams.get("offset"))) || 0);
        const archivedParam = url.searchParams.get("archived");
        const tagParam = (url.searchParams.get("tag") ?? "").trim().toLocaleLowerCase().slice(0, 24);
        const limit = Math.min(
          200,
          Math.max(1, Math.trunc(Number(url.searchParams.get("limit"))) || 50)
        );
        const meta = await allSessionMeta();
        // Store-level projection: scoped summaries only, message
        // bodies never loaded for a list/search (searchMatch is
        // computed store-side). Meta merge + pinned sort + slice
        // happen here on the summaries.
        const summaries = await agent.listSessionSummaries({
          ...(who.kind === "account" ? { accountId: who.account.id } : {}),
          ...(query ? { query } : {})
        });
        const sessions = summaries
          .filter((session) => session.messageCount > 0)
          .filter((session) => {
            const archived = meta.get(session.id)?.archived ?? false;
            if (archivedParam === "1") return archived;
            if (archivedParam === "all") return true;
            return !archived;
          })
          .filter((session) => {
            if (tagParam && !(meta.get(session.id)?.tags ?? []).includes(tagParam)) return false;
            if (!query) return true;
            const row = meta.get(session.id);
            const title = row?.title ?? "";
            return title.toLocaleLowerCase().includes(query) || session.searchMatch === true ||
              (row?.tags ?? []).some((tag) => tag.includes(query));
          })
          // Pinned first; summary order (updatedAt desc) otherwise.
          .sort(
            (a, b) =>
              Number(meta.get(b.id)?.pinned ?? false) - Number(meta.get(a.id)?.pinned ?? false)
          )
          .slice(offset, offset + limit)
          .map((session) => {
            const row = meta.get(session.id);
            return {
              id: session.id,
              channel: session.channel,
              title: row?.title ?? session.preview,
              pinned: row?.pinned ?? false,
              archived: row?.archived ?? false,
              projectId: row?.projectId ?? null,
              tags: row?.tags ?? [],
              kind: row?.kind ?? session.kind ?? "side",
              createdAt: session.createdAt,
              updatedAt: session.updatedAt,
              messages: session.messageCount,
              preview: session.preview
            };
          });
        json(res, 200, { sessions });
        return;
      }

      if (path === "/v1/sessions/main" && method === "POST") {
        // Get-or-create the scope's one persistent main chat.
        let title: string | undefined;
        try {
          const body = await readJson(req) as { title?: unknown };
          if (typeof body.title === "string" && body.title.trim()) {
            title = body.title.trim().slice(0, 200);
          }
        } catch {
          // No/invalid body is fine: the main chat needs no input.
        }
        const { session, row } = await ensureMainSession(who, title);
        json(res, 200, {
          session: {
            id: session.id,
            channel: session.channel,
            kind: "main",
            title: row.title ?? session.title ?? "Main chat",
            pinned: row.pinned ?? false,
            archived: false,
            projectId: row.projectId ?? null,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt
          }
        });
        return;
      }

      if (path === "/v1/sessions" && method === "POST") {
        let body: {
          channel?: unknown;
          externalId?: unknown;
          skills?: unknown;
          kind?: unknown;
          title?: unknown;
        };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (body.kind !== undefined && body.kind !== "main" && body.kind !== "side") {
          json(res, 400, { error: "kind must be main or side" });
          return;
        }
        if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
          json(res, 400, { error: "title must be a string" });
          return;
        }
        if (body.channel !== undefined && typeof body.channel !== "string") {
          json(res, 400, { error: "channel must be a string" });
          return;
        }
        const title =
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim().slice(0, 200)
            : undefined;
        if (body.kind === "main") {
          // Exactly one main per scope: asking again returns it.
          const { session, row } = await ensureMainSession(who, title);
          json(res, 200, {
            session: {
              id: session.id,
              channel: session.channel,
              kind: "main",
              title: row.title ?? session.title ?? "Main chat",
              createdAt: session.createdAt,
              updatedAt: session.updatedAt
            }
          });
          return;
        }
        const ownCount = (
          await agent.listSessionSummaries(
            who.kind === "account" ? { accountId: who.account.id } : {}
          )
        ).length;
        if (ownCount >= envLimit(config.env, "BLUD_MAX_SESSIONS_PER_ACCOUNT", 500)) {
          json(res, 413, { error: "session limit reached — delete some chats first" });
          return;
        }
        const session = await agent.createSession(
          typeof body.channel === "string" && body.channel ? body.channel : "api",
          typeof body.externalId === "string" ? body.externalId : undefined,
          Array.isArray(body.skills)
            ? body.skills.filter((skill): skill is string => typeof skill === "string")
            : [],
          scopeOf(who),
          { kind: "side", ...(title ? { title } : {}) }
        );
        await store.put(SESSION_META_TABLE, {
          id: session.id,
          ...ownerField(who),
          kind: "side",
          ...(title ? { title } : {}),
          updatedAt: nowIso()
        } satisfies SessionMetaRecord);
        json(res, 201, {
          session: {
            id: session.id,
            channel: session.channel,
            kind: "side",
            title: title ?? null,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt
          }
        });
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
        const row = await sessionMeta(session.id);
        // Persisted browser-card frames ride alongside history so a
        // reloaded card keeps its picture and page title.
        const browserFrames = (await store.list<BrowserFrameRecord>(BROWSER_FRAMES_TABLE).catch(() => []))
          .filter((frame) => frame.sessionId === session.id)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          .map((frame) => ({ url: frame.url, title: frame.title, image: frame.image, createdAt: frame.createdAt }));
        // Messages pass through as stored (createdAt included when
        // core records it); meta fields ride alongside.
        json(res, 200, {
          session: {
            ...session,
            browserFrames,
            title: row?.title ?? session.title ?? null,
            pinned: row?.pinned ?? false,
            archived: row?.archived ?? false,
            projectId: row?.projectId ?? null,
            tags: row?.tags ?? [],
            feedback: Object.fromEntries(
              (await scopedList<FeedbackRecord>(who, FEEDBACK_TABLE))
                .filter((f) => f.sessionId === session.id)
                .map((f) => [f.messageKey, f.rating])
            ),
            kind: sessionKindOf(session, row)
          }
        });
        return;
      }

      if (sessionMatch && method === "DELETE") {
        const sessionId = sessionMatch[1] as string;
        const session = await agent.getSession(sessionId);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        if (sessionKindOf(session, await sessionMeta(sessionId)) === "main") {
          json(res, 409, { error: "the main chat cannot be deleted" });
          return;
        }
        await store.remove("sessions", sessionId);
        await store.remove(SESSION_META_TABLE, sessionId);
        for (const frame of await store.list<BrowserFrameRecord>(BROWSER_FRAMES_TABLE).catch(() => [])) {
          if (frame.sessionId === sessionId) await store.remove(BROWSER_FRAMES_TABLE, frame.id).catch(() => undefined);
        }
        const state = await store.list<{ id: string; sessionId?: string }>("session_state");
        for (const row of state) {
          if (row.sessionId === sessionId || row.id.startsWith(sessionId + ":")) await store.remove("session_state", row.id);
        }
        // Stored idempotency responses duplicate this session's reply
        // bodies; they go with the session.
        for (const f of await store.list<FeedbackRecord>(FEEDBACK_TABLE).catch(() => [])) {
          if (f.sessionId === sessionId) await store.remove(FEEDBACK_TABLE, f.id).catch(() => undefined);
        }
        idempotencyPurgeSessions(new Set([sessionId]));
        await idempotencyWriter.flush();
        json(res, 200, { removed: true, sessionId });
        return;
      }

      /* ---- chat management: title/pin/archive/project, export, rerun ---- */

      if (sessionMatch && method === "PATCH") {
        const sessionId = sessionMatch[1] as string;
        const session = await agent.getSession(sessionId);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        let body: { title?: unknown; pinned?: unknown; archived?: unknown; projectId?: unknown; tags?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const row: SessionMetaRecord = (await sessionMeta(sessionId)) ?? {
          id: sessionId,
          ...ownerField(who),
          updatedAt: nowIso()
        };
        if (body.title !== undefined) {
          if (body.title !== null && typeof body.title !== "string") {
            json(res, 400, { error: "title must be a string" });
            return;
          }
          const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "";
          if (title) row.title = title;
          else delete row.title;
        }
        if (body.pinned !== undefined) {
          if (typeof body.pinned !== "boolean") {
            json(res, 400, { error: "pinned must be a boolean" });
            return;
          }
          row.pinned = body.pinned;
        }
        if (body.archived !== undefined) {
          if (typeof body.archived !== "boolean") {
            json(res, 400, { error: "archived must be a boolean" });
            return;
          }
          if (body.archived && sessionKindOf(session, row) === "main") {
            json(res, 409, { error: "the main chat cannot be archived" });
            return;
          }
          row.archived = body.archived;
        }
        if (body.projectId !== undefined) {
          if (body.projectId === null || body.projectId === "") {
            delete row.projectId;
          } else if (typeof body.projectId === "string") {
            const project = await scopedGet<ProjectRecord>(who, PROJECTS_TABLE, body.projectId);
            if (!project) {
              json(res, 404, { error: "unknown project" });
              return;
            }
            row.projectId = project.id;
          } else {
            json(res, 400, { error: "projectId must be a string or null" });
            return;
          }
        }
        if (body.tags !== undefined) {
          const tags = normalizeTags(body.tags);
          if (!tags) {
            json(res, 400, { error: "tags must be an array of up to 8 short strings" });
            return;
          }
          if (tags.length) row.tags = tags;
          else delete row.tags;
        }
        row.updatedAt = nowIso();
        await store.put(SESSION_META_TABLE, row);
        json(res, 200, {
          session: {
            id: sessionId,
            title: row.title ?? session.title ?? null,
            pinned: row.pinned ?? false,
            archived: row.archived ?? false,
            projectId: row.projectId ?? null,
            tags: row.tags ?? [],
            kind: sessionKindOf(session, row),
            updatedAt: session.updatedAt
          }
        });
        return;
      }

      const sessionFeedbackMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/feedback$/.exec(path);
      if (sessionFeedbackMatch && method === "POST") {
        const sessionId = sessionFeedbackMatch[1] as string;
        const session = await agent.getSession(sessionId);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        let body: { messageKey?: unknown; rating?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const messageKey = typeof body.messageKey === "string" ? body.messageKey.slice(0, 128) : "";
        if (!messageKey || (body.rating !== 1 && body.rating !== -1 && body.rating !== 0)) {
          json(res, 400, { error: "messageKey and rating (1, -1 or 0) are required" });
          return;
        }
        const id = sessionId + ":" + messageKey;
        if (body.rating === 0) {
          await store.remove(FEEDBACK_TABLE, id).catch(() => undefined);
        } else {
          await store.put(FEEDBACK_TABLE, {
            id, ...ownerField(who), sessionId, messageKey,
            rating: body.rating, updatedAt: nowIso()
          } satisfies FeedbackRecord);
        }
        json(res, 200, { ok: true, messageKey, rating: body.rating });
        return;
      }

      if (path === "/v1/sessions/import" && method === "POST") {
        let body: { conversations?: unknown };
        try {
          body = await readJson(req, 8 * 1024 * 1024) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const conversations = parseImportedConversations(body.conversations);
        if (!conversations.length) {
          json(res, 400, { error: "no importable conversations found (blud, ChatGPT or Claude export JSON)" });
          return;
        }
        const ownCount = (
          await agent.listSessionSummaries(
            who.kind === "account" ? { accountId: who.account.id } : {}
          )
        ).length;
        if (ownCount + conversations.length > envLimit(config.env, "BLUD_MAX_SESSIONS_PER_ACCOUNT", 500)) {
          json(res, 413, { error: "session limit reached — delete some chats first" });
          return;
        }
        const imported: { id: string; title: string; messages: number }[] = [];
        for (const conv of conversations) {
          const session = await agent.createSession("import", undefined, [], scopeOf(who), {
            kind: "side", title: conv.title
          });
          session.messages = conv.messages.map((m) => ({
            id: newId("msg"), role: m.role, content: m.content,
            createdAt: m.createdAt ?? nowIso()
          }));
          session.updatedAt = nowIso();
          await store.put("sessions", session);
          await store.put(SESSION_META_TABLE, {
            id: session.id, ...ownerField(who), kind: "side",
            title: conv.title, tags: ["imported"], updatedAt: nowIso()
          } satisfies SessionMetaRecord);
          imported.push({ id: session.id, title: conv.title, messages: conv.messages.length });
        }
        json(res, 201, { imported });
        return;
      }

      const sessionExportMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/export$/.exec(path);
      if (sessionExportMatch && method === "GET") {
        const session = await agent.getSession(sessionExportMatch[1] as string);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        const format = url.searchParams.get("format") ?? "md";
        if (format !== "md" && format !== "json") {
          json(res, 400, { error: "format must be md or json" });
          return;
        }
        const row = await sessionMeta(session.id);
        const filename =
          (row?.title ?? "blud-conversation").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 80) ||
          "blud-conversation";
        if (format === "json") {
          const payload = JSON.stringify(
            {
              id: session.id,
              title: row?.title ?? null,
              channel: session.channel,
              projectId: row?.projectId ?? null,
              createdAt: session.createdAt,
              updatedAt: session.updatedAt,
              messages: session.messages
            },
            null,
            2
          );
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-disposition": 'attachment; filename="' + filename + '.json"',
            "cache-control": "no-store"
          });
          res.end(payload);
          return;
        }
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": 'attachment; filename="' + filename + '.md"',
          "cache-control": "no-store"
        });
        res.end(
          sessionExportMarkdown({
            id: session.id,
            ...(row?.title ? { title: row.title } : {}),
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            messages: session.messages
          })
        );
        return;
      }


      /* ---- steer/task queue ---- */

      const queueMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/queue$/.exec(path);
      if (queueMatch && (method === "POST" || method === "GET")) {
        const sessionId = queueMatch[1] as string;
        const session = await agent.getSession(sessionId);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        if (method === "GET") {
          json(res, 200, queues.state(sessionId));
          return;
        }
        let body: { text?: unknown; kind?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          json(res, 400, { error: "text is required" });
          return;
        }
        if (body.text.length > 8000) {
          json(res, 413, { error: "queued text is too long (max 8000 characters)" });
          return;
        }
        if (body.kind !== "steer" && body.kind !== "task") {
          json(res, 400, { error: "kind must be steer or task" });
          return;
        }
        const wasRunning = queues.state(sessionId).running;
        const queued = queues.enqueue(sessionId, body.text, body.kind);
        if (!queued) {
          json(res, 429, { error: "queue is full (max 20) — let some items run first" });
          return;
        }
        // Idle: drain now (synchronous claim, before any await) so
        // the item runs in order instead of after the next message.
        // Running: the current turn's drain picks it up.
        if (!wasRunning) startQueueDrain(req, who, session);
        await activityFor(
          who,
          "queued",
          "Queued " + body.kind + ": " + body.text.trim().slice(0, 120),
          sessionId
        );
        emitQueueState(sessionId);
        json(res, 201, {
          item: queued.item,
          position: queued.position,
          // True when it waits behind a running turn; false when the
          // idle drain started it immediately.
          queued: wasRunning
        });
        return;
      }
      const queueItemMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/queue\/([A-Za-z0-9_-]+)$/.exec(path);
      if (queueItemMatch && method === "DELETE") {
        const sessionId = queueItemMatch[1] as string;
        const session = await agent.getSession(sessionId);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        const removed = queues.remove(sessionId, queueItemMatch[2] as string);
        if (removed) emitQueueState(sessionId);
        json(res, 200, { removed });
        return;
      }

      // Regenerate / edit-and-rerun: truncate the stored transcript at
      // a user message, then run that (or the edited) text as a fresh
      // turn, SSE when asked. The whole truncate+rerun runs under
      // withSessionLock, and ordinary message/chat/webhook turns take
      // the SAME lock around runTurn, so a regenerate can never
      // truncate under a running turn (or vice versa) — truncation
      // itself is outside the agent's internal lock, hence this one.
      // Attachments stored on the original user message ride along.
      const rerunTurn = async (
        session: SessionRecord,
        truncateAt: number,
        text: string,
        attachments?: Attachment[]
      ): Promise<void> => {
        const turn = acquireTurn(req, res, who.kind === "account" ? who.account.id : "operator");
        if (!turn) return;
        // Retain the old transcript until the rerun succeeds: on
        // failure it is restored, so regenerate never destroys the
        // previous answer for a failed attempt.
        const originalMessages = session.messages;
        let rerunOk = false;
        const restoreOriginal = async (): Promise<void> => {
          if (rerunOk) return;
          const current = await agent.getSession(session.id).catch(() => undefined);
          if (current) {
            current.messages = originalMessages;
            current.updatedAt = nowIso();
            await store.put("sessions", current).catch(() => undefined);
          }
        };
        session.messages = session.messages.slice(0, truncateAt);
        session.updatedAt = nowIso();
        await store.put("sessions", session);
        const row = await sessionMeta(session.id);
        const wantsStream = (req.headers.accept ?? "").includes("text/event-stream");
        const emitExtra = wantsStream
          ? (type: string, data: unknown) => sse(res, type, data)
          : undefined;
        const options = await turnOptionsFor(req, who, session, {
          signal: turn.signal,
          projectId: row?.projectId,
          attachments: attachments as ChatAttachment[] | undefined,
          emitExtra
        });
        if (wantsStream) {
          res.writeHead(200, SSE_HEADERS);
          res.write(":open\n\n");
          const startedAt = Date.now();
          const heartbeat = setInterval(() => {
            if (!res.writableEnded) res.write(":ping\n\n");
          }, 5000);
          let finalReply = false;
          try {
            await runWithQueue({
              who,
              sessionId: session.id,
              text,
              emit: (event) => {
                if (event.type === "message" && event.message.role === "assistant") rerunOk = true;
                if (isFinalReply(event)) finalReply = true;
                sse(res, event.type, event);
              },
              emitExtra,
              options
            });
            sse(res, "done", { ms: Date.now() - startedAt });
          } catch (error) {
            deps.log("rerun stream failed: " + (error instanceof Error ? error.message : String(error)));
            // Final reply already streamed: no error card on top of it.
            if (finalReply) sse(res, "done", { ms: Date.now() - startedAt });
            else sseTurnError(res, "Something went wrong while redoing that reply — try again.");
          } finally {
            clearInterval(heartbeat);
            await restoreOriginal();
            turn.release();
          }
          res.end();
          return;
        }
        try {
          const events = await runWithQueue({
            who,
            sessionId: session.id,
            text,
            emit: () => undefined,
            options
          });
          rerunOk = events.some((e) => e.type === "message" && e.message.role === "assistant") &&
            !events.some((e) => e.type === "error");
          json(res, 200, { sessionId: session.id, events });
        } finally {
          await restoreOriginal();
          turn.release();
        }
      };

      const sessionRegenMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/regenerate$/.exec(path);
      if (sessionRegenMatch && method === "POST") {
        const session = await agent.getSession(sessionRegenMatch[1] as string);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        let lastUser = -1;
        for (let i = session.messages.length - 1; i >= 0; i -= 1) {
          if (session.messages[i]?.role === "user") {
            lastUser = i;
            break;
          }
        }
        if (lastUser === -1) {
          json(res, 400, { error: "nothing to regenerate" });
          return;
        }
        await withSessionLock(session.id, () => rerunTurn(
          session,
          lastUser,
          session.messages[lastUser]?.content ?? "",
          session.messages[lastUser]?.attachments
        ));
        return;
      }

      const sessionEditMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/edit$/.exec(path);
      if (sessionEditMatch && method === "POST") {
        const session = await agent.getSession(sessionEditMatch[1] as string);
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        let body: { messageIndex?: unknown; text?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const index = body.messageIndex;
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= session.messages.length ||
          session.messages[index]?.role !== "user"
        ) {
          json(res, 400, { error: "messageIndex must point at a user message" });
          return;
        }
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          json(res, 400, { error: "text is required" });
          return;
        }
        const editText = body.text;
        await withSessionLock(session.id, () => rerunTurn(session, index, editText, session.messages[index]?.attachments));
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
        const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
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

      /* ---- uploads (files in the caller's workspace uploads/) ---- */

      const uploadView = (upload: UploadRecord) => ({
        id: upload.id,
        name: upload.name,
        mime: upload.mime,
        size: upload.size,
        kind: upload.kind,
        createdAt: upload.createdAt,
        path: upload.path,
        ...(upload.kind === "pdf" ? { extracted: upload.extracted ?? false } : {})
      });

      if (path === "/v1/uploads" && method === "POST") {
        let body: { name?: unknown; mime?: unknown; dataBase64?: unknown };
        try {
          // 10MB file ≈ 13.4MB base64 + JSON overhead.
          body = await readJson(req, 16 * 1024 * 1024) as typeof body;
        } catch (error) {
          const tooLarge = error instanceof Error && error.message === "request body too large";
          json(res, tooLarge ? 413 : 400, { error: tooLarge ? "upload too large" : "invalid JSON body" });
          return;
        }
        if (typeof body.name !== "string" || typeof body.dataBase64 !== "string") {
          json(res, 400, { error: "that upload was incomplete — try attaching the file again" });
          return;
        }
        const mime = typeof body.mime === "string" ? body.mime : "";
        const classified = classifyUpload(body.name, mime);
        if (!classified) {
          json(res, 415, {
            error: "unsupported file type — images (png/jpeg/webp/gif), pdf, and text/code files only"
          });
          return;
        }
        if (!/^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(body.dataBase64)) {
          json(res, 400, { error: "that file could not be read — try uploading it again" });
          return;
        }
        // Reject on encoded length BEFORE decoding: a 4 MB cap means
        // ~5.6M base64 chars; decoding first would allocate the full
        // oversized buffer just to throw it away. Slack covers
        // whitespace/newlines in the encoding.
        if (body.dataBase64.length > Math.ceil(classified.limit / 3) * 4 + 4096) {
          json(res, 413, {
            error:
              classified.kind + " uploads are limited to " +
              Math.round(classified.limit / (1024 * 1024)) + "MB"
          });
          return;
        }
        const bytes = Buffer.from(body.dataBase64, "base64");
        // Release the ~5.6 MB base64 string before write/extract so
        // it does not sit alongside the decoded bytes.
        body.dataBase64 = "";
        if (bytes.length === 0) {
          json(res, 400, { error: "file is empty" });
          return;
        }
        if (bytes.length > classified.limit) {
          json(res, 413, {
            error:
              classified.kind + " uploads are limited to " +
              Math.round(classified.limit / (1024 * 1024)) + "MB"
          });
          return;
        }
        if (!verifyUploadBytes(classified.kind, classified.mime, bytes)) {
          json(res, 415, { error: "file contents do not match its type" });
          return;
        }
        const existing = await scopedList<UploadRecord>(who, UPLOADS_TABLE);
        const totalBytes = existing.reduce((sum, row) => sum + row.size, 0);
        if (existing.length >= UPLOAD_LIMITS.maxFiles || totalBytes + bytes.length > UPLOAD_LIMITS.maxTotalBytes) {
          json(res, 413, { error: "upload storage limit reached — delete some uploads first" });
          return;
        }
        // Uploads land in the workspace, so the workspace disk quota
        // applies on top of the upload-specific caps.
        const quotaProblem = await workspaceQuotaProblem(
          config.env,
          agent.workspaceDirFor(scopeOf(who)),
          bytes.length,
          { excludeAccountsDir: who.kind !== "account" }
        );
        if (quotaProblem) {
          json(res, 413, { error: quotaProblem });
          return;
        }
        const id = newId("up");
        const name = sanitizeUploadName(body.name, extname(body.name).toLocaleLowerCase() || ".bin");
        const storedName = id + "-" + name;
        const workspace = agent.workspaceDirFor(scopeOf(who));
        await mkdir(workspace, { recursive: true });
        // Refuse a symlinked uploads/ dir: writeFile would follow it
        // outside the tenant workspace.
        const uploadsDir = await resolveWithinReal(workspace, "uploads").catch(() => null);
        if (!uploadsDir) {
          json(res, 400, { error: "uploads aren't available right now — try again later" });
          return;
        }
        await mkdir(uploadsDir, { recursive: true });
        const rechecked = await resolveWithinReal(workspace, "uploads/" + storedName).catch(() => null);
        if (!rechecked) {
          json(res, 400, { error: "uploads aren't available right now — try again later" });
          return;
        }
        await writeFile(rechecked, bytes);
        const record: UploadRecord = {
          id,
          ...ownerField(who),
          name,
          mime: classified.mime,
          size: bytes.length,
          kind: classified.kind,
          path: "uploads/" + storedName,
          createdAt: nowIso()
        };
        if (classified.kind === "text") {
          record.text = bytes.toString("utf8").slice(0, EXTRACTED_TEXT_CAP);
        } else if (classified.kind === "pdf") {
          const extracted = extractPdfText(bytes);
          record.extracted = extracted.length >= 20;
          if (record.extracted) record.text = extracted;
        }
        await store.put(UPLOADS_TABLE, record);
        json(res, 201, { upload: uploadView(record) });
        return;
      }

      if (path === "/v1/uploads" && method === "GET") {
        const uploads = (await scopedList<UploadRecord>(who, UPLOADS_TABLE))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map(uploadView);
        json(res, 200, { uploads });
        return;
      }

      const uploadMatch = /^\/v1\/uploads\/([A-Za-z0-9_-]+)$/.exec(path);
      if (uploadMatch && method === "DELETE") {
        const upload = await scopedGet<UploadRecord>(who, UPLOADS_TABLE, uploadMatch[1] as string);
        if (!upload) {
          json(res, 404, { error: "unknown upload" });
          return;
        }
        await resolveWithinReal(agent.workspaceDirFor(scopeOf(who)), upload.path)
          .then((target) => rm(target, { force: true }))
          .catch(() => undefined);
        await store.remove(UPLOADS_TABLE, upload.id);
        json(res, 200, { removed: true, id: upload.id });
        return;
      }

      /* ---- projects ---- */

      const projectView = (project: ProjectRecord) => ({
        id: project.id,
        name: project.name,
        instructions: project.instructions,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      });
      const projectInput = (
        body: { name?: unknown; instructions?: unknown },
        partial: boolean
      ): { name?: string; instructions?: string } | string => {
        const out: { name?: string; instructions?: string } = {};
        if (body.name !== undefined || !partial) {
          if (typeof body.name !== "string" || body.name.trim().length === 0) {
            return "name is required";
          }
          out.name = body.name.trim().slice(0, 120);
        }
        if (body.instructions !== undefined) {
          if (typeof body.instructions !== "string") return "instructions must be a string";
          out.instructions = body.instructions.slice(0, 8000);
        } else if (!partial) out.instructions = "";
        return out;
      };

      if (path === "/v1/projects" && method === "GET") {
        const projects = (await scopedList<ProjectRecord>(who, PROJECTS_TABLE))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          .map(projectView);
        json(res, 200, { projects });
        return;
      }

      if (path === "/v1/projects" && method === "POST") {
        let body: { name?: unknown; instructions?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const input = projectInput(body, false);
        if (typeof input === "string") {
          json(res, 400, { error: input });
          return;
        }
        if ((await scopedList<ProjectRecord>(who, PROJECTS_TABLE)).length >= 100) {
          json(res, 413, { error: "project limit reached — delete some first" });
          return;
        }
        const project: ProjectRecord = {
          id: newId("proj"),
          ...ownerField(who),
          name: input.name as string,
          instructions: input.instructions ?? "",
          createdAt: nowIso(),
          updatedAt: nowIso()
        };
        await store.put(PROJECTS_TABLE, project);
        json(res, 201, { project: projectView(project) });
        return;
      }

      const projectMatch = /^\/v1\/projects\/([A-Za-z0-9_-]+)$/.exec(path);
      if (projectMatch && method === "GET") {
        const project = await scopedGet<ProjectRecord>(who, PROJECTS_TABLE, projectMatch[1] as string);
        if (!project) {
          json(res, 404, { error: "unknown project" });
          return;
        }
        json(res, 200, { project: projectView(project) });
        return;
      }
      if (projectMatch && method === "PATCH") {
        const project = await scopedGet<ProjectRecord>(who, PROJECTS_TABLE, projectMatch[1] as string);
        if (!project) {
          json(res, 404, { error: "unknown project" });
          return;
        }
        let body: { name?: unknown; instructions?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const input = projectInput(body, true);
        if (typeof input === "string") {
          json(res, 400, { error: input });
          return;
        }
        if (input.name !== undefined) project.name = input.name;
        if (input.instructions !== undefined) project.instructions = input.instructions;
        project.updatedAt = nowIso();
        await store.put(PROJECTS_TABLE, project);
        json(res, 200, { project: projectView(project) });
        return;
      }
      if (projectMatch && method === "DELETE") {
        const project = await scopedGet<ProjectRecord>(who, PROJECTS_TABLE, projectMatch[1] as string);
        if (!project) {
          json(res, 404, { error: "unknown project" });
          return;
        }
        await store.remove(PROJECTS_TABLE, project.id);
        // Unassign its sessions (the chats themselves survive).
        let unassigned = 0;
        for (const row of await scopedList<SessionMetaRecord>(who, SESSION_META_TABLE)) {
          if (row.projectId === project.id) {
            delete row.projectId;
            row.updatedAt = nowIso();
            await store.put(SESSION_META_TABLE, row);
            unassigned += 1;
          }
        }
        json(res, 200, { removed: true, id: project.id, unassigned });
        return;
      }

      /* ---- account settings (custom instructions / persona / tools) ---- */

      if (path === "/v1/account/settings" && method === "GET") {
        json(res, 200, { settings: settingsView(await settingsFor(who)) });
        return;
      }
      if (path === "/v1/account/settings" && method === "PUT") {
        let body: {
          customInstructions?: unknown;
          persona?: unknown;
          showTools?: unknown;
          assistantName?: unknown;
          mascotVariant?: unknown;
          proactivity?: unknown;
          caution?: unknown;
          morningBriefing?: unknown;
        };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const settings = await settingsFor(who);
        if (body.customInstructions !== undefined) {
          if (typeof body.customInstructions !== "string") {
            json(res, 400, { error: "customInstructions must be a string" });
            return;
          }
          settings.customInstructions = body.customInstructions.slice(0, 8000);
        }
        if (body.persona !== undefined) {
          if (body.persona !== null && typeof body.persona !== "string") {
            json(res, 400, { error: "persona must be a string or null" });
            return;
          }
          const persona = typeof body.persona === "string" ? body.persona.trim().slice(0, 2000) : "";
          if (persona) settings.persona = persona;
          else delete settings.persona;
        }
        if (body.showTools !== undefined) {
          if (typeof body.showTools !== "boolean") {
            json(res, 400, { error: "showTools must be a boolean" });
            return;
          }
          settings.showTools = body.showTools;
        }
        if (body.assistantName !== undefined) {
          if (body.assistantName !== null && typeof body.assistantName !== "string") {
            json(res, 400, { error: "assistantName must be a string or null" });
            return;
          }
          const name = typeof body.assistantName === "string" ? body.assistantName.trim() : "";
          if (name.length > 40) {
            json(res, 400, { error: "assistantName must be 40 characters or fewer" });
            return;
          }
          if (name) settings.assistantName = name;
          else delete settings.assistantName;
        }
        if (body.mascotVariant !== undefined) {
          if (typeof body.mascotVariant !== "string" || body.mascotVariant.trim().length === 0) {
            json(res, 400, { error: "mascotVariant must be a non-empty string" });
            return;
          }
          if (body.mascotVariant.trim().length > 40) {
            json(res, 400, { error: "mascotVariant must be 40 characters or fewer" });
            return;
          }
          settings.mascotVariant = body.mascotVariant.trim();
        }
        if (body.proactivity !== undefined) {
          if (body.proactivity !== "off" && body.proactivity !== "quiet" && body.proactivity !== "proactive") {
            json(res, 400, { error: "proactivity must be off, quiet or proactive" });
            return;
          }
          settings.proactivity = body.proactivity;
        }
        if (body.caution !== undefined) {
          if (body.caution !== "cautious" && body.caution !== "balanced" && body.caution !== "autonomous") {
            json(res, 400, { error: "caution must be cautious, balanced or autonomous" });
            return;
          }
          settings.caution = body.caution;
        }
        if (body.morningBriefing !== undefined) {
          if (typeof body.morningBriefing !== "boolean") {
            json(res, 400, { error: "morningBriefing must be a boolean" });
            return;
          }
          settings.morningBriefing = body.morningBriefing;
        }
        settings.updatedAt = nowIso();
        await store.put(SETTINGS_TABLE, settings);
        json(res, 200, { settings: settingsView(settings) });
        return;
      }

      /* ---- memory + personal panels (core tool collections) ---- */

      interface MemoryRow {
        id: string;
        accountId?: string;
        text: string;
        tags?: string[];
        source?: string;
        createdAt: string;
        updatedAt?: string;
      }
      const memoryView = (row: MemoryRow) => ({
        id: row.id,
        text: row.text,
        tags: row.tags ?? [],
        source: row.source ?? "",
        createdAt: row.createdAt,
        ...(row.updatedAt ? { updatedAt: row.updatedAt } : {})
      });

      if (path === "/v1/memory" && method === "GET") {
        const memories = (await scopedList<MemoryRow>(who, "memories"))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 500)
          .map(memoryView);
        json(res, 200, { memories });
        return;
      }

      if (path === "/v1/memory" && method === "POST") {
        let body: { text?: unknown; tags?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          json(res, 400, { error: "text is required" });
          return;
        }
        if (
          body.tags !== undefined &&
          (!Array.isArray(body.tags) ||
            body.tags.length > 20 ||
            body.tags.some((tag) => typeof tag !== "string" || tag.length > 100))
        ) {
          json(res, 400, { error: "tags must be an array of at most 20 strings of 100 characters or fewer" });
          return;
        }
        const row: MemoryRow & { sessionId: string } = {
          id: newId("mem"),
          ...ownerField(who),
          text: body.text.trim().slice(0, 4000),
          tags: [...new Set(((body.tags ?? []) as string[]).map((tag) => tag.trim()).filter(Boolean))],
          source: "manual",
          sessionId: "",
          createdAt: nowIso()
        };
        await store.put("memories", row);
        json(res, 201, { memory: memoryView(row) });
        return;
      }
      if (path === "/v1/memory/export" && method === "GET") {
        const memories = (await scopedList<MemoryRow>(who, "memories"))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map(memoryView);
        const people = (await scopedList<Record<string, unknown> & { id: string; accountId?: string }>(who, "people"))
          .map(({ accountId: _accountId, ...rest }) => rest);
        const projects = (await scopedList<ProjectRecord>(who, PROJECTS_TABLE)).map(projectView);
        json(
          res,
          200,
          { memories, people, projects },
          { "content-disposition": 'attachment; filename="blud-memory.json"' }
        );
        return;
      }

      const memoryMatch = /^\/v1\/memory\/([A-Za-z0-9_-]+)$/.exec(path);
      if (memoryMatch && method === "PUT") {
        const row = await scopedGet<MemoryRow>(who, "memories", memoryMatch[1] as string);
        if (!row) {
          json(res, 404, { error: "unknown memory" });
          return;
        }
        let body: { text?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          json(res, 400, { error: "text is required" });
          return;
        }
        row.text = body.text.trim().slice(0, 4000);
        row.updatedAt = nowIso();
        await store.put("memories", row);
        json(res, 200, { memory: memoryView(row) });
        return;
      }
      if (memoryMatch && method === "DELETE") {
        const row = await scopedGet<MemoryRow>(who, "memories", memoryMatch[1] as string);
        if (!row) {
          json(res, 404, { error: "unknown memory" });
          return;
        }
        await store.remove("memories", row.id);
        json(res, 200, { removed: true, id: row.id });
        return;
      }

      const personalMatch = /^\/v1\/personal\/(todos|goals|people)$/.exec(path);
      if (personalMatch && method === "GET") {
        const table = personalMatch[1] as string;
        const rows = (await scopedList<Record<string, unknown> & { id: string; accountId?: string }>(
          who,
          table
        )).map(({ accountId: _accountId, ...rest }) => rest);
        if (table === "todos") {
          rows.sort((a, b) => {
            const open = Number(a.status !== "open") - Number(b.status !== "open");
            if (open !== 0) return open;
            return String(a.due ?? "9999").localeCompare(String(b.due ?? "9999"));
          });
        } else if (table === "people") {
          rows.sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
        } else {
          rows.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
        }
        json(res, 200, { [table]: rows.slice(0, 500) });
        return;
      }


      /* ---- goals + people CRUD (same tables the agent tools use) ---- */

      interface GoalRow {
        id: string;
        accountId?: string;
        title: string;
        why?: string;
        status: string;
        targetDate?: string;
        progress: { note: string; at: string }[];
        createdAt: string;
        updatedAt: string;
      }
      interface PersonRow {
        id: string;
        accountId?: string;
        name: string;
        relationship?: string;
        notes?: string;
        aliases: string[];
        createdAt: string;
        updatedAt: string;
      }
      const goalView = (row: GoalRow) => {
        const { accountId: _accountId, ...rest } = row;
        return { ...rest, progress: Array.isArray(row.progress) ? row.progress : [] };
      };
      const personView = (row: PersonRow) => {
        const { accountId: _accountId, ...rest } = row;
        return { ...rest, aliases: Array.isArray(row.aliases) ? row.aliases : [] };
      };
      const dateProblem = (value: unknown): boolean =>
        value !== undefined &&
        value !== null &&
        (typeof value !== "string" ||
          !/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(value) ||
          !Number.isFinite(Date.parse(value)));

      if (path === "/v1/personal/goals" && method === "POST") {
        let body: { title?: unknown; why?: unknown; targetDate?: unknown; status?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.length > 500) {
          json(res, 400, { error: "title is required (500 characters or fewer)" });
          return;
        }
        if (body.why !== undefined && body.why !== null && (typeof body.why !== "string" || body.why.length > 4000)) {
          json(res, 400, { error: "why must be a string of 4000 characters or fewer" });
          return;
        }
        if (dateProblem(body.targetDate)) {
          json(res, 400, { error: "targetDate must be an ISO date or datetime" });
          return;
        }
        if (body.status !== undefined && body.status !== "active" && body.status !== "done" && body.status !== "paused") {
          json(res, 400, { error: "status must be active, done or paused" });
          return;
        }
        const now = nowIso();
        const row: GoalRow = {
          id: newId("goal"),
          ...ownerField(who),
          title: body.title.trim(),
          ...(typeof body.why === "string" && body.why.trim() ? { why: body.why.trim() } : {}),
          status: typeof body.status === "string" ? body.status : "active",
          ...(typeof body.targetDate === "string" ? { targetDate: body.targetDate } : {}),
          progress: [],
          createdAt: now,
          updatedAt: now
        };
        await store.put("goals", row);
        await activityFor(who, "goal_created", "Goal created: " + row.title);
        json(res, 201, { goal: goalView(row) });
        return;
      }
      const goalMatch = /^\/v1\/personal\/goals\/([A-Za-z0-9_-]+)$/.exec(path);
      if (goalMatch && (method === "PATCH" || method === "DELETE")) {
        const row = await scopedGet<GoalRow>(who, "goals", goalMatch[1] as string);
        if (!row) {
          json(res, 404, { error: "unknown goal" });
          return;
        }
        if (method === "DELETE") {
          await store.remove("goals", row.id);
          json(res, 200, { removed: true, id: row.id });
          return;
        }
        let body: {
          title?: unknown; why?: unknown; status?: unknown;
          targetDate?: unknown; progressNote?: unknown;
        };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (body.title !== undefined && (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.length > 500)) {
          json(res, 400, { error: "title must be a non-empty string of 500 characters or fewer" });
          return;
        }
        if (body.why !== undefined && body.why !== null && (typeof body.why !== "string" || body.why.length > 4000)) {
          json(res, 400, { error: "why must be a string of 4000 characters or fewer" });
          return;
        }
        if (body.status !== undefined && body.status !== "active" && body.status !== "done" && body.status !== "paused") {
          json(res, 400, { error: "status must be active, done or paused" });
          return;
        }
        if (dateProblem(body.targetDate)) {
          json(res, 400, { error: "targetDate must be an ISO date or datetime" });
          return;
        }
        if (body.progressNote !== undefined && (typeof body.progressNote !== "string" || body.progressNote.trim().length === 0 || body.progressNote.length > 2000)) {
          json(res, 400, { error: "progressNote must be a non-empty string of 2000 characters or fewer" });
          return;
        }
        if (typeof body.title === "string") row.title = body.title.trim();
        if (body.why !== undefined) {
          if (typeof body.why === "string" && body.why.trim()) row.why = body.why.trim();
          else delete row.why;
        }
        if (typeof body.status === "string") row.status = body.status;
        if (body.targetDate !== undefined) {
          if (typeof body.targetDate === "string") row.targetDate = body.targetDate;
          else delete row.targetDate;
        }
        if (typeof body.progressNote === "string") {
          row.progress = [
            ...(Array.isArray(row.progress) ? row.progress : []).slice(-199),
            { note: body.progressNote.trim(), at: nowIso() }
          ];
          await activityFor(who, "goal_progress", "Goal progress on " + row.title + ": " + body.progressNote.trim().slice(0, 120));
        }
        row.updatedAt = nowIso();
        await store.put("goals", row);
        json(res, 200, { goal: goalView(row) });
        return;
      }

      if (path === "/v1/personal/people" && method === "POST") {
        let body: { name?: unknown; notes?: unknown; relationship?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body.name !== "string" || body.name.trim().length === 0 || body.name.length > 200) {
          json(res, 400, { error: "name is required (200 characters or fewer)" });
          return;
        }
        if (body.notes !== undefined && body.notes !== null && (typeof body.notes !== "string" || body.notes.length > 4000)) {
          json(res, 400, { error: "notes must be a string of 4000 characters or fewer" });
          return;
        }
        if (body.relationship !== undefined && body.relationship !== null && (typeof body.relationship !== "string" || body.relationship.length > 200)) {
          json(res, 400, { error: "relationship must be a string of 200 characters or fewer" });
          return;
        }
        const now = nowIso();
        const row: PersonRow = {
          id: newId("person"),
          ...ownerField(who),
          name: body.name.trim(),
          ...(typeof body.relationship === "string" && body.relationship.trim()
            ? { relationship: body.relationship.trim() }
            : {}),
          ...(typeof body.notes === "string" && body.notes.trim() ? { notes: body.notes.trim() } : {}),
          aliases: [],
          createdAt: now,
          updatedAt: now
        };
        await store.put("people", row);
        json(res, 201, { person: personView(row) });
        return;
      }
      const personMatch = /^\/v1\/personal\/people\/([A-Za-z0-9_-]+)$/.exec(path);
      if (personMatch && (method === "PATCH" || method === "DELETE")) {
        const row = await scopedGet<PersonRow>(who, "people", personMatch[1] as string);
        if (!row) {
          json(res, 404, { error: "unknown person" });
          return;
        }
        if (method === "DELETE") {
          await store.remove("people", row.id);
          json(res, 200, { removed: true, id: row.id });
          return;
        }
        let body: { name?: unknown; notes?: unknown; relationship?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (body.name !== undefined && (typeof body.name !== "string" || body.name.trim().length === 0 || body.name.length > 200)) {
          json(res, 400, { error: "name must be a non-empty string of 200 characters or fewer" });
          return;
        }
        if (body.notes !== undefined && body.notes !== null && (typeof body.notes !== "string" || body.notes.length > 4000)) {
          json(res, 400, { error: "notes must be a string of 4000 characters or fewer" });
          return;
        }
        if (body.relationship !== undefined && body.relationship !== null && (typeof body.relationship !== "string" || body.relationship.length > 200)) {
          json(res, 400, { error: "relationship must be a string of 200 characters or fewer" });
          return;
        }
        if (typeof body.name === "string") row.name = body.name.trim();
        if (body.notes !== undefined) {
          if (typeof body.notes === "string" && body.notes.trim()) row.notes = body.notes.trim();
          else delete row.notes;
        }
        if (body.relationship !== undefined) {
          if (typeof body.relationship === "string" && body.relationship.trim()) {
            row.relationship = body.relationship.trim();
          } else delete row.relationship;
        }
        row.updatedAt = nowIso();
        await store.put("people", row);
        json(res, 200, { person: personView(row) });
        return;
      }

      /* ---- artifacts (workspace documents/apps/charts) ---- */

      if (path === "/v1/artifacts" && method === "GET") {
        // sessionId is accepted and validated, but artifacts have no
        // per-session index (the media/app tools write plain files),
        // so the list is the caller's whole workspace either way.
        const sessionId = url.searchParams.get("sessionId");
        if (sessionId) {
          const session = await agent.getSession(sessionId);
          if (!session || !sessionVisible(who, session)) {
            json(res, 404, { error: "unknown session" });
            return;
          }
        }
        const artifacts = await scanArtifacts(agent.workspaceDirFor(scopeOf(who)));
        json(res, 200, { artifacts });
        return;
      }

      if (path === "/v1/artifacts/content" && method === "GET") {
        const requested = url.searchParams.get("path") ?? "";
        if (!/^(documents|apps|charts)\//.test(requested)) {
          json(res, 404, { error: "unknown artifact" });
          return;
        }
        const root = agent.workspaceDirFor(scopeOf(who));
        let target: string;
        try {
          target = await resolveWithinReal(root, requested);
        } catch (error) {
          if (error instanceof PathGuardError) {
            json(res, 404, { error: "unknown artifact" });
            return;
          }
          throw error;
        }
        if (who.kind === "operator") {
          const [realRoot, realTarget] = await Promise.all([
            realpath(root).catch(() => resolve(root)),
            realpath(target).catch(() => target)
          ]);
          const rel = relative(realRoot, realTarget);
          if (rel === "accounts" || rel.startsWith("accounts" + sep)) {
            json(res, 404, { error: "unknown artifact" });
            return;
          }
        }
        const info = await stat(target).catch(() => undefined);
        if (!info?.isFile()) {
          json(res, 404, { error: "unknown artifact" });
          return;
        }
        const TEXT_ARTIFACT_EXT = new Set([
          ".md", ".txt", ".html", ".htm", ".css", ".js", ".mjs", ".json",
          ".csv", ".svg", ".xml", ".ts", ".py"
        ]);
        if (!TEXT_ARTIFACT_EXT.has(extname(target).toLocaleLowerCase())) {
          json(res, 415, { error: "artifact is not previewable text — use the download route" });
          return;
        }
        const CONTENT_CAP = 2 * 1024 * 1024;
        // Read only the cap: artifacts can be arbitrarily large
        // files, and readFile-then-slice buffered all of one.
        const handle = await open(target, "r");
        let content: string;
        try {
          const buffer = Buffer.alloc(Math.min(info.size, CONTENT_CAP));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          content = buffer.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close();
        }
        json(res, 200, {
          path: requested,
          content,
          truncated: info.size > CONTENT_CAP
        });
        return;
      }


      if (path === "/v1/artifacts/content" && method === "PUT") {
        let body: { path?: unknown; content?: unknown };
        try {
          // 2MB content cap plus JSON overhead.
          body = await readJson(req, 3 * 1024 * 1024) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body.path !== "string" || !/^(documents|apps|charts)\//.test(body.path)) {
          json(res, 404, { error: "unknown artifact" });
          return;
        }
        if (typeof body.content !== "string") {
          json(res, 400, { error: "content must be a string" });
          return;
        }
        if (Buffer.byteLength(body.content, "utf8") > 2 * 1024 * 1024) {
          json(res, 413, { error: "artifact content is too large (max 2MB)" });
          return;
        }
        const TEXT_ARTIFACT_EXT = new Set([
          ".md", ".txt", ".html", ".htm", ".css", ".js", ".mjs", ".json",
          ".csv", ".svg", ".xml", ".ts", ".py"
        ]);
        if (!TEXT_ARTIFACT_EXT.has(extname(body.path).toLocaleLowerCase())) {
          json(res, 415, { error: "artifact is not editable text" });
          return;
        }
        const root = agent.workspaceDirFor(scopeOf(who));
        let target: string;
        try {
          target = await resolveWithinReal(root, body.path, {
            maskAccounts: who.kind === "operator"
          });
        } catch (error) {
          if (error instanceof PathGuardError) {
            json(res, 404, { error: "unknown artifact" });
            return;
          }
          throw error;
        }
        const existing = await stat(target).catch(() => undefined);
        if (existing && !existing.isFile()) {
          json(res, 404, { error: "unknown artifact" });
          return;
        }
        // Workspace disk quota, like uploads/tools: only the growth
        // over the file being replaced counts as additional bytes.
        const quotaProblem = await workspaceQuotaProblem(
          config.env,
          root,
          Math.max(0, Buffer.byteLength(body.content, "utf8") - (existing?.size ?? 0)),
          { excludeAccountsDir: who.kind !== "account" }
        );
        if (quotaProblem) {
          json(res, 413, { error: quotaProblem });
          return;
        }
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, body.content, "utf8");
        const info = await stat(target);
        json(res, 200, {
          path: body.path,
          size: info.size,
          updatedAt: info.mtime.toISOString()
        });
        return;
      }

      /* ---- activity, approvals, ideas ---- */

      if (path === "/v1/activity" && method === "GET") {
        const limit = Math.min(
          200,
          Math.max(1, Math.trunc(Number(url.searchParams.get("limit"))) || 100)
        );
        const activity = (await scopedList<ActivityRecord>(who, ACTIVITY_TABLE))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
          .slice(0, limit)
          .map((row) => ({
            id: row.id,
            kind: row.kind,
            summary: row.summary,
            ...(row.sessionId ? { sessionId: row.sessionId } : {}),
            createdAt: row.createdAt
          }));
        json(res, 200, { activity });
        return;
      }

      if (path === "/v1/approvals" && method === "GET") {
        const [list, settings] = await Promise.all([
          approvals.list(scopeOf(who)),
          settingsFor(who)
        ]);
        json(res, 200, {
          approvals: list.map(({ accountId: _accountId, ...rest }) => rest),
          caution: settings.caution ?? "balanced"
        });
        return;
      }
      const approvalMatch = /^\/v1\/approvals\/([A-Za-z0-9_-]+)$/.exec(path);
      if (approvalMatch && method === "POST") {
        let body: { decision?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (body.decision !== "approve" && body.decision !== "reject") {
          json(res, 400, { error: "decision must be approve or reject" });
          return;
        }
        const approval = await approvals.decide(
          scopeOf(who),
          approvalMatch[1] as string,
          body.decision
        );
        if (!approval) {
          json(res, 404, { error: "unknown approval" });
          return;
        }
        const { accountId: _accountId, ...view } = approval;
        json(res, 200, { approval: view });
        return;
      }

      if (path === "/v1/ideas" && method === "GET") {
        const [goals, todos, tracking, memories, artifacts, dismissals] = await Promise.all([
          scopedList<GoalRow>(who, "goals"),
          scopedList<{ id: string; accountId?: string; title: string; status: string; due?: string }>(who, "todos"),
          scopedList<{ id: string; accountId?: string; kind: string; title: string; status: string; when?: string }>(who, "tracking"),
          scopedList<MemoryRow>(who, "memories"),
          scanArtifacts(agent.workspaceDirFor(scopeOf(who))),
          scopedList<IdeaDismissal>(who, IDEA_DISMISSALS_TABLE)
        ]);
        const dismissed = new Set(dismissals.map((row) => row.ideaId));
        const ideas = buildIdeas({
          goals,
          todos,
          tracking,
          memories,
          artifacts,
          now: Date.now()
        }).filter((idea) => !dismissed.has(idea.id));
        json(res, 200, { ideas });
        return;
      }
      const ideaDismissMatch = /^\/v1\/ideas\/([A-Za-z0-9_-]+)\/dismiss$/.exec(path);
      if (ideaDismissMatch && method === "POST") {
        const ideaId = ideaDismissMatch[1] as string;
        const scope = scopeOf(who);
        const id = (scope ?? "operator") + ":" + ideaId;
        await store.put(IDEA_DISMISSALS_TABLE, {
          id,
          ...ownerField(who),
          ideaId,
          createdAt: nowIso()
        } satisfies IdeaDismissal);
        json(res, 200, { dismissed: true, id: ideaId });
        return;
      }

      /* ---- usage (own counts; process model totals, no model names) ---- */

      if (path === "/v1/account/usage" && method === "GET") {
        const [sessions, uploads] = await Promise.all([
          agent.listSessions(),
          scopedList<UploadRecord>(who, UPLOADS_TABLE)
        ]);
        const own =
          who.kind === "account"
            ? sessions.filter((session) => session.accountId === who.account.id)
            : sessions.filter((session) => !session.accountId);
        // Model totals come from the health deps (process-wide meter);
        // only the numeric fields are surfaced — never model names or
        // the chain status that rides along in health().
        let modelUsage: Record<string, number> | null = null;
        try {
          const health = deps.health?.() as { modelUsage?: Record<string, unknown> } | undefined;
          const raw = health?.modelUsage;
          if (raw && typeof raw === "object") {
            modelUsage = {};
            for (const key of ["calls", "inputTokens", "outputTokens", "cachedTokens", "dollars"]) {
              if (typeof raw[key] === "number") modelUsage[key] = raw[key] as number;
            }
          }
        } catch {
          modelUsage = null;
        }
        json(res, 200, {
          sessions: own.length,
          messages: own.reduce((sum, session) => sum + session.messages.length, 0),
          uploads: uploads.length,
          uploadsBytes: uploads.reduce((sum, upload) => sum + upload.size, 0),
          modelUsage,
          modelUsageScope: modelUsage ? "process" : null,
          // Equal per-user quota slice (own account only, no model
          // names); null for operator scope or no chain configured.
          quota:
            who.kind === "account" && deps.userUsage
              ? deps.userUsage(who.account.id)
              : null
        });
        return;
      }

      /* ---- web push subscriptions ---- */

      if (path === "/v1/push/key" && method === "GET") {
        const vapid = await ensureVapidKeys(store);
        json(res, 200, { publicKey: vapid.publicKey });
        return;
      }
      if (path === "/v1/push/subscribe" && method === "POST") {
        let body: { endpoint?: unknown; keys?: unknown };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        const problem = subscriptionProblem(body.endpoint, body.keys);
        if (problem) {
          json(res, 400, { error: problem });
          return;
        }
        const endpoint = body.endpoint as string;
        const keys = body.keys as { p256dh: string; auth: string };
        const existingSubs = await scopedList<PushSubscriptionRecord>(who, PUSH_SUBSCRIPTIONS_TABLE);
        if (
          existingSubs.length >= 20 &&
          !existingSubs.some((sub) => sub.id === subscriptionId(scopeOf(who), endpoint))
        ) {
          json(res, 413, { error: "push subscription limit reached" });
          return;
        }
        const record: PushSubscriptionRecord = {
          id: subscriptionId(scopeOf(who), endpoint),
          ...ownerField(who),
          endpoint,
          keys: { p256dh: keys.p256dh, auth: keys.auth },
          createdAt: nowIso()
        };
        await store.put(PUSH_SUBSCRIPTIONS_TABLE, record);
        json(res, 201, { subscribed: true, id: record.id });
        return;
      }
      if (path === "/v1/push/subscribe" && method === "DELETE") {
        let endpoint = url.searchParams.get("endpoint") ?? "";
        if (!endpoint) {
          try {
            const body = await readJson(req) as { endpoint?: unknown };
            if (typeof body.endpoint === "string") endpoint = body.endpoint;
          } catch {
            /* no body: handled below */
          }
        }
        if (!endpoint) {
          json(res, 400, { error: "endpoint is required" });
          return;
        }
        const id = subscriptionId(scopeOf(who), endpoint);
        const existing = await scopedGet<PushSubscriptionRecord>(who, PUSH_SUBSCRIPTIONS_TABLE, id);
        if (!existing) {
          json(res, 404, { error: "unknown subscription" });
          return;
        }
        await store.remove(PUSH_SUBSCRIPTIONS_TABLE, id);
        json(res, 200, { removed: true });
        return;
      }

      /* ---- operator data export and deletion */

      if (path === "/v1/data/export" && method === "GET") {
        // Streamed table-by-table, row-by-row: loading every table
        // at once plus one giant JSON.stringify was the single
        // largest transient allocation in the runtime (all sessions
        // with image dataUrls included). Same wire shape as before.
        // Gzip the stream when accepted: exports are the largest
        // JSON the runtime sends and host egress is metered.
        const gzipExport = /(^|,)\s*gzip\s*(;|,|$)/.test(String(req.headers["accept-encoding"] ?? ""));
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          ...(gzipExport ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {})
        });
        const sink = gzipExport ? createGzip({ level: 6 }) : undefined;
        if (sink) sink.pipe(res);
        const writeChunk = async (chunk: string): Promise<void> => {
          if (res.writableEnded || res.destroyed) return;
          const target = sink ?? res;
          if (!target.write(chunk)) {
            await new Promise<void>((resolvePromise) => {
              const done = (): void => {
                target.off("drain", done);
                res.off("close", done);
                resolvePromise();
              };
              target.once("drain", done);
              res.once("close", done);
            });
          }
        };
        try {
          await writeChunk(
            '{"schemaVersion":1,"exportedAt":' + JSON.stringify(nowIso()) +
              ',"store":' + JSON.stringify(config.store.kind) +
              ',"workspaceExcluded":true,"tables":{'
          );
          let firstTable = true;
          for (const table of EXPORT_TABLES) {
            const rows = await store.list<Entity>(table);
            await writeChunk((firstTable ? "" : ",") + JSON.stringify(table) + ":[");
            firstTable = false;
            let firstRow = true;
            for (const row of rows) {
              await writeChunk((firstRow ? "" : ",") + JSON.stringify(row));
              firstRow = false;
            }
            await writeChunk("]");
          }
          await writeChunk("}}");
          if (sink) sink.end();
          else res.end();
        } catch (error) {
          // Headers are already sent; a truncated export must look
          // truncated, not like a successful short one.
          deps.log("data export failed mid-stream: " + String(error));
          res.destroy();
        }
        return;
      }

      if (path === "/v1/data" && method === "DELETE") {
        const body = await readJson(req) as { confirmation?: string };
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
        // Project env vars: never exported (secret values), always erased.
        await store.drop(WORKSPACE_ENV_TABLE);
        // VAPID private key: excluded from export, erased here. Existing
        // push subscriptions were dropped above and would be invalid
        // against a fresh keypair anyway.
        await store.drop("push_vapid");
        // Physically erase: checkpoint + VACUUM (SQLite) / compaction
        // (file) so deleted bytes do not linger in freelist/WAL pages.
        await store.vacuum?.().catch((error) => deps.log("vacuum after delete-all failed: " + String(error)));
        json(res, 200, { removed: true, tables: [...EXPORT_TABLES, RUNTIME_STATE_TABLE, WORKSPACE_ENV_TABLE] });
        return;
      }

      const messageMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/messages$/.exec(path);
      if (messageMatch && method === "POST") {
        const sessionId = messageMatch[1] as string;
        const body = await readJson(req) as { text?: string };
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
        const principalKey = who.kind === "account" ? who.account.id : "operator";
        const bodyHash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
        const idemStoreKey = idempotencyKey
          ? stateKeyId("idempotency", principalKey + ":" + sessionId + ":" + idempotencyKey)
          : undefined;
        if (idemStoreKey) {
          const existing = idempotencyGet(idemStoreKey);
          if (existing && existing.bodyHash && existing.bodyHash !== bodyHash) {
            json(res, 422, { error: "idempotency-key was already used with a different request body" });
            return;
          }
          if (existing?.state === "pending") {
            json(res, 409, { error: "a request with this idempotency-key is already in progress" });
            return;
          }
          if (existing?.state === "done") {
            if (wantsStream && existing.events) {
              res.writeHead(200, SSE_HEADERS);
              res.write(":open\n\n");
              for (const event of existing.events) sse(res, event.type, event);
              sse(res, "done", { ms: existing.ms ?? 0 });
              res.end();
            } else {
              json(
                res,
                existing.status ?? 200,
                existing.body ?? { events: existing.events ?? [] }
              );
            }
            return;
          }
          // Synchronous check-and-set: no await between get and set.
          idempotencySet(idemStoreKey, { state: "pending", at: Date.now(), sessionId, principalKey, bodyHash });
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
              principalKey,
              bodyHash,
              status,
              // body is { events } in both callers; storing both
              // doubled every replay record in RAM and on disk.
              // Replay reconstructs { events } when body is absent.
              ...(events ? { events } : { body: responseBody }),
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
            const row = await sessionMeta(sessionId);
            const options = await turnOptionsFor(req, who, session, {
              signal: turn.signal,
              projectId: row?.projectId
            });
            const events: AgentEvent[] = await withSessionLock(sessionId, () =>
              runWithQueue({
                who,
                sessionId,
                text: body.text as string,
                emit: () => undefined,
                options
              })
            );
            const lastReply = [...events].reverse().find(
              (event): event is Extract<AgentEvent, { type: "message" }> => event.type === "message" && event.message.role === "assistant"
            );
            shareTurn(req, body.text, lastReply ? lastReply.message.content : "");
            if (events.some((event) => event.type === "error") && !events.some((event) => event.type === "tool_call")) await idemForget(); else if (events.some((event) => event.type === "error")) await idemDone(200, { events }, events);
            else await idemDone(200, { events }, events);
            json(res, 200, { events: who.kind === "account" ? events.map(sanitizeEvent) : events });
          } catch (error) {
            await idemForget();
            throw error;
          } finally {
            turn.release();
          }
          return;
        }

        res.writeHead(200, SSE_HEADERS);
        res.write(":open\n\n");
        const startedAt = Date.now();
        let reply = "";
        let finalReply = false;
        const collected: AgentEvent[] = [];
        const send = (rawEvent: AgentEvent) => {
          const event = who.kind === "account" ? sanitizeEvent(rawEvent) : rawEvent;
          // Cumulative deltas: keep only the latest of a run (the
          // live stream below still forwards every one). This array
          // is what the idempotency record persists.
          const lastCollected = collected[collected.length - 1];
          if (event.type === "delta" && lastCollected?.type === "delta") {
            collected[collected.length - 1] = event;
          } else {
            collected.push(event);
          }
          if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
          if (isFinalReply(event)) finalReply = true;
          sse(res, event.type, event);
        };
        // A CPU generation can run past a proxy's idle limit (Cloudflare cuts at
        // 100s), so keep bytes flowing while the model thinks.
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(":ping\n\n");
        }, 5000);
        const emitExtra = (type: string, data: unknown) => sse(res, type, data);
        const row = await sessionMeta(sessionId);
        const options = await turnOptionsFor(req, who, session, {
          signal: turn.signal,
          projectId: row?.projectId,
          emitExtra
        });
        try {
          await withSessionLock(sessionId, () =>
            runWithQueue({ who, sessionId, text: body.text as string, emit: send, emitExtra, options })
          );
          shareTurn(req, body.text, reply);
          const ms = Date.now() - startedAt;
          if (collected.some((event) => event.type === "error") && !collected.some((event) => event.type === "tool_call")) await idemForget(); else if (collected.some((event) => event.type === "error")) await idemDone(200, { events: collected }, collected, ms);
          else await idemDone(200, { events: collected }, collected, ms);
          sse(res, "done", { ms });
        } catch (error) {
          await idemForget();
          deps.log("message stream failed: " + (error instanceof Error ? error.message : String(error)));
          // Final reply already streamed: no error card on top of it.
          if (finalReply) sse(res, "done", { ms: Date.now() - startedAt });
          else sseTurnError(res, "Something went wrong while sending that — try again.");
        } finally {
          clearInterval(heartbeat);
          turn.release();
        }
        res.end();
        return;
      }

      /* ---- one-shot chat over the API channel ---- */
      // Body: { text, sessionId?, skills?, attachmentIds?, mode?,
      // projectId? }. Attachments resolve in the caller's scope only
      // (unknown/other-account ids 404); custom + project instructions
      // and mode ride to the agent as extended run options.

      if (path === "/v1/chat" && method === "POST") {
        let body: {
          text?: unknown;
          sessionId?: unknown;
          skills?: unknown;
          attachmentIds?: unknown;
          mode?: unknown;
          projectId?: unknown;
        };
        try {
          body = await readJson(req) as typeof body;
        } catch {
          json(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body.text !== "string") {
          json(res, 400, { error: "text is required" });
          return;
        }
        const text = body.text;
        if (body.mode !== undefined && body.mode !== "chat" && body.mode !== "research") {
          json(res, 400, { error: "mode must be chat or research" });
          return;
        }
        const mode = body.mode as "chat" | "research" | undefined;
        if (
          body.attachmentIds !== undefined &&
          (!Array.isArray(body.attachmentIds) ||
            body.attachmentIds.length > 16 ||
            body.attachmentIds.some((id) => typeof id !== "string"))
        ) {
          json(res, 400, { error: "attachmentIds must be an array of at most 16 upload ids" });
          return;
        }
        const attachmentIds = (body.attachmentIds ?? []) as string[];
        if (body.projectId !== undefined && body.projectId !== null && typeof body.projectId !== "string") {
          json(res, 400, { error: "projectId must be a string" });
          return;
        }
        const skills = Array.isArray(body.skills)
          ? body.skills.filter((skill): skill is string => typeof skill === "string")
          : [];
        const session =
          typeof body.sessionId === "string" && body.sessionId
            ? await agent.getSession(body.sessionId)
            : await agent.createSession(
                "api",
                undefined,
                skills,
                who.kind === "account" ? who.account.id : undefined
              );
        if (!session || !sessionVisible(who, session)) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        // Project: an explicit projectId assigns the session to it;
        // otherwise the session's stored project supplies instructions.
        let projectId: string | undefined;
        if (typeof body.projectId === "string" && body.projectId) {
          const project = await scopedGet<ProjectRecord>(who, PROJECTS_TABLE, body.projectId);
          if (!project) {
            json(res, 404, { error: "unknown project" });
            return;
          }
          projectId = project.id;
          const row: SessionMetaRecord = (await sessionMeta(session.id)) ?? {
            id: session.id,
            ...ownerField(who),
            updatedAt: nowIso()
          };
          if (row.projectId !== projectId) {
            row.projectId = projectId;
            row.updatedAt = nowIso();
            await store.put(SESSION_META_TABLE, row);
          }
        } else {
          projectId = (await sessionMeta(session.id))?.projectId;
        }
        let attachments: ChatAttachment[] | null | undefined;
        try {
          attachments =
            attachmentIds.length > 0 ? await resolveAttachments(who, attachmentIds) : undefined;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/too (large|many)/.test(message)) {
            json(res, 413, { error: message });
            return;
          }
          throw error;
        }
        if (attachmentIds.length > 0 && !attachments) {
          json(res, 404, { error: "unknown attachment" });
          return;
        }
        const turn = acquireTurn(req, res, who.kind === "account" ? who.account.id : "operator");
        if (!turn) return;
        const wantsStream = (req.headers.accept ?? "").includes("text/event-stream");
        const emitExtra = wantsStream
          ? (type: string, data: unknown) => sse(res, type, data)
          : undefined;
        const options = await turnOptionsFor(req, who, session, {
          signal: turn.signal,
          projectId,
          attachments: attachments ?? undefined,
          mode,
          emitExtra
        });
        if (wantsStream) {
          res.writeHead(200, SSE_HEADERS);
          res.write(":open\n\n");
          const startedAt = Date.now();
          const heartbeat = setInterval(() => {
            if (!res.writableEnded) res.write(":ping\n\n");
          }, 5000);
          let reply = "";
          let finalReply = false;
          try {
            await withSessionLock(session.id, () =>
              runWithQueue({
                who,
                sessionId: session.id,
                text,
                emit: (event) => {
                  if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
                  if (isFinalReply(event)) finalReply = true;
                  sse(res, event.type, event);
                },
                emitExtra,
                options
              })
            );
            shareTurn(req, text, reply);
            sse(res, "done", { ms: Date.now() - startedAt });
          } catch (error) {
            deps.log("chat stream failed: " + (error instanceof Error ? error.message : String(error)));
            // Final reply already streamed: no error card on top of it.
            if (finalReply) sse(res, "done", { ms: Date.now() - startedAt });
            else sseTurnError(res, "Something went wrong while sending that — try again.");
          } finally {
            clearInterval(heartbeat);
            turn.release();
          }
          res.end();
          return;
        }

        try {
          const events: AgentEvent[] = await withSessionLock(session.id, () =>
            runWithQueue({ who, sessionId: session.id, text, emit: () => undefined, options })
          );
          const replies = events.filter((event): event is Extract<AgentEvent, { type: "message" }> => event.type === "message");
          const last = [...replies].reverse().find((event) => event.message.role === "assistant");
          shareTurn(req, text, last ? last.message.content : "");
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
        const body = await readJson(req) as { name?: string; expression?: string; prompt?: string };
        if (typeof body.expression !== "string" || typeof body.prompt !== "string") {
          json(res, 400, { error: "expression and prompt are required" });
          return;
        }
        if (body.prompt.length > 8000 || (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 200))) {
          json(res, 400, { error: "prompt is too long (max 8000 chars)" });
          return;
        }
        try {
          if (cronFiresPerDay(body.expression) > 1440) {
            json(res, 400, { error: "expression fires too often (max every minute)" });
            return;
          }
        } catch {
          json(res, 400, { error: "invalid cron expression" });
          return;
        }
        const ownJobs = (await store.list<JobRecord>(JOBS)).filter((job) => jobVisible(who, job) && (who.kind !== "operator" || !job.accountId));
        if (ownJobs.length >= 200) {
          json(res, 413, { error: "scheduled job limit reached — delete some first" });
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
          deps.log("channel " + channelId + ": verification failed: " + (error as Error).message);
          json(res, 401, { error: "webhook verification failed" });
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
        const seenInBatch = new Set<string>();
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
          if (message.dedupeId && (seenInBatch.has(message.dedupeId) || webhookDedupe.has(channelId + ":" + message.dedupeId))) {
            duplicates += 1;
            continue;
          }
          if (message.dedupeId) seenInBatch.add(message.dedupeId);
          if (candidates.length >= 50) { dropped += 1; continue; }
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
        const markedKeys: string[] = [];
        for (const candidate of candidates) {
          // Atomic check-and-mark (synchronous, no await in between):
          // a concurrent delivery of the same event loses here.
          if (candidate.message.dedupeId) {
            const key = channelId + ":" + candidate.message.dedupeId;
            if (webhookDedupe.checkAndMark(key)) { duplicates += 1; continue; }
            markedKeys.push(key);
          }
          const release = turnGate.acquire(candidate.scope);
          if (!release) {
            for (const held of queued) held.release();
            for (const key of markedKeys) webhookDedupe.delete(key);
            tooMany(res, 5000, "busy");
            return;
          }
          queued.push({ ...candidate, release });
        }
        for (const turn of queued) {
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
            let finalReply = false;
            let turnError: string | undefined;
            await withSessionLock(session.id, () => runTurn(
              session.id,
              message.text,
              (event) => {
                if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
                if (isFinalReply(event)) finalReply = true;
                // The agent reports model failures as error events, not
                // throws; either way the user gets one presentation.
                if (event.type === "error") turnError = event.message;
              },
              { excludeTools: ["schedule_create", "reminder_create", "schedule_list", "schedule_delete", "delegate", "delegate_parallel"] }
            ));
            // A delivered final reply wins over any later error;
            // without one, the agent's friendly error IS the notice
            // (not a generic line stacked on it).
            if (finalReply && reply.trim().length > 0) {
              await adapter.send(message.replyTo, reply, message.threadId);
            } else if (turnError) {
              await adapter.send(message.replyTo, turnError, message.threadId);
            } else if (reply.trim().length > 0) {
              await adapter.send(message.replyTo, reply, message.threadId);
            } else throw new Error("empty reply");
          } catch (error) {
            // Per-message isolation: one failure neither 500s the batch
            // (already acked) nor blocks the other messages. Best-effort
            // failure notice so the user is not left with silence.
            deps.log(
              "channel " + channelId + ": turn failed for " + message.externalId + ": " +
                (error instanceof Error ? error.message : String(error))
            );
            // Promise.resolve().then(...) so a synchronously-throwing
            // send() is caught exactly like a rejected one.
            await Promise.resolve()
              .then(() =>
                adapter.send(
                  message.replyTo,
                  "Sorry — something went wrong handling that message. Please try again.",
                  message.threadId
                )
              )
              .catch((noticeError: unknown) => {
                deps.log(
                  "channel " + channelId + ": failure notice failed: " +
                    (noticeError instanceof Error ? noticeError.message : String(noticeError))
                );
              });
          } finally {
            release();
          }
        };
        // Chunked processing: at most 10 turns start at once.
        trackWebhook((async () => {
          for (let i = 0; i < queued.length; i += 10) {
            await Promise.allSettled(queued.slice(i, i + 10).map((turn) => processTurn(turn)));
          }
        })());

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
      if (error instanceof SyntaxError) {
        json(res, 400, { error: "invalid JSON body" });
        return;
      }
      if (message === "request body too large") {
        json(res, 413, { error: "request body too large" });
        return;
      }
      // Detail goes to the log above, never to the caller: error
      // messages can carry filesystem paths and upstream detail.
      json(res, 500, { error: "internal error" });
    }
  });

  server.headersTimeout = 30_000;
  server.requestTimeout = 0; // streaming turns are long; headers bounded above
  server.keepAliveTimeout = 10_000;
  server.maxConnections = envLimit(config.env, "BLUD_MAX_CONNECTIONS", 256);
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
      workspaceApi.shutdown(); // workspace wiring: stop dev servers
      await Promise.allSettled([webhookDedupe.close(), limiter.close(), idempotencyWriter.flush()]);
      originalClose(callback);
    })();
    return runtimeServer;
  }) as RuntimeServer["close"];
  return runtimeServer;
}

export type { SessionRecord };
