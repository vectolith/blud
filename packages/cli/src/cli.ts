/**
 * The Blud command line: sign in, chat, and look around a runtime.
 *
 * Every command talks to the runtime through @blud/sdk (and the four
 * unauthenticated account calls through fetch, the same way the mobile app
 * does). Sign-in lives in ~/.config/blud/config.json; see config.ts.
 *
 * runCli(argv, io) is the whole CLI as a function of its arguments and its
 * streams, so the test suite drives it in-process against a real runtime
 * server and no subprocess is needed.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { BludClient, BludError } from "@blud/sdk";
import { createInterface } from "node:readline";

import { readConfig, writeConfig, type CliConfig } from "./config.js";

export const CLI_VERSION = "0.3.0";

/** The runtime's channel id for API clients. */
const API_CHANNEL = "api";

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** One line from the user; null at end of input. Prints question first. */
  prompt(question: string, options?: { hidden?: boolean }): Promise<string | null>;
  env: NodeJS.ProcessEnv;
}

const USAGE = `blud - command-line client for a Blud runtime

Usage:
  blud login [--url <runtime>] <email> [password]
  blud register [--url <runtime>] <email> [password]
  blud verify <code>
  blud logout
  blud whoami
  blud chat [--new | --session <id>] [message...]
  blud sessions
  blud skills
  blud sharing [on|off]
  blud help | --help
  blud --version

Without a message, blud chat opens an interactive session. Each reply
streams as it arrives. blud chat continues your last conversation unless
you pass --new or --session <id>. The runtime URL is remembered after the
first login.
`;

function printUsage(io: CliIo): void {
  io.out(USAGE + "\n");
}

function usageError(io: CliIo, message: string): number {
  io.err(message + "\n");
  printUsage(io);
  return 2;
}

interface ParsedArgs {
  command: string | undefined;
  positionals: string[];
  url?: string;
  session?: string;
  isNew: boolean;
  help: boolean;
  version: boolean;
  error?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: undefined,
    positionals: [],
    isNew: false,
    help: false,
    version: false
  };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--version" || arg === "-v") parsed.version = true;
    else if (arg === "--new") parsed.isNew = true;
    else if (arg === "--url" || arg === "--session") {
      const next = argv[i + 1];
      if (next === undefined) {
        parsed.error = arg + " needs a value";
      } else {
        i += 1;
        if (arg === "--url") parsed.url = next;
        else parsed.session = next;
      }
    } else if (arg.startsWith("--url=")) parsed.url = arg.slice("--url=".length);
    else if (arg.startsWith("--session=")) parsed.session = arg.slice("--session=".length);
    else if (arg.startsWith("-")) {
      if (!parsed.error) parsed.error = "unknown option " + arg;
    } else rest.push(arg);
  }
  parsed.command = rest.shift();
  parsed.positionals = rest;
  return parsed;
}

/* ---- process streams */

function promptLine(question: string, hidden: boolean): Promise<string | null> {
  return new Promise((resolve) => {
    const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const iface = createInterface({ input: process.stdin, output: process.stdout, terminal });
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      iface.close();
      resolve(value);
    };
    iface.once("close", () => finish(null));
    if (hidden && terminal) {
      // question() writes the prompt now; the echo of what follows is swallowed.
      const internal = iface as unknown as { _writeToOutput?: (str: string) => void };
      iface.question(question, (answer) => {
        process.stdout.write("\n");
        finish(answer);
      });
      internal._writeToOutput = () => undefined;
      return;
    }
    iface.question(question, (answer) => finish(answer));
  });
}

export function createProcessIo(env: NodeJS.ProcessEnv = process.env): CliIo {
  return {
    out: (text) => {
      process.stdout.write(text);
    },
    err: (text) => {
      process.stderr.write(text);
    },
    prompt: (question, options) => promptLine(question, options?.hidden ?? false),
    env
  };
}

/* ---- HTTP helpers for the unauthenticated account endpoints */

interface JsonResult {
  status: number;
  body: Record<string, unknown>;
}

async function requestJson(
  baseUrl: string,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  token?: string
): Promise<JsonResult> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = "Bearer " + token;
  const response = await fetch(baseUrl + path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000)
  });
  const text = await response.text();
  let parsed: unknown = {};
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = {};
    }
  }
  const record =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  return { status: response.status, body: record };
}

