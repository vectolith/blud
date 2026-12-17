import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "@blud/core/config.js";
import { FileStore, type Store } from "@blud/core/store.js";
import { SqliteStore } from "@blud/core/store_sqlite.js";
import { SkillRegistry } from "@blud/skills";
import { ToolError, ToolRegistry, stringArg } from "@blud/core/tools.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { Agent } from "@blud/core/agent.js";
import { EchoModel, OpenAICompatibleModel, type ModelProvider } from "@blud/core/model.js";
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
    headers: { authorization: "Bearer " + process.env.SLACK_BOT_TOKEN }
  });
  const auth = (await authResponse.json()) as { ok?: boolean; error?: string; team?: string; user?: string; bot_id?: string };
  if (!auth.ok) throw new Error("SLACK_BOT_TOKEN rejected by auth.test: " + (auth.error ?? authResponse.status));
  log("slack auth ok: team=" + (auth.team ?? "?") + " user=" + (auth.user ?? "?") + " bot_id=" + (auth.bot_id ?? "?"));

  const connResponse = await fetch("https://slack.com/api/apps.connections.open", {
    method: "POST",
    headers: {
      authorization: "Bearer " + process.env.SLACK_APP_TOKEN,
      "content-type": "application/x-www-form-urlencoded"
    }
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
  const log = (message: string) => console.log("[" + new Date().toISOString() + "] " + message);

  await mkdir(config.workspaceDir, { recursive: true });
  await mkdir(config.dataDir, { recursive: true });
  const store: Store =
    config.store.kind === "file" ? new FileStore(join(config.dataDir, "store")) : new SqliteStore(config.store.path);
  await store.init();

  const skills = await SkillRegistry.fromDirectory(join(root, "skills"));
  const tools = new ToolRegistry();
  registerComputerTools(tools);
  registerMemoryTools(tools);
  registerSkillTools(tools, skills);
  registerGitHubTools(tools);

  const scheduler = new Scheduler({ onError: (id, error) => log("scheduler " + id + " failed: " + String(error)) });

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
      scheduler.schedule(job.id, expression, () => runCronJob(cronDeps, job.id));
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
              timeoutMs: config.model.timeoutMs
            });

  const agent = new Agent({ config, store, tools, provider, skills });
  const cronDeps: CronJobDeps = {
    store,
    agent,
    log,
    connectionTokenForAccount: (accountId) => async (provider) => connections.token(accountId, provider)
  };
  const channels = new ChannelRegistry(store);
  const adapters = buildAdapters(process.env);
  const channelAllowlist = parseChannelAllowlist(process.env);

  for (const job of await store.list<JobRecord>(JOBS)) {
    if (!job.enabled) continue;
    try {
      scheduler.schedule(job.id, job.expression, () => runCronJob(cronDeps, job.id));
    } catch (error) {
      log("skipping invalid cron job " + job.id + ": " + String(error));
    }
  }
  scheduler.start();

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
    channelAllowlist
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

  // Socket mode: no inbound HTTP at all, so it rides the same agent loop here
  // rather than through /v1/webhooks. Drained on a timer, one turn at a time.
  const appToken = (process.env.SLACK_APP_TOKEN ?? "").trim();
  let socketTransport: SlackSocketTransport | undefined;
  let pumpTimer: ReturnType<typeof setInterval> | undefined;
  if (appToken.length > 0) {
    await slackPreflight(log);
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
          try {
            // Same sender trust as webhooks: allowlist drop, per-sender
            // scope, no schedule_create, no connection token.
            if (!senderAllowed(channelAllowlist, "slack", message.userId)) {
              log("channel slack: dropped message from unlisted sender " + (message.userId ?? "(unknown)"));
              continue;
            }
            const scope = channelScopeId("slack", message.userId, message.externalId);
            const session = await agent.sessionFor("slack", message.externalId, ["computer"], scope);
            let reply = "";
            await agent.run(
              session.id,
              message.text,
              (event) => {
                if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
              },
              { excludeTools: ["schedule_create"] }
            );
            if (reply.trim().length > 0) await socket.send(message.replyTo, reply);
            else log("slack: empty reply for " + message.externalId);
          } catch (error) {
            log("slack turn failed for " + message.externalId + ": " + String(error));
          }
        }
      } finally {
        pumping = false;
      }
    };

    await socket.open();
    pumpTimer = setInterval(() => void pump(), 250);
    log("slack socket mode active (ack then run)");
  }
  await warnUnlistedChannels(socketTransport ? ["slack"] : []);

  server.listen(config.port, config.host, () => {
    log("blud runtime listening on http://" + config.host + ":" + config.port);
    log("store: " + (config.store.kind === "file" ? "file (" + config.dataDir + ")" : "sqlite (" + config.store.path + ")"));
    log("model: " + provider.name + (provider.name === "echo" ? "" : " (" + config.model.model + ")"));
    log("skills: " + skills.listSkills().map((skill) => skill.name).join(", "));
    log("tools: " + tools.names().join(", "));
    if (config.apiKey.length === 0) {
      log("warning: BLUD_API_KEY is empty, operator endpoints are disabled (account sign-in still works)");
    }
  });

  const shutdown = (signal: string) => {
    log("shutting down on " + signal);
    if (pumpTimer) clearInterval(pumpTimer);
    socketTransport?.close();
    scheduler.stop();
    server.close(async () => {
      await store.close().catch((error) => log("store close failed: " + String(error)));
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
