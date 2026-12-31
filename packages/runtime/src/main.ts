import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertBootConfig, loadConfig } from "@blud/core/config.js";
import { FileStore, type Store } from "@blud/core/store.js";
import { SqliteStore } from "@blud/core/store_sqlite.js";
import { SkillRegistry } from "@blud/skills";
import { ToolError, ToolRegistry, stringArg, type ToolContext } from "@blud/core/tools.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { Agent } from "@blud/core/agent.js";
import {
  CostMeter,
  EchoModel,
  ModelChain,
  OpenAICompatibleModel,
  type ModelProvider,
  type PriceBook
} from "@blud/core/model.js";
import { newId, nowIso } from "@blud/core/ids.js";
import { ChannelRegistry } from "./channel-registry.js";
import { buildAdapters } from "@blud/transports/adapters.js";
import { SlackSocketTransport } from "@blud/transports/slack-socket.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import { registerMemoryTools } from "@blud/core/tools/memory.js";
import { registerSkillTools } from "@blud/core/tools/skills-tools.js";
import { registerGitHubTools } from "@blud/core/tools/github.js";
import { registerConnectorTools } from "@blud/core/tools/connectors.js";
import { registerWebTools } from "@blud/core/tools/web.js";
import { registerPersonalTools } from "@blud/core/tools/personal.js";
import { registerMediaTools } from "@blud/core/tools/media.js";
import { registerAppTools } from "@blud/core/tools/apps.js";
import { registerDataTools } from "@blud/core/tools/data.js";
import { registerCodeTools } from "@blud/core/tools/code.js";
import { registerBrowserTools } from "@blud/core/tools/browser.js";
import { browserStatus, closeAllBrowserSessions } from "@blud/core/browser.js";
import { jailHealth } from "@blud/computer/jail.js";
import { registerToolSearchTool } from "@blud/core/tools.js";
import { Connections, verifyGitHubToken } from "./connections.js";
import { ConnectorService } from "./connectors.js";
import { Accounts } from "./accounts.js";
import { sendMail } from "./smtp.js";
import {
  channelScopeId,
  isChannelScope,
  parseChannelAllowlist,
  senderAllowed
} from "./channel-trust.js";
import { createRuntimeServer, cronFiresPerDay, runCronJob, workspaceQuotaBytes, wrapToolsWithWorkspaceQuota, JOBS, type CronJobDeps, type JobRecord } from "./server.js";
import { notifyAccount, pushSubject } from "./push.js";
import { heartbeatMinutes, runHeartbeat } from "./heartbeat.js";
import { DedupeStore } from "./dedupe.js";
import { RateLimiter, TurnGate, envLimit } from "./rate-limit.js";
import { countedRun, createMetricsCounters } from "./metrics.js";
import { GithubBackup, parseBackupConfig } from "./backup.js";
import { registerBackgroundTaskTool } from "./background.js";
import {
  DELEGATE_PARALLEL_RESULT_CAP,
  DELEGATE_RESULT_CAP,
  MAX_DELEGATE_DEPTH,
  MAX_DELEGATE_CONTEXT_CHARS,
  MAX_DELEGATE_TASK_CHARS,
  delegateExcludedTools,
  bootReminderAction,
  capText,
  delegatePrompt,
  isOwnJob,
  isReminderJob,
  parseDelegateTasks,
  parseReminderRunAt,
  summarizeJob,
  timerChunkMs,
  type JobLike
} from "./delegate.js";

/**
 * A stored job as main.ts writes it: server.ts's JobRecord plus the
 * one-shot fields. Reminders persist in the same JOBS table with
 * expression "" and runAt set, so runCronJob (fresh owner-scoped
 * session per fire) runs them unchanged; the extra fields ride
 * through its lastRunAt re-put untouched.
 */
type StoredJob = JobRecord & Pick<JobLike, "kind" | "runAt">;

/** Minimal .env loader: KEY=value lines, # comments, optional quotes. */
async function loadEnvFile(path: string): Promise<void> {
  const text = await readFile(path, "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const trimmed = line.trim().replace(/^export\s+/, "");
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/**
 * Empty/whitespace env values count as unset, everywhere. loadConfig
 * already treats them so, but direct config.env readers do not (a
 * blank BLUD_SUPABASE_URL in a dashboard used to defeat the built-in
 * default and break Google sign-in; a blank BLUD_WORKSPACE_ENV_KEY
 * defeated its fallbacks). PaaS dashboards make blank values easy to
 * create, so normalize once at boot for our own variable families.
 */
function stripEmptyEnv(): void {
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && value.trim() === "" &&
        /^(BLUD|GITHUB|GEMINI|SLACK|SENDBLUE|BLUEBUBBLES|DISCORD|GOOGLE_CHAT|TEAMS|WHATSAPP|TWILIO|LINEAR|TELEGRAM|EXPO_PUBLIC)_/.test(key)) {
      delete process.env[key];
    }
  }
  if ((process.env.PORT ?? "x").trim() === "") delete process.env.PORT;
}

const SLACK_VARS = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_SIGNING_SECRET"] as const;

/**
 * Fail loudly and usefully when socket mode is asked for without credentials,
 * then prove the tokens actually work before the worker claims to be up.
 */
async function slackPreflight(log: (message: string) => void): Promise<void> {
  const missing = SLACK_VARS.filter((name) => (process.env[name] ?? "").trim().length === 0);
  if (missing.length > 0) {
    throw new Error("socket mode is not configured: missing " + missing.join(", ") +
      " (bot token with chat:write, app-level token with connections:write, signing secret)");
  }

  const authResponse = await fetch("https://slack.com/api/auth.test", {
    method: "POST",
    headers: { authorization: "Bearer " + process.env.SLACK_BOT_TOKEN },
    signal: AbortSignal.timeout(10_000)
  });
  const auth = (await authResponse.json()) as { ok?: boolean; error?: string; team?: string; user?: string; bot_id?: string };
  if (!auth.ok) throw new Error("SLACK_BOT_TOKEN rejected by auth.test: " + (auth.error ?? authResponse.status));
  log("slack auth ok: team=" + (auth.team ?? "?") + " user=" + (auth.user ?? "?") + " bot_id=" + (auth.bot_id ?? "?"));

  const connResponse = await fetch("https://slack.com/api/apps.connections.open", {
    method: "POST",
    headers: {
      authorization: "Bearer " + process.env.SLACK_APP_TOKEN,
      "content-type": "application/x-www-form-urlencoded"
    },
    signal: AbortSignal.timeout(10_000)
  });
  const conn = (await connResponse.json()) as { ok?: boolean; error?: string; url?: string };
  if (!conn.ok || !conn.url) throw new Error("SLACK_APP_TOKEN rejected by apps.connections.open: " + (conn.error ?? connResponse.status));
  log("slack socket url granted");
}