function errorText(body: Record<string, unknown>, status: number): string {
  const message = body.error;
  return typeof message === "string" && message.length > 0
    ? message
    : "the runtime refused (" + status + ").";
}

function reportNetwork(io: CliIo, baseUrl: string, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  io.err("Could not reach " + baseUrl + ": " + message + "\n");
  return 1;
}

function reportSdk(io: CliIo, error: unknown): number {
  if (error instanceof BludError) io.err(error.message + " (" + error.status + ")\n");
  else io.err((error instanceof Error ? error.message : String(error)) + "\n");
  return 1;
}

/* ---- sign-in */

async function resolveBaseUrl(io: CliIo, explicit: string | undefined, config: CliConfig): Promise<string | null> {
  let candidate = explicit ?? config.baseUrl;
  if (!candidate) {
    const answer = await io.prompt("Runtime URL (https://host:port): ");
    if (answer === null) return null;
    candidate = answer;
  }
  const trimmed = candidate.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+$/i.test(trimmed)) {
    io.err("A runtime URL looks like https://host:port or http://host:port.\n");
    return null;
  }
  return trimmed;
}

function finishSignIn(
  io: CliIo,
  config: CliConfig,
  baseUrl: string,
  body: Record<string, unknown>,
  fallbackEmail: string
): number {
  const token = typeof body.token === "string" ? body.token : "";
  if (token.length === 0) {
    io.err("The runtime did not return a session.\n");
    return 1;
  }
  const account =
    body.account !== null && typeof body.account === "object"
      ? (body.account as Record<string, unknown>)
      : {};
  const email = typeof account.email === "string" ? account.email : fallbackEmail;
  writeConfig({ ...config, baseUrl, token, email, pendingEmail: undefined }, io.env);
  io.out("Signed in as " + email + " at " + baseUrl + "\n");
  return 0;
}

async function verifyCode(
  io: CliIo,
  config: CliConfig,
  baseUrl: string,
  email: string,
  code: string
): Promise<number> {
  try {
    const result = await requestJson(baseUrl, "POST", "/v1/auth/verify", { email, code });
    if (result.status !== 200) {
      io.err(errorText(result.body, result.status) + "\n");
      return 1;
    }
    return finishSignIn(io, config, baseUrl, result.body, email);
  } catch (error) {
    return reportNetwork(io, baseUrl, error);
  }
}

async function askForCode(io: CliIo, config: CliConfig, baseUrl: string, email: string): Promise<number> {
  const answer = await io.prompt("Enter the 6-digit code from your email: ");
  if (answer === null) return 1;
  const code = answer.trim();
  if (!/^\d{6}$/.test(code)) {
    io.err("That is not a 6-digit code.\n");
    return 2;
  }
  return verifyCode(io, config, baseUrl, email, code);
}

