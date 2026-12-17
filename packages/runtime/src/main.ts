import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertBootConfig, loadConfig } from "@blud/core/config.js";
import { FileStore, type Store } from "@blud/core/store.js";
import { SqliteStore } from "@blud/core/store_sqlite.js";
import { SkillRegistry } from "@blud/skills";
import { ToolError, ToolRegistry, stringArg } from "@blud/core/tools.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { Agent } from "@blud/core/agent.js";
import {
  CostMeter,
  EchoModel,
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
import { Connections } from "./connections.js";
import {
  channelScopeId,
  isChannelScope,
  parseChannelAllowlist,
  senderAllowed
} from "./channel-trust.js";
import { createRuntimeServer, runCronJob, JOBS, type CronJobDeps, type JobRecord } from "./server.js";
import { DedupeStore } from "./dedupe.js";
import { RateLimiter, TurnGate, envLimit } from "./rate-limit.js";
import { countedRun, createMetricsCounters } from "./metrics.js";
import { GithubBackup, parseBackupConfig } from "./backup.js";

/** Minimal .env loader: KEY=value lines, # comments, optional quotes. */
async function loadEnvFile(path: string): Promise<void> {
  const text = await readFile(path, "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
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
  const checkOnly = process.argv.includes("--check");
  if (checkOnly) {
    await slackPreflight((message) => console.log("[check] " + message));
    console.log("[check] ok");
    return;
  }

  const config = loadConfig();
  assertBootConfig(config);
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
  const backup = new GithubBackup({
    config: backupConfig,
    files: [
      { name: "blud.db", path: config.store.path },
      { name: "accounts.db", path: join(config.dataDir, "accounts.db") },
      { name: "connections.db", path: join(config.dataDir, "connections.db") }
    ],
    log
  });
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

  const scheduler = new Scheduler({
    onError: (id, error) => log("scheduler " + id + " failed: " + String(error)),
    ...(config.timeZone ? { timeZone: config.timeZone } : {})
  });

  // One connections store shared with the server, so cron turns resolve
  // the job owner's GitHub token from the same place sign-in writes to.
  const connections = new Connections(join(config.dataDir, "connections.db"));

  tools.register({
    name: "schedule_create",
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
      const expression = stringArg(args, "expression");
      const prompt = stringArg(args, "prompt");
      const job: JobRecord = {
        id: newId("job"),
        // The job belongs to whoever's turn created it; its cron runs get
        // that account's workspace, memories and GitHub token, nobody else's.
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        name: stringArg(args, "name", "job"),
        expression,
        prompt,
        enabled: true,
        createdAt: nowIso()
      };
      scheduler.schedule(job.id, expression, () => runCronJob(cronDeps, job.id), {
        skipCurrentMinute: true
      });
      await store.put(JOBS, job);
      return { jobId: job.id, expression };
    }
  });

  const provider: ModelProvider =
    config.model.provider === "echo"
      ? new EchoModel()
      : new OpenAICompatibleModel({
          baseUrl: config.model.baseUrl,
          apiKey: config.model.apiKey,
              model: config.model.model,
          maxTokens: config.model.maxTokens,
          timeoutMs: config.model.timeoutMs,
          firstByteTimeoutMs: config.model.firstByteTimeoutMs
        });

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
  // One counters object for the whole process: HTTP/webhook turns via
  // the server, cron turns via cronDeps, Slack-socket turns via the
  // pump below — /v1/metrics reads the same totals for all of them.
  const counters = createMetricsCounters();
  const cronDeps: CronJobDeps = {
    store,
    agent,
    log,
    counters,
    connectionTokenForAccount: (accountId) => async (provider) => connections.token(accountId, provider)
  };
  const channels = new ChannelRegistry(store);
  const adapters = buildAdapters(process.env);
  const channelAllowlist = parseChannelAllowlist(process.env);

  for (const job of await store.list<JobRecord>(JOBS)) {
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
    envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS", 8),
    envLimit(config.env, "BLUD_MAX_CONCURRENT_TURNS_PER_ACCOUNT", 2)
  );
  const chatPerMinute = envLimit(config.env, "BLUD_RATE_CHAT_PER_MINUTE", 30);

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
    health: () => ({
      ...(socketTransport ? { slackSocket: socketTransport.health() } : {}),
      modelUsage: meter.summary(),
      backup: backup.status()
    }),
    backupStatus: () => {
      const status = backup.status();
      return { ok: status.ok, detail: status.detail };
    }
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
  log("model: " + provider.name + (provider.name === "echo" ? "" : " (" + config.model.model + ")"));
  log("skills: " + skills.listSkills().map((skill) => skill.name).join(", "));
  log("tools: " + tools.names().join(", "));
  if (config.apiKey.length === 0) {
    log("warning: BLUD_API_KEY is empty, operator endpoints are disabled (account sign-in still works)");
  }
  // Persisted dedupe/rate-limit state must be loaded before cron or
  // socket turns are admitted against it (HTTP requests gate on the
  // same load inside the server).
  await server.ready();
  scheduler.start();
  backup.start();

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
              let turnError: string | undefined;
              // Counted in the shared metrics, like HTTP/cron turns.
              await countedRun(
                counters,
                agent,
                session.id,
                message.text,
                (event) => {
                  if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
                  if (event.type === "error") turnError = event.message;
                },
                { excludeTools: ["schedule_create"] }
              );
              if (turnError) throw new Error(turnError);
              if (reply.trim().length > 0) await socket.send(message.replyTo, reply, message.threadId);
              else throw new Error("empty reply");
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

      pumpTimer = setInterval(() => void pump(), 250);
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

  const shutdown = (signal: string) => {
    log("shutting down on " + signal);
    log("model usage: " + JSON.stringify(meter.summary()));
    if (pumpTimer) clearInterval(pumpTimer);
    socketTransport?.close();
    scheduler.stop();
    backup.stop();
    server.close(async () => {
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
    });
    setTimeout(() => process.exit(0), 15000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
