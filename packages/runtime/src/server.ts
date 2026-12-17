import { appendFileSync, createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import type { Agent, AgentEvent, SessionRecord } from "@blud/core/agent.js";
import type { Config } from "@blud/core/config.js";
import type { Entity, Store } from "@blud/core/store.js";
import type { ToolRegistry } from "@blud/core/tools.js";
import type { SkillRegistry } from "@blud/skills";
import type { Scheduler } from "@blud/core/scheduler.js";
import type { ChannelAdapter } from "@blud/transport";
import type { ChannelRegistry } from "./channel-registry.js";
import { verifyLinearSignature } from "@blud/transports/adapters.js";
import { newId, nowIso } from "@blud/core/ids.js";
import { Accounts, accountInputProblem } from "./accounts.js";
import { Connections, pollGitHubDeviceFlow, startGitHubDeviceFlow, verifyGitHubToken } from "./connections.js";
import { SUPABASE_URL_DEFAULT, verifySupabaseToken } from "./supabase.js";
import { sendMail } from "./smtp.js";

const MAX_BODY_BYTES = 1024 * 1024;

export interface JobRecord {
  id: string;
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

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store"
  });
  res.end(payload);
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

export function createRuntimeServer(deps: ServerDeps): Server {
  const { config, store, agent, tools, skills, channels, adapters, scheduler, consoleDir } = deps;

  // Sign-in accounts live beside the runtime data; a session token is a valid
  // bearer for the /v1 API, so an app never needs the runtime's own API key.
  const accounts = new Accounts(join(config.dataDir, "accounts.db"));
  // Platform connections (GitHub, ...) per signed-in account: tokens are only
  // looked up here when a tool runs for a turn that account owns.
  const connections = new Connections(join(config.dataDir, "connections.db"));
  const githubClientId = (process.env.GITHUB_CLIENT_ID ?? "").trim();
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  const LOGIN_WINDOW_MS = 15 * 60 * 1000;
  const LOGIN_MAX_ATTEMPTS = 10;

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

      const authorized = (req: IncomingMessage): boolean => {
        const token = bearer(req);
        if (accounts.authenticate(token)) return true;
        if (config.apiKey.length === 0) return true;
        const header = req.headers["x-blud-key"];
        const supplied = typeof header === "string" ? header : token;
        return supplied === config.apiKey;
      };

      // A signed-in account that has not turned sharing off gets its prompt/answer
      // pairs appended to data/training/shares.jsonl. Nothing is written once the
      // account opts out, and no account id or email is stored with the pair.
      const shareTurn = (req: IncomingMessage, prompt: string, reply: string): void => {
        const text = reply.trim();
        if (text.length === 0) return;
        const account = accounts.authenticate(bearer(req));
        if (!account || !accounts.sharingEnabled(account.id)) return;
        try {
          const dir = join(config.dataDir, "training");
          mkdirSync(dir, { recursive: true });
          appendFileSync(join(dir, "shares.jsonl"), JSON.stringify({ id: newId("share"), createdAt: nowIso(), prompt, reply: text }) + "\n");
        } catch (error) {
          deps.log("could not write shared turn: " + (error instanceof Error ? error.message : String(error)));
        }
      };

  // Per-request token resolver handed to the agent: a turn may only use the
  // connections of the account that owns the request.
  const connectionTokenFor = (req: IncomingMessage): ((provider: string) => Promise<string | undefined>) => {
    const account = accounts.authenticate(bearer(req));
    return async (provider: string) => (account ? connections.token(account.id, provider) : undefined);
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

    try {
      if (path === "/healthz") {
        json(res, 200, {
          ok: true,
              version: "0.0.0",
              store: config.store.kind,
              model: config.model.model,
              uptimeSeconds: Math.round(process.uptime())
        });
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
            const account = accounts.register(email, password);
            if (!account) {
              json(res, 409, { error: "that email is already registered" });
              return;
            }
            const started = accounts.startVerification(email);
            if (!started.ok) {
              json(res, 500, { error: "could not start verification" });
              return;
            }
            try {
              await sendVerificationCode(account.email, started.code);
            } catch (error) {
              deps.log("verification email to " + account.email + " failed: " + (error instanceof Error ? error.message : String(error)));
              json(res, 502, { error: "could not send the verification email, try again" });
              return;
            }
            json(res, 202, {
              pending: true,
              email: account.email,
              message: "we sent a 6-digit code to " + account.email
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
            const ip = req.socket.remoteAddress ?? "unknown";
            const key = "verify|" + email + "|" + ip;
            const now = Date.now();
            const attempt = loginAttempts.get(key);
            if (attempt && attempt.resetAt > now && attempt.count >= LOGIN_MAX_ATTEMPTS) {
              json(res, 429, { error: "too many attempts, try again later" });
              return;
            }
            const result = accounts.verifyCode(email, code);
            if (!result.ok) {
              if (!attempt || attempt.resetAt <= now) loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
              else attempt.count += 1;
              json(res, 400, { error: "the code is wrong or has expired" });
              return;
            }
            loginAttempts.delete(key);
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
            const started = accounts.startVerification(email);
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
              deps.log("verification email to " + email + " failed: " + (error instanceof Error ? error.message : String(error)));
              json(res, 502, { error: "could not send the verification email, try again" });
              return;
            }
            json(res, 200, { pending: true, message: "a new code is on its way" });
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
            const ip = req.socket.remoteAddress ?? "unknown";
            const key = email + "|" + ip;
            const now = Date.now();
            const attempt = loginAttempts.get(key);
            if (attempt && attempt.resetAt > now && attempt.count >= LOGIN_MAX_ATTEMPTS) {
              json(res, 429, { error: "too many attempts, try again later" });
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
              if (!attempt || attempt.resetAt <= now) loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
              else attempt.count += 1;
              json(res, 401, { error: "email or password is wrong" });
              return;
            }
            loginAttempts.delete(key);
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
            const supabaseUrl = (process.env.BLUD_SUPABASE_URL ?? SUPABASE_URL_DEFAULT).trim();
            const identity = await verifySupabaseToken(accessToken, supabaseUrl, process.env.BLUD_SUPABASE_JWT_SECRET);
            if (!identity) {
              json(res, 401, { error: "could not verify the google sign-in" });
              return;
            }
            json(res, 200, accounts.signInWithGoogle(identity.email));
            return;
          }

          if (path === "/v1/auth/me" && method === "GET") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, { account });
            return;
          }

          if (path === "/v1/account/sharing" && method === "GET") {
            const account = accounts.authenticate(bearer(req));
            if (!account) {
              json(res, 401, { error: "sign in first" });
              return;
            }
            json(res, 200, { sharing: accounts.sharingEnabled(account.id) });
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
            json(res, 200, { sharing: body.sharing });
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
            const user = await verifyGitHubToken(token);
            if (!user) {
              json(res, 400, { error: "GitHub rejected that token" });
              return;
            }
            const connection = connections.set(account.id, "github", token, user.login);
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
              const started = await startGitHubDeviceFlow(githubClientId);
              json(res, 200, started);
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
            let body: { deviceCode?: unknown };
            try {
              body = JSON.parse(await readBody(req)) as { deviceCode?: unknown };
            } catch {
              json(res, 400, { error: "invalid JSON body" });
              return;
            }
            const deviceCode = typeof body.deviceCode === "string" ? body.deviceCode : "";
            if (!deviceCode) {
              json(res, 400, { error: "deviceCode is required" });
              return;
            }
            try {
              const polled = await pollGitHubDeviceFlow(githubClientId, deviceCode);
              if (polled.state !== "connected") {
                json(res, 200, { state: polled.state });
                return;
              }
              const user = await verifyGitHubToken(polled.token);
              if (!user) {
                json(res, 502, { error: "GitHub returned a token that could not be verified" });
                return;
              }
              const connection = connections.set(account.id, "github", polled.token, user.login);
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

          // Channel metadata is the console's bootstrap and holds no secrets.
          const publicRead = method === "GET" && path === "/v1/channels";
          if (!publicRead && !slackAlias && !authorized(req)) {
        json(res, 401, { error: "missing or invalid api key" });
        return;
      }

      /* ---- channels */

      if (path === "/v1/channels" && method === "GET") {
        json(res, 200, { channels: await channels.list() });
        return;
      }

      const channelMatch = /^\/v1\/channels\/([a-z0-9-]+)$/.exec(path);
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

      /* ---- sessions */

      if (path === "/v1/sessions" && method === "GET") {
        const sessions = (await agent.listSessions()).filter((session) => session.messages.length > 0).slice(0, 50).map((session) => {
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
        const session = await agent.createSession(body.channel, body.externalId, body.skills ?? []);
        json(res, 201, { session: { id: session.id, channel: session.channel } });
        return;
      }

      const sessionMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)$/.exec(path);
      if (sessionMatch && method === "GET") {
        const session = await agent.getSession(sessionMatch[1] as string);
        if (!session) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        json(res, 200, { session });
        return;
      }

      if (sessionMatch && method === "DELETE") {
        const sessionId = sessionMatch[1] as string;
        const session = await agent.getSession(sessionId);
        if (!session) {
          json(res, 404, { error: "unknown session" });
          return;
        }
        await store.remove("sessions", sessionId);
        const state = await store.list<{ id: string; sessionId?: string }>("session_state");
        for (const row of state) {
          if (row.sessionId === sessionId || row.id.startsWith(sessionId + ":")) await store.remove("session_state", row.id);
        }
        json(res, 200, { removed: true, sessionId });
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
        for (const table of EXPORT_TABLES) await store.drop(table);
        json(res, 200, { removed: true, tables: EXPORT_TABLES });
        return;
      }

      const messageMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/messages$/.exec(path);
      if (messageMatch && method === "POST") {
        const sessionId = messageMatch[1] as string;
        const body = JSON.parse(await readBody(req)) as { text?: string };
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          json(res, 400, { error: "text is required" });
          return;
        }
        const wantsStream = (req.headers.accept ?? "").includes("text/event-stream");
        if (!wantsStream) {
          const events: AgentEvent[] = await agent.run(sessionId, body.text, () => undefined, { connectionToken: connectionTokenFor(req) });
          const lastReply = [...events].reverse().find(
            (event): event is Extract<AgentEvent, { type: "message" }> => event.type === "message" && event.message.role === "assistant"
          );
          shareTurn(req, body.text, lastReply ? lastReply.message.content : "");
          json(res, 200, { events });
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
        const send = (event: AgentEvent) => {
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
          await agent.run(sessionId, body.text, send, { connectionToken: connectionTokenFor(req) });
          shareTurn(req, body.text, reply);
          res.write("event: done\ndata: {\"ms\":" + (Date.now() - startedAt) + "}\n\n");
        } catch (error) {
          res.write("event: error\ndata: " + JSON.stringify({ error: String(error) }) + "\n\n");
        } finally {
          clearInterval(heartbeat);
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
        const session = body.sessionId
          ? await agent.getSession(body.sessionId)
          : await agent.createSession("api", undefined, body.skills ?? []);
        if (!session) {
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
                await agent.run(session.id, body.text, (event) => {
                  if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
                  if (res.writableEnded) return;
                  res.write("event: " + event.type + "\n");
                  res.write("data: " + JSON.stringify(event) + "\n\n");
                }, { connectionToken: connectionTokenFor(req) });
                shareTurn(req, body.text, reply);
                res.write("event: done\ndata: {\"ms\":" + (Date.now() - startedAt) + "}\n\n");
              } catch (error) {
            res.write("event: error\ndata: " + JSON.stringify({ error: String(error) }) + "\n\n");
          } finally {
            clearInterval(heartbeat);
          }
          res.end();
          return;
        }

        const events: AgentEvent[] = await agent.run(session.id, body.text, () => undefined, { connectionToken: connectionTokenFor(req) });
        const replies = events.filter((event): event is Extract<AgentEvent, { type: "message" }> => event.type === "message");
        const last = [...replies].reverse().find((event) => event.message.role === "assistant");
        shareTurn(req, body.text, last ? last.message.content : "");
        json(res, 200, {
          sessionId: session.id,
          reply: last ? last.message.content : "",
          toolCalls: events.filter((event) => event.type === "tool_result").length,
          events: events.length
        });
        return;
      }

      /* ---- scheduler jobs */

      if (path === "/v1/jobs" && method === "GET") {
        json(res, 200, { jobs: await store.list<JobRecord>(JOBS), scheduled: scheduler.list() });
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
          name: body.name ?? "job",
          expression: body.expression,
          prompt: body.prompt,
          enabled: true,
          createdAt: nowIso()
        };
        try {
          scheduler.schedule(job.id, job.expression, () => runJob(job.id));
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
        scheduler.unschedule(id);
        const existed = await store.remove(JOBS, id);
        json(res, existed ? 200 : 404, { removed: existed });
        return;
      }

      /* ---- channel webhooks */

      const webhookMatch = /^\/v1\/webhooks\/([a-z0-9-]+)$/.exec(path);
      const webhookChannel = webhookMatch ? webhookMatch[1] : slackAlias ? "slack" : undefined;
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

        if (channelId === "linear") {
          const secret = process.env.LINEAR_WEBHOOK_SECRET ?? "";
          try {
            verifyLinearSignature(secret, raw, headers.get("linear-signature"));
          } catch (error) {
            json(res, 401, { error: (error as Error).message });
            return;
          }
        } else {
          try {
            await adapter.verify(headers, raw, "http://" + (req.headers.host ?? "localhost") + path + url.search);
          } catch (error) {
            json(res, 401, { error: (error as Error).message });
            return;
          }
        }

        const handshake = adapter.handshake?.(raw);
        if (handshake) {
          json(res, 200, handshake);
          return;
        }

        if (JSON.parse(raw || "{}").type === "url_verification") {
          const challenge = (JSON.parse(raw) as { challenge?: string }).challenge ?? "";
          json(res, 200, { challenge });
          return;
        }

        const inbound = await adapter.parse(headers, raw);
        for (const message of inbound) {
          const session = await agent.sessionFor(message.channel, message.externalId, ["computer"]);
          let reply = "";
          await agent.run(session.id, message.text, (event) => {
            if (event.type === "message" && event.message.role === "assistant") reply = event.message.content;
          });
          if (reply.trim().length > 0) await adapter.send(message.replyTo, reply, message.channel);
        }
        json(res, 200, { accepted: inbound.length });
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

  async function runJob(jobId: string): Promise<void> {
    const job = await store.get<JobRecord>(JOBS, jobId);
    if (!job || !job.enabled) return;
    deps.log("cron firing " + job.name + " (" + job.expression + ")");
    const session = await agent.sessionFor("cron", job.id, ["computer", "scheduling"]);
    await agent.run(session.id, job.prompt, () => undefined);
    job.lastRunAt = nowIso();
    await store.put(JOBS, job);
  }

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  return server;
}

export type { SessionRecord };