async function signInCommand(args: ParsedArgs, io: CliIo, mode: "login" | "register"): Promise<number> {
  const usage = "usage: blud " + mode + " [--url <runtime>] <email> [password]";
  const email = (args.positionals[0] ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return usageError(io, usage);

  const config = readConfig(io.env);
  const baseUrl = await resolveBaseUrl(io, args.url, config);
  if (!baseUrl) return 1;

  let password = args.positionals.slice(1).join(" ");
  if (password.length === 0) {
    const answer = await io.prompt("Password: ", { hidden: true });
    if (answer === null) return 1;
    password = answer;
  }
  if (mode === "register" && password.length < 8) {
    io.err("Password must be at least 8 characters.\n");
    return 2;
  }
  if (password.length === 0) {
    io.err("Password is empty.\n");
    return 2;
  }

  try {
    const result = await requestJson(
      baseUrl,
      "POST",
      mode === "register" ? "/v1/auth/register" : "/v1/auth/login",
      { email, password }
    );
    if (result.status === 200) {
      return finishSignIn(io, config, baseUrl, result.body, email);
    }
    if (mode === "register" && result.status === 202) {
      io.out("We sent a 6-digit code to " + email + ".\n");
      writeConfig({ ...config, baseUrl, pendingEmail: email }, io.env);
      return askForCode(io, config, baseUrl, email);
    }
    if (mode === "login" && result.status === 403 && result.body.code === "email_unverified") {
      io.out("Confirm your email first. A new code is on its way to " + email + ".\n");
      await requestJson(baseUrl, "POST", "/v1/auth/resend", { email }).catch(() => undefined);
      writeConfig({ ...config, baseUrl, pendingEmail: email }, io.env);
      return askForCode(io, config, baseUrl, email);
    }
    io.err(errorText(result.body, result.status) + "\n");
    return 1;
  } catch (error) {
    return reportNetwork(io, baseUrl, error);
  }
}

async function cmdVerify(args: ParsedArgs, io: CliIo): Promise<number> {
  const code = (args.positionals[0] ?? "").trim();
  if (!/^\d{6}$/.test(code)) return usageError(io, "usage: blud verify <6-digit code>");
  const config = readConfig(io.env);
  if (!config.pendingEmail) {
    io.err("No account is waiting for a code. Run blud register <email> or blud login <email> first.\n");
    return 1;
  }
  if (!config.baseUrl) {
    io.err("No runtime URL saved. Run blud login --url <runtime> <email>.\n");
    return 1;
  }
  return verifyCode(io, config, config.baseUrl, config.pendingEmail, code);
}

async function cmdLogout(io: CliIo): Promise<number> {
  const config = readConfig(io.env);
  if (config.token && config.baseUrl) {
    await requestJson(config.baseUrl, "POST", "/v1/auth/logout", undefined, config.token).catch(
      () => undefined
    );
  }
  const rest: CliConfig = { ...config };
  delete rest.token;
  writeConfig(rest, io.env);
  io.out("Signed out.\n");
  return 0;
}

async function cmdWhoami(io: CliIo): Promise<number> {
  const signed = signedIn(io);
  if (!signed) return 1;
  try {
    const result = await requestJson(signed.config.baseUrl as string, "GET", "/v1/auth/me", undefined, signed.config.token);
    if (result.status !== 200) {
      io.err(errorText(result.body, result.status) + "\n");
      return 1;
    }
    const account =
      result.body.account !== null && typeof result.body.account === "object"
        ? (result.body.account as Record<string, unknown>)
        : {};
    const email = typeof account.email === "string" ? account.email : (signed.config.email ?? "?");
    io.out("Signed in as " + email + " at " + signed.config.baseUrl + "\n");
    return 0;
  } catch (error) {
    return reportNetwork(io, signed.config.baseUrl as string, error);
  }
}

/* ---- signed-in commands */

function signedIn(io: CliIo): { client: BludClient; config: CliConfig & { baseUrl: string; token: string } } | null {
  const config = readConfig(io.env);
  if (!config.token || !config.baseUrl) {
    io.err("Not signed in. Run blud login <email>.\n");
    return null;
  }
  const full = config as CliConfig & { baseUrl: string; token: string };
  return { config: full, client: new BludClient({ baseUrl: full.baseUrl, apiKey: full.token, retries: 1 }) };
}

async function cmdSessions(io: CliIo): Promise<number> {
  const signed = signedIn(io);
  if (!signed) return 1;
  try {
    const sessions = await signed.client.listSessions();
    if (sessions.length === 0) {
      io.out("No sessions on this runtime yet.\n");
      return 0;
    }
    for (const session of sessions) {
      io.out(
        session.id +
          "  " +
          session.channel +
          "  " +
          session.messages +
          (session.messages === 1 ? " message" : " messages") +
          "  " +
          session.updatedAt +
          "\n"
      );
    }
    return 0;
  } catch (error) {
    return reportSdk(io, error);
  }
}

async function cmdSkills(io: CliIo): Promise<number> {
  const signed = signedIn(io);
  if (!signed) return 1;
  try {
    const skills = await signed.client.listSkills();
    if (skills.length === 0) {
      io.out("This runtime lists no skills yet.\n");
      return 0;
    }
    for (const skill of skills) io.out(skill.name + " - " + skill.description + "\n");
    return 0;
  } catch (error) {
    return reportSdk(io, error);
  }
}

async function cmdSharing(args: ParsedArgs, io: CliIo): Promise<number> {
  const signed = signedIn(io);
  if (!signed) return 1;
  const arg = (args.positionals[0] ?? "").toLowerCase();
  if (arg.length > 0) {
    if (arg !== "on" && arg !== "off") return usageError(io, "usage: blud sharing [on|off]");
    try {
      const on = await signed.client.setSharing(arg === "on");
      io.out("Chat sharing is " + (on ? "on" : "off") + ".\n");
      return 0;
    } catch (error) {
      return reportSdk(io, error);
    }
  }
  try {
    const on = await signed.client.getSharing();
    io.out("Chat sharing is " + (on ? "on" : "off") + ".\n");
    return 0;
  } catch (error) {
    return reportSdk(io, error);
  }
}

async function turn(
  client: BludClient,
  io: CliIo,
  config: CliConfig,
  sessionId: string | undefined,
  text: string
): Promise<{ ok: boolean; sessionId?: string }> {
  let id = sessionId;
  let printed = 0;

  const converse = async (fromId: string | undefined): Promise<void> => {
    const events = fromId ? client.replies(fromId, text) : client.startConversation({ channel: API_CHANNEL, text });
    for await (const event of events) {
      if (event.type === "session") {
        id = event.id;
      } else if (event.type === "delta") {
        // delta.text is the whole answer so far, not an increment.
        if (event.text.length > printed) {
          io.out(event.text.slice(printed));
          printed = event.text.length;
        }
      } else if (event.type === "done") {
        break;
      }
    }
  };

  try {
    try {
      await converse(sessionId);
    } catch (error) {
      // A session the runtime no longer has (restarted, wiped): start a fresh
      // one instead of failing the turn. Only when nothing has streamed yet.
      if (sessionId && printed === 0 && error instanceof BludError && error.status === 404) {
        id = undefined;
        await converse(undefined);
      } else {
        throw error;
      }
    }
  } catch (error) {
    if (printed > 0) io.out("\n");
    reportSdk(io, error);
    return { ok: false };
  }
  if (printed > 0) io.out("\n");
  if (!id) {
    io.err("The runtime did not return a session id.\n");
    return { ok: false };
  }
  writeConfig({ ...config, lastSessionId: id }, io.env);
  return { ok: true, sessionId: id };
}

async function cmdChat(args: ParsedArgs, io: CliIo): Promise<number> {
  if (args.isNew && args.session) return usageError(io, "use either --new or --session, not both");
  const signed = signedIn(io);
  if (!signed) return 1;
  const { client, config } = signed;
  let sessionId: string | undefined = args.session ?? (args.isNew ? undefined : config.lastSessionId);

  const message = args.positionals.join(" ").trim();
  if (message.length > 0) {
    const result = await turn(client, io, config, sessionId, message);
    return result.ok ? 0 : 1;
  }

  io.out("blud chat - type a message, /new for a fresh chat, /exit to quit.\n");
  for (;;) {
    const line = await io.prompt("you> ");
    if (line === null) return 0;
    const text = line.trim();
    if (text.length === 0) continue;
    if (text === "/exit" || text === "/quit") return 0;
    if (text === "/new") {
      sessionId = undefined;
      io.out("Starting a new chat.\n");
      continue;
    }
    io.out("blud> ");
    const result = await turn(client, io, config, sessionId, text);
    if (result.ok && result.sessionId) sessionId = result.sessionId;
  }
}

/* ---- entry point */

export async function runCli(argv: string[], io: CliIo = createProcessIo()): Promise<number> {
  const args = parseArgs(argv);
  if (args.error) return usageError(io, args.error);
  if (args.version) {
    io.out(CLI_VERSION + "\n");
    return 0;
  }
  if (args.help || args.command === "help" || args.command === undefined) {
    printUsage(io);
    return 0;
  }
  switch (args.command) {
    case "login":
      return signInCommand(args, io, "login");
    case "register":
      return signInCommand(args, io, "register");
    case "verify":
      return cmdVerify(args, io);
    case "logout":
      return cmdLogout(io);
    case "whoami":
      return cmdWhoami(io);
    case "chat":
      return cmdChat(args, io);
    case "sessions":
      return cmdSessions(io);
    case "skills":
      return cmdSkills(io);
    case "sharing":
      return cmdSharing(args, io);
    default:
      io.err("unknown command: " + args.command + "\n");
      printUsage(io);
      return 2;
  }
}