async function main(): Promise<void> {
  // dist/src/main.js -> the repository root, where skills/ and instructions/ live.
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  await loadEnvFile(join(root, ".env"));
  stripEmptyEnv();
  const checkOnly = process.argv.includes("--check");
  if (checkOnly) {
    // Validate the real boot config (model key/chain, enums, timezone,
    // numeric knobs) so --check catches what a deploy would crash on.
    // Slack tokens are only probed when socket mode is configured;
    // requiring them made --check useless for non-Slack deployments.
    const checked = loadConfig();
    assertBootConfig(checked);
    console.log(
      "[check] config ok: provider=" + checked.model.provider +
        " chainEntries=" + checked.model.chain.length +
        " store=" + checked.store.kind +
        " listen=" + checked.host + ":" + checked.port +
        " smtp=" + (checked.mail.host ? "set" : "off") +
        " heartbeatMinutes=" + heartbeatMinutes(process.env)
    );
    if ((process.env.SLACK_APP_TOKEN ?? "").trim().length > 0) {
      await slackPreflight((message) => console.log("[check] " + message));
    } else {
      console.log("[check] slack socket not configured, token probe skipped");
    }
    console.log("[check] ok");
    return;
  }

  const config = loadConfig();
  assertBootConfig(config);
  if (config.port < 1 || config.port > 65535) {
    throw new Error("BLUD_PORT/PORT must be between 1 and 65535, got " + config.port);
  }
  if (config.mail.port < 1 || config.mail.port > 65535) {
    throw new Error("BLUD_SMTP_PORT must be between 1 and 65535, got " + config.mail.port);
  }
  // BLUD_LOG_FORMAT=json: one JSON object per line for log pipelines.
  // Messages that are already JSON (the server's request lines) pass
  // through untouched; everything else is wrapped. Default is the
  // human-readable timestamped form.
  const jsonLogs = (process.env.BLUD_LOG_FORMAT ?? "").trim().toLowerCase() === "json";
  const log = (message: string) => {
    if (!jsonLogs) {
      console.log("[" + new Date().toISOString() + "] " + message);
    } else if (message.startsWith("{")) {
      console.log(message);
    } else {
      console.log(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: message }));
    }
  };

  // Crash discipline. An unhandled rejection is a bug in one async
  // path, not a reason to drop every live conversation: log it with
  // a running count (a climbing count in the log is the signal) and
  // keep serving. An uncaught exception leaves the process in an
  // unknown state, so it is fatal — but first take the final
  // snapshot best-effort (capped, so a wedged GitHub cannot hang
  // the exit), then exit non-zero for the host to restart us. The
  // snapshot hook is armed once backup exists; a crash before that
  // just exits.
  let crashSnapshot: (() => Promise<unknown>) | undefined;
  let unhandledRejections = 0;
  let crashExiting = false;
  process.on("unhandledRejection", (reason) => {
    unhandledRejections += 1;
    log(
      "unhandledRejection (#" + unhandledRejections + ", continuing): " +
        (reason instanceof Error ? reason.message : String(reason))
    );
    if (reason instanceof Error && reason.stack) console.error(reason.stack);
  });
  process.on("uncaughtException", (error) => {
    log("uncaughtException (fatal): " + (error instanceof Error ? error.message : String(error)));
    if (error instanceof Error && error.stack) console.error(error.stack);
    if (crashExiting) process.exit(1);
    crashExiting = true;
    void Promise.race([
      Promise.resolve().then(() => crashSnapshot?.()).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 5000))
    ]).then(() => process.exit(1));
  });

  // Partial optional-service config must be loud at boot, not a silent
  // failure at first use (sign-up codes that never arrive, a heartbeat
  // that never runs, Google sign-in that always rejects).
  {
    const mailSet = [
      config.mail.host ? "BLUD_SMTP_HOST" : "",
      config.mail.user ? "BLUD_SMTP_USER" : "",
      config.mail.pass ? "BLUD_SMTP_PASS" : "",
      config.mail.from ? "BLUD_SMTP_FROM" : ""
    ].filter(Boolean);
    if (mailSet.length > 0 && mailSet.length < 4) {
      log(
        "warning: SMTP partially configured (set: " + mailSet.join(", ") +
          "); sign-up/reset codes and scheduled-result email need host, user, pass and from " +
          "(port defaults to 587 STARTTLS; 465 = implicit TLS; AUTH LOGIN is always used)"
      );
    }
    const heartbeatRaw = (process.env.BLUD_HEARTBEAT_MINUTES ?? "").trim();
    if (heartbeatRaw && heartbeatMinutes(process.env) === 0) {
      log("warning: BLUD_HEARTBEAT_MINUTES=" + JSON.stringify(heartbeatRaw) +
        " is not a positive number; heartbeat is OFF");
    }
    const supabaseUrl = (process.env.BLUD_SUPABASE_URL ?? "").trim();
    if (supabaseUrl) {
      let supabaseOk = false;
      try {
        supabaseOk = new URL(supabaseUrl).protocol === "https:";
      } catch { supabaseOk = false; }
      if (!supabaseOk) {
        log("warning: BLUD_SUPABASE_URL is not a valid https URL; Google sign-in will fail " +
          "(unset it to use the built-in project)");
      }
    }
  }

  await mkdir(config.workspaceDir, { recursive: true });
  await mkdir(config.dataDir, { recursive: true });
  // Encrypted snapshot backup to a private GitHub repo (free
  // persistence on ephemeral-disk hosts). Restore MUST run before
  // any store opens its file: it fills missing/empty databases from
  // the last snapshot. All three runtime databases ride together —
  // restoring chats without accounts would orphan them. File-store
  // deployments have no SQLite files to snapshot, so backup is off.
  const backupConfig =
    config.store.kind === "sqlite"
      ? parseBackupConfig(process.env)
      : { ...parseBackupConfig({}), disabledReason: "BLUD_STORE=file (backup covers SQLite only)" };
  // Snapshot restore is a workspace write path too: never restore
  // more workspace bytes than the disk quota allows a workspace to
  // hold. filesMaxBytes caps total restored workspace bytes in
  // backup.ts (0 = workspace files disabled, left as-is); clamping
  // it to the quota is conservative across scopes, and the same
  // clamp bounds what future snapshots pack.
  const quotaBytes = workspaceQuotaBytes(config.env);
  if (backupConfig.filesMaxBytes > quotaBytes) {
    log(
      "backup: workspace-file cap clamped to workspace disk quota (" +
        quotaBytes + " bytes, BLUD_WORKSPACE_QUOTA_BYTES)"
    );
    backupConfig.filesMaxBytes = quotaBytes;
  }
  if (backupConfig.fileMaxBytes > quotaBytes) backupConfig.fileMaxBytes = quotaBytes;
  const backup = new GithubBackup({
    config: backupConfig,
    files: [
      { name: "blud.db", path: config.store.path },
      { name: "accounts.db", path: join(config.dataDir, "accounts.db") },
      { name: "connections.db", path: join(config.dataDir, "connections.db") }
    ],
    workspaceDir: config.workspaceDir,
    log
  });
  crashSnapshot = () => backup.snapshotNow(true);
  await backup.restoreIfEmpty();
  const store: Store =
    config.store.kind === "file"
      ? new FileStore(join(config.dataDir, "store"))
      : new SqliteStore(config.store.path, log);
  await store.init();

  const skills = await SkillRegistry.fromDirectory(join(root, "skills"), [], log);
  const tools = new ToolRegistry();
  registerComputerTools(tools);
  registerMemoryTools(tools);
  registerSkillTools(tools, skills);
  registerGitHubTools(tools);
  // Connector tools (Notion/Slack/Telegram/Discord/Spotify/Google/
  // OpenAI-compatible): registered always, offered only to accounts
  // that connected that platform (agent connection gate).
  registerConnectorTools(tools);
  // Capability-parity tool groups (lazy-loaded by keyword/tool_search so
  // schema tokens stay bounded): web/world info, personal organization
  // (todo/goals/tracking/people/notes), documents/media.
  registerWebTools(tools);
  registerPersonalTools(tools);
  registerMediaTools(tools);
  registerAppTools(tools);
  registerDataTools(tools);
  registerCodeTools(tools);
  // Headless-Chromium browser tools (lazy "browser" group): remote
  // provider chain / local Chromium, sessions per account. Tools
  // answer honestly when no provider is configured.
  registerBrowserTools(tools);
  registerToolSearchTool(tools);

  const scheduler = new Scheduler({
    onError: (id, error) => log("scheduler " + id + " failed: " + String(error)),
    catchUpMs: envLimit(config.env, "BLUD_CRON_CATCHUP_MINUTES", 60) * 60_000,
    ...(config.timeZone ? { timeZone: config.timeZone } : {})
  });

  // One connections store shared with the server, so cron turns resolve
  // the job owner's GitHub token from the same place sign-in writes to.
  const connections = new Connections(join(config.dataDir, "connections.db"));
  // Token provider for cron/delegate turns: freshToken refreshes an
  // expiring OAuth grant before the tool runs (see connectors.ts).
  const connectorService = new ConnectorService({
    connections,
    env: config.env,
    verifyGitHubToken,
    log
  });

  tools.register({
    name: "schedule_create",
    group: "scheduling",
    keywords: ["schedule", "cron", "recurring", "every day", "daily", "weekly", "every morning", "automate"],
    description: "Create a recurring cron job that runs a prompt on this agent. 5-field cron expression.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        expression: { type: "string", description: "minute hour day-of-month month day-of-week" },
        prompt: { type: "string" }
      },
      required: ["expression", "prompt"]
    },
    async run(args, ctx) {
      // Defense in depth: channel turns never get this tool offered, and
      // a channel scope must not create unattended recurring turns.
      if (isChannelScope(ctx.accountId)) {
        throw new ToolError("schedule_create is not available in channel conversations");
      }
      // Unattended/delegate sessions must not create recurring work:
      // a cron prompt that schedules more cron jobs self-replicates.
      if (ctx.sessionId) {
        const parent = await store.get<{ id: string; channel?: string }>("sessions", ctx.sessionId).catch(() => undefined);
        if (parent && (parent.channel === "delegate" || parent.channel === "cron")) {
          throw new ToolError("schedule_create is not available inside a " + parent.channel + " session");
        }
      }
      const expression = stringArg(args, "expression").trim();
      const prompt = stringArg(args, "prompt");
      if (!expression || expression.length > 100) throw new ToolError("expression must be a 5-field cron expression");
      if (!prompt.trim() || prompt.length > 8000) throw new ToolError("prompt must be 1-8000 characters");
      try {
        if (cronFiresPerDay(expression) > 1440) throw new ToolError("expression fires too often (max every minute)");
      } catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError("invalid cron expression");
      }
      const ownJobs = (await store.list<StoredJob>(JOBS)).filter((job) => isOwnJob(job, ctx.accountId));
      if (ownJobs.length >= 200) throw new ToolError("scheduled job limit reached (200); delete some first");
      const job: StoredJob = {
        id: newId("job"),
        // The job belongs to whoever's turn created it; its cron runs get
        // that account's workspace, memories and GitHub token, nobody else's.
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        kind: "cron",
        name: stringArg(args, "name", "job").trim().slice(0, 100) || "job",
        expression,
        prompt,
        enabled: true,
        createdAt: nowIso()
      };
      scheduler.schedule(job.id, expression, () => runCronJob(cronDeps, job.id), {
        skipCurrentMinute: true
      });
      try {
        await store.put(JOBS, job);
      } catch (error) {
        // Never leave an armed timer for a job that was not persisted.
        scheduler.unschedule(job.id);
        throw error;
      }
      return { jobId: job.id, expression };
    }
  });

  // Failover chain when configured: entries rotate/fail over across
  // per-model free quotas instead of pacing against one ceiling.
  // retries: 0 per entry — failover replaces same-endpoint backoff.
  // Equal per-user quota ledger, restored from the durable store so
  // slices survive restarts and ride the encrypted snapshots.
  const quotaRecord = await store
    .get<{ id: string; accounts?: Record<string, { at: number; tokens: number }[]> }>(
      "user-quota",
      "ledger"
    )
    .catch(() => undefined);
  const chain =
    config.model.provider !== "echo" && config.model.chain.length > 0
      ? new ModelChain(
          config.model.chain.map((entry) => ({
            label: entry.model,
            tokensPerMinute: entry.tokensPerMinute,
            requestsPerMinute: entry.requestsPerMinute,
            requestsPerDay: entry.requestsPerDay,
            tokensPerDay: entry.tokensPerDay,
            ...(entry.vision !== undefined ? { vision: entry.vision } : {}),
            provider: new OpenAICompatibleModel({
              baseUrl: entry.baseUrl,
              apiKey: entry.apiKey,
              model: entry.model,
              maxTokens: config.model.maxTokens,
              timeoutMs: config.model.timeoutMs,
              firstByteTimeoutMs: config.model.firstByteTimeoutMs,
              retries: 0
            })
          })),
          {
            log,
            userQuota: {
              dailyRequests: config.model.userDailyRequests,
              dailyTokens: config.model.userDailyTokens,
              initialLedger: quotaRecord?.accounts ?? {},
              onLedgerChange: (accounts) => {
                void store.put("user-quota", { id: "ledger", accounts }).catch(() => undefined);
              }
            }
          }
        )
      : undefined;
  const provider: ModelProvider =
    config.model.provider === "echo"
      ? new EchoModel()
      : (chain ??
        new OpenAICompatibleModel({
          baseUrl: config.model.baseUrl,
          apiKey: config.model.apiKey,
              model: config.model.model,
          maxTokens: config.model.maxTokens,
          timeoutMs: config.model.timeoutMs,
          firstByteTimeoutMs: config.model.firstByteTimeoutMs
        }));

  // Process-wide usage/cost totals, surfaced on /healthz and at
  // shutdown. Prices are optional operator config (USD per million
  // tokens); without them the meter still counts tokens and calls.
  const price = (name: string): number | undefined => {
    const raw = (process.env[name] ?? "").trim();
    if (!raw) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(name + " must be a non-negative number");
    return value;
  };
  const inputPrice = price("BLUD_MODEL_PRICE_INPUT_PER_MILLION");
  const outputPrice = price("BLUD_MODEL_PRICE_OUTPUT_PER_MILLION");
  const cachedPrice = price("BLUD_MODEL_PRICE_CACHED_PER_MILLION");
  const prices: PriceBook | undefined =
    inputPrice !== undefined && outputPrice !== undefined
      ? {
          inputPerMillion: inputPrice,
          outputPerMillion: outputPrice,
          ...(cachedPrice !== undefined ? { cachedPerMillion: cachedPrice } : {})
        }
      : undefined;
  const meter = new CostMeter(prices);
  const agent = new Agent({ config, store, tools, provider, skills, meter, log });

  // One counters object for the whole process: HTTP/webhook turns via
  // the server, cron turns via cronDeps, Slack-socket turns via the
  // pump below — /v1/metrics reads the same totals for all of them.
  const counters = createMetricsCounters();
  const jobOwnerAccounts = new Accounts(join(config.dataDir, "accounts.db"));
  const cronDeps: CronJobDeps = {
    store,
    agent,
    log,
    counters,
    connectionTokenForAccount: (accountId) => async (provider) =>
      connectorService.freshToken(accountId, provider),
    connectedProvidersForAccount: (accountId) => connections.connectedProviderIds(accountId),
    connectionStaleForAccount: (accountId) => (provider) => {
      connections.markStale(accountId, provider);
    },
    connectionVerifiedForAccount: (accountId) => (provider) => {
      connections.clearStale(accountId, provider);
    },
    isOwnerAccount: (accountId) =>
      jobOwnerAccounts.details(accountId, config.env)?.isOwner ?? false,
    // Proactive delivery: cron/reminder results go to the job owner by
    // web push (their subscribed devices) and email via the configured
    // SMTP (Brevo free tier in production), so scheduled work reaches
    // the user instead of sitting in a transcript nobody opens. The
    // channels are independent: push works with no SMTP configured,
    // email with no push subscription. Operator jobs: no-op.
    deliverResult: async (job, resultText) => {
      if (!job.accountId) return;
      // Job names are user input and land in an email Subject header:
      // strip CR/LF so a name cannot inject extra headers.
      const safeName = job.name.replace(/[\r\n]+/g, " ").slice(0, 120);
      await notifyAccount(
        { store, subject: pushSubject(config.env, config.mail.from), log },
        job.accountId,
        { title: "blud: " + safeName, body: resultText.slice(0, 240), url: "/", tag: job.id }
      );
      if (!config.mail.host || !config.mail.from) return;
      const owner = jobOwnerAccounts.details(job.accountId);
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
          subject: "blud: " + safeName,
          text: resultText + "\n\n— scheduled task \"" + safeName + "\" run by blud."
        }
      );
    }
  };
  // Delegate + one-shot reminder + schedule management tools. These
  // need the agent/scheduler/store/connections, so they register here
  // rather than beside schedule_create (which predates the agent).
  //
  // Channel turns are refused inside every one of them, like
  // schedule_create: channel sessions are skill-scoped and run in an
  // isolated sender scope, and a delegate child (unscoped session,
  // same accountId) or an unattended reminder must not widen that.
  // The server/socket excludeTools lists name only schedule_create,
  // so this in-tool check is the binding guard for the new tools.
  const assertNotChannelScope = (tool: string, ctx: ToolContext): void => {
    if (isChannelScope(ctx.accountId)) {
      throw new ToolError(tool + " is not available in channel conversations");
    }
  };
  // Depth safety beyond excludeTools: cron sessions never delegate,
  // and a delegate at max depth cannot delegate further, even if
  // some future path offers it the tool. One cheap session lookup.
  const assertCanDelegate = async (tool: string, ctx: ToolContext): Promise<void> => {
    assertNotChannelScope(tool, ctx);
    if (ctx.sessionId) {
      const parent = await agent.getSession(ctx.sessionId).catch(() => undefined);
      if (parent?.channel === "cron") {
        throw new ToolError(tool + " is not available inside a cron session");
      }
      if (parent?.channel === "delegate" && (parent.delegateDepth ?? 1) >= MAX_DELEGATE_DEPTH) {
        throw new ToolError(tool + " is not available at delegate depth " + MAX_DELEGATE_DEPTH);
      }
    }
  };
  const assertNotDelegateSession = async (tool: string, ctx: ToolContext): Promise<void> => {
    assertNotChannelScope(tool, ctx);
    if (ctx.sessionId) {
      const parent = await agent.getSession(ctx.sessionId).catch(() => undefined);
      if (parent && parent.channel === "delegate") {
        throw new ToolError(tool + " is not available inside a delegate session");
      }
    }
  };

  let delegateGate: TurnGate | undefined;
  let delegateBudget: ((key: string) => boolean) | undefined;
  interface DelegateOutcome {
    sessionId: string;
    result?: string;
    error?: string;
  }
  interface DelegateRunOptions {
    /** Abort source; defaults to the parent turn's signal. Background
     * tasks pass their own so they outlive the starting turn. */
    signal?: AbortSignal;
    maxSteps?: number;
    turnTimeoutMs?: number;
    /** Live progress (background tasks persist + report it). */
    onEvent?: (event: { type: string; name?: string }) => void;
  }
  const runDelegate = async (
    task: string,
    context: string | undefined,
    ctx: ToolContext,
    resultCap: number,
    runOptions: DelegateRunOptions = {}
  ): Promise<DelegateOutcome> => {
    // Child session owned by the same account, so workspace, memories
    // and the connection token below are the caller's, nobody else's.
    // The child INHERITS the parent session's skills: a skill-scoped
    // parent (e.g. research-only) must not widen to the full toolset
    // by delegating. Plain-chat parents (no skills) stay unscoped.
    const parent = ctx.sessionId
      ? await agent.getSession(ctx.sessionId).catch(() => undefined)
      : undefined;
    const parentDepth =
      parent?.channel === "delegate" ? (parent.delegateDepth ?? 1) : 0;
    const childDepth = parentDepth + 1;
    if (childDepth > MAX_DELEGATE_DEPTH) {
      return { sessionId: "", error: "delegate depth limit (" + MAX_DELEGATE_DEPTH + ") reached; do this directly" };
    }
    const gateKey = ctx.accountId ?? "operator";
    if (delegateBudget && !delegateBudget(gateKey)) {
      return { sessionId: "", error: "the daily limit for delegated work is used up; do this directly instead, or tell the user it can run tomorrow" };
    }
    // Delegates have their OWN gate, separate from the chat turn
    // gate, and excess children QUEUE instead of failing: the old
    // shared per-account cap of 2 (parent + 1) meant
    // delegate_parallel's other children errored instantly.
    const signal = runOptions.signal ?? ctx.signal;
    const releaseGate = delegateGate
      ? await delegateGate.acquireAsync(gateKey, { ...(signal ? { signal } : {}) })
      : () => undefined;
    if (!releaseGate) return { sessionId: "", error: "delegated work was cancelled while queued" };
    try {
    const session = await agent.createSession(
      "delegate", undefined, parent?.skills ?? [], ctx.accountId,
      { delegateDepth: childDepth }
    );
    let result = "";
    let finalResult = false;
    let error: string | undefined;
    const connectionToken = ctx.accountId
      ? async (provider: string) => connectorService.freshToken(ctx.accountId as string, provider)
      : undefined;
    const connectionStale = ctx.accountId
      ? (provider: string) => {
          connections.markStale(ctx.accountId as string, provider);
        }
      : undefined;
    const connectionVerified = ctx.accountId
      ? (provider: string) => {
          connections.clearStale(ctx.accountId as string, provider);
        }
      : undefined;
    try {
      // countedRun is agent.run with metrics interception, as for
      // cron/socket turns. ctx.signal carries the parent turn's
      // deadline/abort into the child; the child also gets its own
      // turn timeout inside run().
      await countedRun(
        counters,
        agent,
        session.id,
        delegatePrompt(task, context),
        (event) => {
          runOptions.onEvent?.(
            event.type === "tool_call" ? { type: event.type, name: event.name } : { type: event.type }
          );
          if (event.type === "message" && event.message.role === "assistant" && event.message.content.trim()) {
            result = event.message.content;
            if (!event.message.toolCalls?.length) finalResult = true;
          }
          if (event.type === "error") error = event.message;
        },
        {
          excludeTools: delegateExcludedTools(childDepth),
          ...(signal ? { signal } : {}),
          ...(runOptions.maxSteps ? { maxSteps: runOptions.maxSteps } : {}),
          ...(runOptions.turnTimeoutMs !== undefined
            ? { turnTimeoutMs: runOptions.turnTimeoutMs }
            : {}),
          // Child session is the same account's: owner exec privilege
          // carries over, data scope unchanged.
          ...(ctx.owner && ctx.accountId ? { owner: true } : {}),
          ...(connectionToken ? { connectionToken } : {}),
          ...(ctx.accountId
            ? { connectedProviders: () => connections.connectedProviderIds(ctx.accountId as string) }
            : {}),
          ...(connectionStale ? { connectionStale } : {}),
          ...(connectionVerified ? { connectionVerified } : {})
        }
      );
    } catch (runError) {
      // agent.run reports turn failures as error events; a throw here
      // is infrastructure (store/lock). Raw detail goes to the log;
      // the model (and possibly the user) gets a plain line.
      log("delegate run failed: " + (runError instanceof Error ? runError.message : String(runError)));
      error = "the delegated task hit a problem and didn't finish; retry once or do it directly";
    }
    // A final answer already produced is the one presentation: an
    // error after it must not discard the result (or duplicate it
    // as a failure the parent then re-explains).
    if (error && !finalResult) return { sessionId: session.id, error };
    if (error) log("delegate error after final result (suppressed): " + error);
    if (!result.trim()) return { sessionId: session.id, error: "the delegated task came back empty; retry once or do it directly" };
    // Retention: newest 100 delegate sessions per account scope.
    try {
      const mine = (await store.list<{ id: string; channel: string; accountId?: string; createdAt: string }>("sessions"))
        .filter((row) => row.channel === "delegate" && (row.accountId ?? undefined) === (ctx.accountId ?? undefined))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      for (const old of mine.slice(100)) await store.remove("sessions", old.id);
    } catch { /* best-effort */ }
    return { sessionId: session.id, result: capText(result, resultCap) };
    } finally {
      releaseGate();
    }
  };

  tools.register({
    name: "delegate",
    group: "agents",
    keywords: ["subagent", "delegate", "parallel", "research in background", "background research", "child agent", "spawn an agent"],
    description:
      "Delegate a self-contained subtask to a child agent session and return its final answer. The child cannot see this conversation: put everything it needs in task/context. It may delegate once more (depth 2) but cannot schedule work. For work that should outlive this turn, use background_task instead.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "The full, self-contained subtask." },
        context: { type: "string", description: "Optional background the child needs." }
      },
      required: ["task"]
    },
    async run(args, ctx) {
      await assertCanDelegate("delegate", ctx);
      const task = stringArg(args, "task");
      if (!task.trim()) throw new ToolError("task must not be empty");
      if (task.length > MAX_DELEGATE_TASK_CHARS) throw new ToolError("task too long (max " + MAX_DELEGATE_TASK_CHARS + " chars)");
      if (args.context !== undefined && typeof args.context !== "string") {
        throw new ToolError("context must be a string");
      }
      const context = args.context as string | undefined;
      if (context && context.length > MAX_DELEGATE_CONTEXT_CHARS) throw new ToolError("context too long (max " + MAX_DELEGATE_CONTEXT_CHARS + " chars)");
      const outcome = await runDelegate(task, context, ctx, DELEGATE_RESULT_CAP);
      if (outcome.error) {
        throw new ToolError("delegate failed (session " + outcome.sessionId + "): " + outcome.error);
      }
      return { sessionId: outcome.sessionId, result: outcome.result };
    }
  });

  tools.register({
    name: "delegate_parallel",
    group: "agents",
    keywords: ["subagent", "delegate", "parallel", "in parallel", "multiple agents", "research in background"],
    description:
      "Delegate up to 8 independent subtasks to child agents running in parallel (excess queue); returns one result (or error) per task, in order. Children cannot see this conversation or schedule work.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              task: { type: "string" },
              context: { type: "string" }
            },
            required: ["task"]
          },
          description: "1-8 self-contained subtasks (plain strings also accepted)."
        }
      },
      required: ["tasks"]
    },
    async run(args, ctx) {
      await assertCanDelegate("delegate_parallel", ctx);
      let tasks: ReturnType<typeof parseDelegateTasks>;
      try {
        tasks = parseDelegateTasks(args);
      } catch (error) {
        throw new ToolError(error instanceof Error ? error.message : String(error));
      }
      // One child's failure is reported in its slot; it never sinks
      // the others (runDelegate already converts failures to outcomes).
      const outcomes = await Promise.all(
        tasks.map((entry) => runDelegate(entry.task, entry.context, ctx, DELEGATE_PARALLEL_RESULT_CAP))
      );
      return {
        results: outcomes.map((outcome) =>
          outcome.error
            ? { ok: false, sessionId: outcome.sessionId, error: outcome.error }
            : { ok: true, sessionId: outcome.sessionId, result: outcome.result }
        )
      };
    }
  });

  registerBackgroundTaskTool({
    tools,
    store,
    env: config.env,
    exec: config.exec,
    log,
    workspaceDirFor: (accountId) => agent.workspaceDirFor(accountId),
    assertCanDelegate: (ctx) => assertCanDelegate("background_task", ctx),
    runDelegate: (task, context, ctx, resultCap, options) =>
      runDelegate(task, context, ctx, resultCap, options),
    deliverResult: (job, text) =>
      cronDeps.deliverResult ? cronDeps.deliverResult(job, text) : Promise.resolve()
  });

  // One-shot reminders: same JOBS table and runCronJob fire path as
  // cron, armed with chunked setTimeout instead of the Scheduler
  // (which only speaks cron expressions). Timers are per-process;
  // the persisted runAt is what boot reload re-arms from.
  const reminderTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearReminderTimer = (id: string): void => {
    const timer = reminderTimers.get(id);
    if (timer) clearTimeout(timer);
    reminderTimers.delete(id);
  };
  const fireReminder = async (id: string): Promise<void> => {
    clearReminderTimer(id);
    const job = await store.get<StoredJob>(JOBS, id).catch(() => undefined);
    if (!job || !job.enabled || !isReminderJob(job)) return;
    log("reminder firing " + job.name + " (runAt " + (job.runAt ?? "?") + ")");
    let failed = false;
    try {
      await runCronJob(cronDeps, id);
    } catch (error) {
      failed = true;
      log("reminder " + id + " failed: " + String(error));
    }
    if (failed) {
      // Retry with backoff instead of deleting on failure (max 3).
      const current = await store.get<StoredJob>(JOBS, id).catch(() => undefined);
      const attempts = (current?.attempts ?? 0) + 1;
      if (current && attempts <= 3) {
        current.attempts = attempts;
        current.runAt = new Date(Date.now() + Math.min(60_000 * 2 ** attempts, 15 * 60_000)).toISOString();
        await store.put(JOBS, current).catch(() => undefined);
        armReminder(current);
        log("reminder " + id + " rescheduled (attempt " + attempts + ") at " + current.runAt);
        return;
      }
    }
    await store.remove(JOBS, id).catch((error: unknown) =>
      log("reminder " + id + " cleanup failed: " + String(error))
    );
  };
  const armReminder = (job: StoredJob): void => {
    clearReminderTimer(job.id);
    const runAtMs = Date.parse(job.runAt ?? "");
    if (Number.isNaN(runAtMs)) return;
    const chunk = timerChunkMs(runAtMs, Date.now());
    const timer = setTimeout(() => {
      void (async () => {
        // Re-read on wake: the job may have been deleted/disabled, or
        // this was only a chunk boundary on the way to a far date.
        const current = await store.get<StoredJob>(JOBS, job.id).catch(() => undefined);
        if (!current || !current.enabled || !isReminderJob(current)) {
          clearReminderTimer(job.id);
          return;
        }
        if (timerChunkMs(Date.parse(current.runAt ?? ""), Date.now()) > 0) {
          armReminder(current);
          return;
        }
        await fireReminder(job.id);
      })().catch((error: unknown) => log("reminder " + job.id + " timer failed: " + String(error)));
    }, chunk);
    timer.unref?.();
    reminderTimers.set(job.id, timer);
  };

  tools.register({
    name: "reminder_create",
    group: "scheduling",
    keywords: ["remind", "reminder", "set a reminder", "one-shot", "one shot"],
    description:
      "Create a one-shot reminder: at the given time a fresh session runs the prompt (it cannot see this conversation, so make it stand alone). Give exactly one of at (ISO datetime with timezone, e.g. 2026-12-18T09:00:00Z) or in_minutes. Max one year out.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to do/say when it fires. (text also accepted.)" },
        text: { type: "string" },
        name: { type: "string" },
        at: { type: "string", description: "ISO datetime with timezone offset or Z." },
        in_minutes: { type: "number", description: "Minutes from now." }
      },
      // No required list: prompt/text are aliases, validated in run().
      required: []
    },
    async run(args, ctx) {
      await assertNotDelegateSession("reminder_create", ctx);
      if (ctx.sessionId) {
        const parent = await agent.getSession(ctx.sessionId).catch(() => undefined);
        if (parent?.channel === "cron") {
          throw new ToolError("reminder_create is not available inside a cron session");
        }
      }
      const prompt =
        typeof args.prompt === "string" ? args.prompt : typeof args.text === "string" ? args.text : "";
      if (!prompt.trim() || prompt.length > 8000) {
        throw new ToolError("prompt (or text) must be 1-8000 characters");
      }
      const ownJobs = (await store.list<StoredJob>(JOBS)).filter((job) => isOwnJob(job, ctx.accountId));
      if (ownJobs.length >= 200) throw new ToolError("scheduled job limit reached (200); delete some first");
      let runAtMs: number;
      try {
        runAtMs = parseReminderRunAt(args, Date.now());
      } catch (error) {
        throw new ToolError(error instanceof Error ? error.message : String(error));
      }
      const job: StoredJob = {
        id: newId("job"),
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        kind: "reminder",
        name: stringArg(args, "name", "reminder").trim().slice(0, 100) || "reminder",
        expression: "",
        runAt: new Date(runAtMs).toISOString(),
        prompt,
        enabled: true,
        createdAt: nowIso()
      };
      // Persist before arming: a timer for an unstored job would fire
      // into runCronJob's missing-job no-op and lose the reminder.
      await store.put(JOBS, job);
      armReminder(job);
      return { jobId: job.id, runAt: job.runAt };
    }
  });

  tools.register({
    name: "schedule_list",
    group: "scheduling",
    keywords: ["list jobs", "scheduled jobs", "my reminders", "list reminders", "cron jobs", "schedules"],
    description: "List your scheduled jobs: recurring cron jobs and one-shot reminders, with ids for schedule_delete.",
    parameters: { type: "object", properties: {} },
    async run(_args, ctx) {
      await assertNotDelegateSession("schedule_list", ctx);
      const jobs = (await store.list<StoredJob>(JOBS))
        .filter((job) => isOwnJob(job, ctx.accountId))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return {
        jobs: jobs.slice(0, 200).map(summarizeJob),
        ...(jobs.length > 200 ? { truncated: true, total: jobs.length } : {})
      };
    }
  });

  tools.register({
    name: "schedule_delete",
    group: "scheduling",
    keywords: ["delete job", "cancel reminder", "remove schedule", "delete schedule", "cancel job", "unschedule"],
    description: "Delete one of your scheduled jobs (cron or reminder) by id, from schedule_list.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"]
    },
    async run(args, ctx) {
      await assertNotDelegateSession("schedule_delete", ctx);
      const id = stringArg(args, "id");
      const job = await store.get<StoredJob>(JOBS, id);
      // Same answer for missing and someone else's: existence of
      // another account's job is not the caller's to learn.
      if (!job || !isOwnJob(job, ctx.accountId)) throw new ToolError("no such job: " + id);
      scheduler.unschedule(id);
      clearReminderTimer(id);
      await store.remove(JOBS, id);
      return { deleted: summarizeJob(job) };
    }
  });

  // Skill front-matter declares the tools its instructions rely on;
  // warn at startup when a declaration names a tool that does not
  // exist. This runs after ALL registrations (delegate/reminder/
  // schedule tools register above, late) — checking earlier produced
  // false "unknown tool" warnings for exactly those.
  // Skill front-matter declares the tools its instructions rely on;
  // warn at startup when a declaration names a tool that does not exist.
  for (const declared of skills.allDeclaredTools()) {
    if (!tools.get(declared.tool)) {
      log(
        "warning: skill " + declared.skill + " declares unknown tool " + declared.tool +
          " (its instructions may not work as written)"
      );
    }
  }

  // Workspace disk quota on agent write paths (exec, fs_write, app
  // builder, artifacts/documents/media, screenshots, skill code):
  // wrap after ALL registrations so late tools are covered too.
  // HTTP write paths gate in server.ts; putFile gates in workspace.ts.
  wrapToolsWithWorkspaceQuota(tools, config.env);

  const channels = new ChannelRegistry(store);
  const adapters = buildAdapters(process.env);
  const channelAllowlist = parseChannelAllowlist(process.env);

  let bootStagger = 0;
  for (const job of await store.list<StoredJob>(JOBS)) {
    // One-shot reminders re-arm from their persisted runAt; overdue
    // ones fire once (late beats lost), unparseable ones are dropped.
    // Disabled reminders stay stored for schedule_list/delete.
    const reminderAction = bootReminderAction(job, Date.now());
    if (reminderAction !== "skip" || isReminderJob(job)) {
      if (reminderAction === "schedule") armReminder(job);
      else if (reminderAction === "fire-now") {
        log("reminder " + job.id + " overdue (runAt " + (job.runAt ?? "?") + "), firing once");
        // Stagger boot catch-up so overdue reminders don't all hit
        // the model gate in the same instant.
        bootStagger += 2000;
        armReminder({ ...job, runAt: new Date(Date.now() + bootStagger).toISOString() });
      } else if (reminderAction === "drop") {
        log("dropping reminder " + job.id + " with invalid runAt " + JSON.stringify(job.runAt));
        await store.remove(JOBS, job.id).catch(() => undefined);
      }
      continue;
    }
    if (!job.enabled) continue;
    try {
      scheduler.schedule(job.id, job.expression, () => runCronJob(cronDeps, job.id), {
        // Restart inside the firing minute must not double-fire a job
        // that already ran; missed minutes are never caught up.
        ...(job.lastRunAt ? { lastRunAt: job.lastRunAt } : {})
      });
    } catch (error) {
      log("skipping invalid cron job " + job.id + ": " + String(error));
    }
  }
  // Shared between HTTP webhooks and the socket pump: one dedupe store
  // (an event delivered both ways runs once), one rate limiter and one
  // turn gate (socket turns count against the same caps as HTTP turns).
  // The server attaches the durable store backend to dedupe/limiter,
  // so both survive a restart; the turn gate stays in-memory.
  const webhookDedupe = new DedupeStore({
    onPersistError: (error) =>
      log("dedupe state write failed: " + (error instanceof Error ? error.message : String(error)))
  });
  const rateLimiter = new RateLimiter(Date.now, (error) =>
    log("rate-limit state write failed: " + (error instanceof Error ? error.message : String(error)))
  );
  const turnGate = new TurnGate(
    envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS", 16),
    envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS_PER_ACCOUNT", 4)
  );
  const chatPerMinute = envLimit(config.env, "BLUD_RATE_CHAT_PER_MINUTE", 30);
  cronDeps.turnGate = turnGate;
  cronDeps.budget = (accountKey) =>
    rateLimiter.hit("cron-day|" + accountKey, envLimit(config.env, "BLUD_CRON_RUNS_PER_ACCOUNT_PER_DAY", 500), 24 * 60 * 60 * 1000).allowed;
  // Delegates/background tasks queue on their own gate (see
  // runDelegate): mostly network-bound model calls, so 8 concurrent
  // children fit a 512 MB host; the exec gate bounds subprocess RAM.
  delegateGate = new TurnGate(
    envLimit(config.env, "BLUD_MAX_PARALLEL_DELEGATES_GLOBAL", 8),
    envLimit(config.env, "BLUD_MAX_PARALLEL_DELEGATES_PER_ACCOUNT", 6)
  );
  delegateBudget = (accountKey) =>
    rateLimiter.hit("delegate-day|" + accountKey, envLimit(config.env, "BLUD_DELEGATE_RUNS_PER_ACCOUNT_PER_DAY", 500), 24 * 60 * 60 * 1000).allowed;

  let socketTransport: SlackSocketTransport | undefined;
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels,
    adapters,
    scheduler,
    consoleDir: join(root, "console"),
    log,
    connections,
    channelAllowlist,
    webhookDedupe,
    rateLimiter,
    turnGate,
    counters,
    ...(chain ? { userUsage: (accountId: string) => chain.userUsage(accountId) } : {}),
    health: () => ({
      ...(socketTransport ? { slackSocket: socketTransport.health() } : {}),
      modelUsage: meter.summary(),
      ...(chain ? { modelChain: chain.status() } : {}),
      browser: browserStatus(config),
      // Jail state directly in operator health (not only nested in
      // browser status): a refused/unjailed exec mode must be visible
      // without shell access. Operator-only via deps.health gating.
      jail: jailHealth(config.env),
      memory: (() => {
        const usage = process.memoryUsage();
        const mib = (bytes: number) => Math.round((bytes / 1048576) * 10) / 10;
        return {
          rssMb: mib(usage.rss),
          heapUsedMb: mib(usage.heapUsed),
          heapTotalMb: mib(usage.heapTotal),
          externalMb: mib(usage.external),
          softLimitMb: config.browser.memorySoftLimitMb
        };
      })(),
      backup: backup.status()
    }),
    backupStatus: () => {
      const status = backup.status();
      return { ok: status.ok, detail: status.detail };
    },
    // A just-issued session (any account) must reach the snapshot
    // promptly: on an ephemeral-disk host a deploy/restart restores
    // the last snapshot, and a session created after it would vanish
    // -> forced re-login on refresh. requestSnapshot debounces and
    // bypasses the min-interval throttle — the previous wiring
    // called throttled snapshotNow(), which silently dropped the
    // prompt snapshot whenever one had landed <5 min earlier.
    onSessionIssued: () => backup.requestSnapshot("session-issued"),
    // Same for every account's connector connect/disconnect/refresh/
    // revoke: connect once, never reconnect, even if the host sleeps
    // or is suspended before the next periodic snapshot.
    onCredentialChanged: (reason: string) => backup.requestSnapshot(reason)
  });

  // Any sender may talk on a channel with no allowlist (in their own
  // isolated scope). Say so loudly at startup, per enabled channel, so
  // it is a decision rather than a surprise.
  const warnUnlistedChannels = async (extra: string[] = []): Promise<void> => {
    const ids = new Set([...adapters.keys(), ...extra]);
    for (const id of ids) {
      if (channelAllowlist.has(id)) continue;
      if (!(await channels.isEnabled(id))) continue;
      log(
        "warning: channel " + id + " has no sender allowlist; any sender gets a turn " +
          "(isolated scope, no account access). Set BLUD_CHANNEL_ALLOWLIST to restrict it."
      );
    }
  };

  // Listen first: API, console and /healthz must come up even when Slack
  // is down or its tokens are wrong. A listen failure (port in use) is
  // fatal and reported as such; later server errors are logged.
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(config.port, config.host, () => {
      server.removeListener("error", onError);
      server.on("error", (error) => log("server error: " + String(error)));
      resolve();
    });
  });
  log("blud runtime listening on http://" + config.host + ":" + config.port);
  log("store: " + (config.store.kind === "file" ? "file (" + config.dataDir + ")" : "sqlite (" + config.store.path + ")"));
  log(
    "model: " + provider.name +
      (chain
        ? " (" + config.model.chain.map((entry) => entry.model).join(" -> ") + ")"
        : provider.name === "echo"
          ? ""
          : " (" + config.model.model + ")")
  );
  log("skills: " + skills.listSkills().map((skill) => skill.name).join(", "));
  log("tools: " + tools.names().join(", "));
  if (config.apiKey.length === 0) {
    log("warning: BLUD_API_KEY is empty, operator endpoints are disabled (account sign-in still works)");
  }
  if (
    (config.env.BLUD_ALLOW_UNJAILED ?? "").trim() === "1" &&
    !(config.env.BLUD_OWNER_EMAIL ?? "").trim()
  ) {
    log(
      "warning: BLUD_ALLOW_UNJAILED=1 without BLUD_OWNER_EMAIL — the earliest " +
        "verified account is treated as owner for unjailed exec; set " +
        "BLUD_OWNER_EMAIL to pin ownership before opening public signup"
    );
  }
  // Persisted dedupe/rate-limit state must be loaded before cron or
  // socket turns are admitted against it (HTTP requests gate on the
  // same load inside the server).
  await server.ready();
  scheduler.start();
  backup.start();

  // Proactive heartbeat (BLUD_HEARTBEAT_MINUTES, default off; 360 =
  // every 6h is the suggested production value — set it in the host
  // env, e.g. render.yaml). Checks due todos/tracking/goals and
  // notifies owners once per item by push + email; silence when
  // nothing is due. Honest limit: in-process timer, so on a sleeping
  // free host it only runs while the process is awake.
  const heartbeatEvery = heartbeatMinutes(config.env);
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  if (heartbeatEvery > 0) {
    let beating = false;
    const beat = (): void => {
      // A slow pass (many scopes x SMTP timeouts) must not overlap the
      // next tick: dedupe keys are recorded after notify, so two
      // concurrent passes could double-notify the same item.
      if (beating) return;
      beating = true;
      void runHeartbeat({
        store,
        log,
        notify: async (accountId, title, body) => {
          await notifyAccount(
            { store, subject: pushSubject(config.env, config.mail.from), log },
            accountId,
            { title, body, url: "/", tag: "heartbeat" }
          );
          if (!accountId || !config.mail.host || !config.mail.from) return;
          const owner = jobOwnerAccounts.details(accountId);
          if (!owner?.email) return;
          await sendMail(
            {
              host: config.mail.host,
              port: config.mail.port,
              user: config.mail.user,
              pass: config.mail.pass,
              from: config.mail.from
            },
            { to: owner.email, subject: title, text: body + "\n\n— blud check-in" }
          );
        }
      }).catch((error: unknown) => log("heartbeat failed: " + String(error)))
        .finally(() => { beating = false; });
    };
    // First pass shortly after boot (catches overdue items after a
    // redeploy; dedupe state prevents repeats), then on the interval.
    setTimeout(beat, 60_000).unref?.();
    heartbeatTimer = setInterval(beat, heartbeatEvery * 60_000);
    heartbeatTimer.unref?.();
    log("heartbeat every " + heartbeatEvery + "m (push + email, deduped per item)");
  }

  // Socket mode: no inbound HTTP at all, so it rides the same agent loop
  // here rather than through /v1/webhooks. Started in the background
  // after listen; preflight failure is logged, and the transport's own
  // reconnect loop keeps retrying connections.open with backoff.
  const appToken = (process.env.SLACK_APP_TOKEN ?? "").trim();
  let pumpTimer: ReturnType<typeof setInterval> | undefined;
  if (appToken.length > 0) {
    const missing = SLACK_VARS.filter((name) => (process.env[name] ?? "").trim().length === 0);
    if (missing.length > 0) {
      log("error: slack socket mode not started, missing " + missing.join(", ") + " (API/console unaffected)");
    } else {
      socketTransport = new SlackSocketTransport({
        botToken: process.env.SLACK_BOT_TOKEN ?? "",
        signingSecret: process.env.SLACK_SIGNING_SECRET ?? "",
        ...(process.env.SLACK_BOT_USER_ID ? { botUserId: process.env.SLACK_BOT_USER_ID } : {}),
        appToken,
        log
      });
      const socket = socketTransport;

      let pumping = false;
      const pump = async (): Promise<void> => {
        if (pumping) return;
        pumping = true;
        try {
          for (const message of socket.drain()) {
            // Same sender trust as webhooks: allowlist drop, dedupe,
            // rate limit, turn gate, per-sender scope, no
            // schedule_create, no connection token.
            if (!senderAllowed(channelAllowlist, "slack", message.userId)) {
              log("channel slack: dropped message from unlisted sender " + (message.userId ?? "(unknown)"));
              continue;
            }
            if (message.dedupeId && webhookDedupe.checkAndMark("slack:" + message.dedupeId)) {
              continue;
            }
            const scope = channelScopeId("slack", message.userId, message.externalId);
            if (!rateLimiter.hit("chat|" + scope, chatPerMinute, 60 * 1000).allowed) {
              log("channel slack: dropped message from " + scope + " (rate limit)");
              continue;
            }
            // Dedupe mark + rate record durable before the turn runs,
            // so a restart cannot replay this delivery.
            await Promise.all([webhookDedupe.flush(), rateLimiter.flush()]);
            const release = turnGate.acquire(scope);
            if (!release) {
              // Already acked to Slack, so there is no 429 to give:
              // tell the user instead of dropping silently.
              log("channel slack: busy, dropped message from " + scope);
              await socket
                .send(message.replyTo, "I'm busy with other conversations right now — please try again in a moment.", message.threadId)
                .catch(() => undefined);
              continue;
            }
            try {
              const session = await agent.sessionFor("slack", message.externalId, ["computer"], scope);
              let reply = "";
              let finalReply = false;
              let turnError: string | undefined;
              // Counted in the shared metrics, like HTTP/cron turns.
              await countedRun(
                counters,
                agent,
                session.id,
                message.text,
                (event) => {
                  if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
                  if (
                    event.type === "message" &&
                    event.message.role === "assistant" &&
                    !event.message.toolCalls?.length &&
                    event.message.content.trim().length > 0
                  ) {
                    finalReply = true;
                  }
                  if (event.type === "error") turnError = event.message;
                },
                { excludeTools: ["schedule_create", "reminder_create", "schedule_list", "schedule_delete", "delegate", "delegate_parallel"] }
              );
              // One presentation: final reply wins over a later
              // error; without one, the friendly turn error is the
              // notice, not a generic line stacked on it.
              if (finalReply && reply.trim().length > 0) {
                await socket.send(message.replyTo, reply, message.threadId);
              } else if (turnError) {
                await socket.send(message.replyTo, turnError, message.threadId);
              } else if (reply.trim().length > 0) {
                await socket.send(message.replyTo, reply, message.threadId);
              } else throw new Error("empty reply");
            } catch (error) {
              log("slack turn failed for " + message.externalId + ": " + String(error));
              await socket
                .send(message.replyTo, "Sorry — something went wrong handling that message. Please try again.", message.threadId)
                .catch(() => undefined);
            } finally {
              release();
            }
          }
        } finally {
          pumping = false;
        }
      };

      pumpTimer = setInterval(() => void pump().catch((error) => log("slack pump failed: " + String(error))), 250);
      void (async () => {
        try {
          await slackPreflight(log);
        } catch (error) {
          log("slack preflight failed (socket will keep retrying): " + String(error));
        }
        socket.start();
        log("slack socket mode starting (ack then run, reconnects with backoff)");
      })();
    }
  }
  void warnUnlistedChannels(socketTransport ? ["slack"] : []).catch((error) =>
    log("channel warning check failed: " + String(error))
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("shutting down on " + signal);
    log("model usage: " + JSON.stringify(meter.summary()));
    if (pumpTimer) clearInterval(pumpTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    socketTransport?.close();
    scheduler.stop();
    for (const timer of reminderTimers.values()) clearTimeout(timer);
    reminderTimers.clear();
    backup.stop();
    void closeAllBrowserSessions().catch(() => undefined);
    // Stop accepting, and drop idle keep-alive sockets now. The
    // drain/flush/final-snapshot sequence below must NOT wait for
    // server.close's callback: with requestTimeout=0 an open SSE
    // stream or a long turn holds that callback (and with it the
    // snapshot) hostage until the 15s hard exit throws the state
    // away. Busy connections get a short grace to finish, then are
    // closed outright; the 15s hard exit stays as the backstop.
    server.close();
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 5000).unref();
    setTimeout(() => process.exit(0), 15000).unref();
    void (async () => {
      await Promise.race([
        server.drainWebhooks(),
        new Promise((resolve) => setTimeout(resolve, 4000))
      ]).catch(() => undefined);
      // Land queued dedupe/rate/idempotency writes before closing the
      // store, so shutdown does not forget them.
      await server.flushState().catch(() => undefined);
      // Final snapshot while the databases are still open, so a
      // redeploy loses nothing since the last interval. Best-effort
      // with a hard cap; a slow GitHub must not hang shutdown.
      await Promise.race([
        backup.snapshotNow(true),
        new Promise((resolve) => setTimeout(resolve, 8000))
      ]).catch(() => undefined);
      await store.close().catch((error) => log("store close failed: " + String(error)));
      process.exit(0);
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  // One clear first line for log scanners / crash-loop diagnosis,
  // then the stack. Exit non-zero: the host (Render/systemd) restarts
  // us, and a config error will keep failing loudly until fixed —
  // that is preferable to serving a half-configured runtime.
  console.error("fatal: blud runtime failed to start: " +
    (error instanceof Error ? error.message : String(error)));
  console.error(error);
  process.exit(1);
});
