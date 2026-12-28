/**
 * Coding-environment backend: per-account workspace files, search,
 * jailed terminal, dev server + authenticated preview proxy, git,
 * and project env vars. Routes live under /v1/workspace/* and are
 * wired from server.ts behind the same principal gate as every other
 * /v1 route (anonymous callers never reach this module).
 *
 * Tenancy mirrors the rest of the runtime exactly: an account only
 * ever reaches agent.workspaceDirFor(account.id); the operator reaches
 * the operator-scope workspace root, never the accounts/ subtree
 * under it (checked on the requested path AND on real paths, so a
 * planted symlink is not a route into an account either).
 *
 * Processes (terminal, dev server, git) run through the same
 * bubblewrap jail as the exec tool (@blud/computer jail.ts) with a
 * scrubbed allowlist environment — the runtime's own env (model keys,
 * SMTP, backup token) is never inherited. Project env vars are the
 * one deliberate injection, into terminal/dev-server children only.
 * Network stays off unless BLUD_EXEC_NETWORK=1 (terminal opt-in per
 * request); the dev server and git clone/push share the host network
 * namespace because the preview proxy must reach the dev port on
 * localhost and clone/push are network operations by definition.
 * Network-capable children get egress-proxy env vars (private/
 * loopback/metadata destinations blocked for cooperative tools;
 * git clone/push additionally pin validated public addresses and
 * disable proxy config, see runGit). Without a jail under
 * BLUD_ALLOW_UNJAILED=1 these subprocesses are operator/owner-only:
 * the owner account (exec-gate privilege only, still its own
 * workspace scope) may run them; other signed-in accounts get 403,
 * never a host-wide shell.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, createServer as createNetServer, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { PathGuardError, resolveWithinReal } from "@blud/computer/fs.js";
import { isBlockedAddress } from "@blud/computer/http.js";
import { egressProxyEnv } from "@blud/computer/egress.js";
import {
  JailUnavailableError,
  jailedCommand,
  logJailModeOnce,
  operatorOnlyUnjailedRefusal,
  scrubbedPath,
  unjailedAllowed,
  UnjailedOperatorOnlyError
} from "@blud/computer/jail.js";
import type { Store } from "@blud/core/store.js";

export const WORKSPACE_ENV_TABLE = "workspace_env";

/** Who is calling, narrowed from server.ts's Principal. */
export type WorkspacePrincipal =
  | { kind: "operator" }
  | {
      kind: "account";
      account: { id: string; email: string };
      /** Owner account: unjailed-exec privilege only, own workspace scope. */
      owner?: boolean;
    };

export interface WorkspaceDeps {
  store: Store;
  /** agent.workspaceDirFor: account id -> isolated dir, undefined -> operator root. */
  workspaceDirFor: (accountId?: string) => string;
  /** Runtime env snapshot (config.env): BLUD_EXEC_NETWORK and limit overrides. */
  env: Record<string, string | undefined>;
  /** Operator API key, only as env-var encryption key material fallback. */
  apiKey?: string;
  log: (message: string) => void;
  /**
   * Resolver seam for git remote validation, injectable for tests:
   * clone/push only ever dial validated public https hosts, which no
   * hermetic test can stand up, so tests inject the resolution (the
   * public-address validation and curl pinning still run for real,
   * against a scripted git binary via BLUD_GIT_PATH). Defaults to
   * real DNS.
   */
  dnsLookup?: (
    hostname: string,
    options: { all: true; verbatim: true }
  ) => Promise<{ address: string; family: number }[]>;
  /** Ephemeral-port allocator seam for tests (dev-server port collisions). */
  freePort?: () => Promise<number>;
  /** Real-git-binary path checked by gitBinary(); overridable for tests on hosts that have it. */
  gitRealPath?: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", ".tmp"]);
const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

function envInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const value = Number((env[name] ?? "").trim());
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store"
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  // Reject on the declared length before buffering anything, then
  // copy chunks into ONE preallocated buffer: chunks[] + concat +
  // toString held the body three times (file writes ride this path
  // at up to ~2.8 MB base64 on a 512 MB host).
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "request body too large");
  }
  const capacity =
    Number.isFinite(declared) && declared > 0
      ? Math.min(declared, maxBytes)
      : Math.min(maxBytes, 64 * 1024);
  const body = Buffer.alloc(capacity);
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    if (size + buffer.length > maxBytes) throw new HttpError(413, "request body too large");
    if (size + buffer.length > body.length) {
      // Declared length lied / chunked past it: fall back to concat
      // for the remainder (still bounded by maxBytes above).
      const rest: Buffer[] = [body.subarray(0, size), buffer];
      let total = size + buffer.length;
      for await (const more of req) {
        const piece = more as Buffer;
        total += piece.length;
        if (total > maxBytes) throw new HttpError(413, "request body too large");
        rest.push(piece);
      }
      return Buffer.concat(rest, total).toString("utf8");
    }
    buffer.copy(body, size);
    size += buffer.length;
  }
  return body.subarray(0, size).toString("utf8");
}

async function readJson<T extends Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes: number
): Promise<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBody(req, maxBytes));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid JSON body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "JSON body must be an object");
  }
  return parsed as T;
}

function stringField(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * Normalize a client-supplied workspace-relative path. "" and "." are
 * the workspace root. Absolute paths, NULs and ".." segments are
 * refused outright (404, like the download route: escapes and misses
 * must not be enumerable); symlink escapes are caught later on real
 * paths by resolveWithinReal.
 */
function normalizeRel(raw: string | undefined): string {
  if (raw === undefined) return "";
  if (raw.includes("\0") || raw.length > 1024) throw new HttpError(404, "unknown path");
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === ".") return "";
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new HttpError(404, "unknown path");
  }
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." || segment.length > 255) throw new HttpError(404, "unknown path");
    segments.push(segment);
  }
  return segments.join("/");
}

function isBinary(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

/** Strip any userinfo from a URL for display; unparseable input is redacted whole. */
export function sanitizeRemoteUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    // scp-style git@host:path or junk: drop anything before the last @.
    const at = raw.lastIndexOf("@");
    return at === -1 ? raw : raw.slice(at + 1);
  }
}

interface Scope {
  /** Map key / env-record prefix: account id, or "operator". */
  key: string;
  accountId?: string;
  email?: string;
  root: string;
  /** Operator DATA scope (workspace root, accounts/ masked). Owner != operator here. */
  operator: boolean;
  /** May run unjailed subprocesses: operator principal or owner account. */
  execPrivileged: boolean;
}

interface EnvRecord {
  id: string;
  accountId?: string;
  name: string;
  /** AES-256-GCM blob (base64) when a key is configured, else the raw value. */
  value: string;
  encrypted: boolean;
  updatedAt: string;
}

interface DevServerState {
  child: ChildProcess;
  command: string;
  cwd: string;
  port: number;
  startedAt: string;
  status: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  logs: { at: string; stream: "stdout" | "stderr"; text: string }[];
  logBytes: number;
}

export const PREVIEW_COOKIE = "blud_preview";

/**
 * Dev-server admission vs process RSS. A dev server (npm/vite/next)
 * easily wants 100-300 MB; on Render free's 512 MB the runtime plus
 * one dev server is already the whole budget, and the kernel OOM
 * killer takes blud itself down with it. Refuse to START (restart
 * counts; status/stop/logs never do) when RSS is already past
 * BLUD_MEMORY_SOFT_LIMIT_MB (default 420, 0 disables — set it high
 * or 0 on the Oracle 12 GB host). Read from the env snapshot handed
 * to WorkspaceApi, falling back to process.env, so config plumbing
 * is not required for the guard to work.
 */
export function devServerMemoryProblem(
  env: Record<string, string | undefined>,
  rssBytes: number = process.memoryUsage().rss
): string | null {
  const raw = (env.BLUD_MEMORY_SOFT_LIMIT_MB ?? process.env.BLUD_MEMORY_SOFT_LIMIT_MB ?? "").trim();
  const parsed = raw === "" ? 420 : Number(raw);
  const limitMb = Number.isFinite(parsed) && parsed >= 0 ? parsed : 420;
  if (limitMb === 0) return null;
  const rssMb = rssBytes / (1024 * 1024);
  if (rssMb <= limitMb) return null;
  // Tenant-facing copy: no RSS/limit internals or env-var names —
  // those are operator detail (the limit lives in the comment above
  // and BLUD_MEMORY_SOFT_LIMIT_MB), not something a tenant can act on.
  return (
    "Not starting a dev server: the server is low on memory right now, " +
    "and a dev server could run it out of memory. " +
    "Stop other work and try again in a moment."
  );
}

export class WorkspaceApi {
  private readonly deps: WorkspaceDeps;
  private readonly previewSecret = randomBytes(32);
  private readonly devServers = new Map<string, DevServerState>();
  /** Preview-cookie generation per scope; bumped to revoke cookies. */
  private readonly previewGenerations = new Map<string, number>();
  private readonly terminals = new Map<string, number>();
  private terminalTotal = 0;
  private readonly devServerReservations = new Set<string>();
  private readonly quotaCache = new Map<string, { at: number; bytes: number }>();

  private async workspaceBytes(scope: Scope): Promise<number> {
    const cached = this.quotaCache.get(scope.key);
    if (cached && Date.now() - cached.at < 30_000) return cached.bytes;
    let total = 0;
    let seen = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 12 || seen > 20000) return;
      const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        seen += 1;
        const full = join(dir, child.name);
        if (child.isDirectory()) {
          if (!SKIP_DIRS.has(child.name)) await walk(full, depth + 1);
        } else if (child.isFile()) {
          const info = await lstat(full).catch(() => undefined);
          total += info?.size ?? 0;
        }
      }
    };
    await walk(scope.root, 0);
    this.quotaCache.set(scope.key, { at: Date.now(), bytes: total });
    return total;
  }

  constructor(deps: WorkspaceDeps) {
    this.deps = deps;
  }

  /**
   * Revoke a scope's preview cookies and stop its dev server
   * (session revoke-all / account deletion): a minted cookie must
   * not outlive the sessions that authorized it.
   */
  invalidateScope(scopeKey: string): void {
    this.previewGenerations.set(scopeKey, (this.previewGenerations.get(scopeKey) ?? 0) + 1);
    const state = this.devServers.get(scopeKey);
    if (state?.status === "running") killTree(state.child);
    this.devServers.delete(scopeKey);
  }

  /** Kill every dev server (server shutdown). Terminals die with their sockets. */
  shutdown(): void {
    for (const state of this.devServers.values()) {
      if (state.status === "running") killTree(state.child);
    }
    this.devServers.clear();
  }

  private get env(): Record<string, string | undefined> {
    return this.deps.env;
  }

  private fileMaxBytes(): number {
    return envInt(this.env, "BLUD_WORKSPACE_FILE_MAX_BYTES", 8 * 1024 * 1024);
  }

  /**
   * Preview iframes cannot send the bearer header, so the console
   * first POSTs here (bearer-authenticated) and receives a short-lived
   * signed cookie scoped to the preview path only. The cookie carries
   * only the scope key + expiry, HMAC-signed; it authorizes nothing
   * outside /v1/workspace/preview/* (enforced in server.ts).
   */
  private previewKey(): Buffer {
    const material = this.deps.env.BLUD_WORKSPACE_ENV_KEY ?? this.deps.apiKey;
    return material
      ? createHash("sha256").update("blud-preview\0" + material).digest()
      : this.previewSecret;
  }

  private issuePreviewToken(req: IncomingMessage, res: ServerResponse, scope: Scope): void {
    const exp = Date.now() + 60 * 60 * 1000;
    const gen = this.previewGenerations.get(scope.key) ?? 0;
    const payload = Buffer.from(JSON.stringify({ k: scope.key, exp, gen })).toString("base64url");
    const sig = createHmac("sha256", this.previewKey()).update(payload).digest("base64url");
    const forwardedProto =
      this.env.BLUD_TRUST_PROXY === "1"
        ? String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim()
        : "";
    const secure =
      (this.env.BLUD_PUBLIC_URL ?? "").trim().startsWith("https://") ||
      forwardedProto === "https" ||
      (req.socket as { encrypted?: boolean }).encrypted === true;
    res.setHeader(
      "set-cookie",
      PREVIEW_COOKIE + "=" + payload + "." + sig +
        "; Path=/v1/workspace/preview; HttpOnly; SameSite=Strict; Max-Age=3600" +
        (secure ? "; Secure" : "")
    );
    json(res, 200, { ok: true, expiresAt: new Date(exp).toISOString() });
  }

  /** Resolve a preview cookie to a principal, or undefined. */
  principalForPreviewCookie(cookieHeader: string | undefined): WorkspacePrincipal | undefined {
    if (!cookieHeader) return undefined;
    const match = new RegExp("(?:^|;\\s*)" + PREVIEW_COOKIE + "=([^;]+)").exec(cookieHeader);
    if (!match) return undefined;
    const parts = (match[1] ?? "").split(".");
    if (parts.length !== 2) return undefined;
    const [payload, sig] = parts as [string, string];
    if (!payload || !sig) return undefined;
    const expected = createHmac("sha256", this.previewKey()).update(payload).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
    try {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        k?: unknown;
        exp?: unknown;
        gen?: unknown;
      };
      if (typeof data.k !== "string" || typeof data.exp !== "number" || data.exp < Date.now()) return undefined;
      if ((typeof data.gen === "number" ? data.gen : 0) !== (this.previewGenerations.get(data.k) ?? 0)) {
        return undefined;
      }
      return data.k === "operator"
        ? { kind: "operator" }
        : { kind: "account", account: { id: data.k, email: "" } };
    } catch {
      return undefined;
    }
  }

  private scopeOf(who: WorkspacePrincipal): Scope {
    if (who.kind === "account") {
      return {
        key: who.account.id,
        accountId: who.account.id,
        email: who.account.email,
        root: this.deps.workspaceDirFor(who.account.id),
        operator: false,
        execPrivileged: who.owner === true
      };
    }
    return { key: "operator", root: this.deps.workspaceDirFor(undefined), operator: true, execPrivileged: true };
  }

  /**
   * Resolve a normalized relative path to an absolute target inside
   * the scope's workspace, symlink-aware. The operator scope
   * additionally refuses the accounts/ subtree, by name and by real
   * path, exactly like /v1/files/download.
   */
  private async resolveTarget(scope: Scope, rel: string): Promise<string> {
    await mkdir(scope.root, { recursive: true });
    if (scope.operator && (rel === "accounts" || rel.startsWith("accounts/"))) {
      throw new HttpError(404, "unknown path");
    }
    let target: string;
    try {
      target = await resolveWithinReal(scope.root, rel === "" ? "." : rel);
    } catch (error) {
      if (error instanceof PathGuardError) throw new HttpError(404, "unknown path");
      throw error;
    }
    if (scope.operator) {
      const realRoot = await realpath(scope.root).catch(() => resolve(scope.root));
      const realTarget = await realpath(target).catch(() => target);
      const relReal = relative(realRoot, realTarget);
      if (relReal === "accounts" || relReal.startsWith("accounts" + sep)) {
        throw new HttpError(404, "unknown path");
      }
    }
    return target;
  }

  /** Entry point: returns true when the path was a workspace route. */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    who: WorkspacePrincipal
  ): Promise<boolean> {
    if (path !== "/v1/workspace" && !path.startsWith("/v1/workspace/")) return false;
    const scope = this.scopeOf(who);
    const method = req.method ?? "GET";
    try {
      if (path === "/v1/workspace/tree" && method === "GET") await this.tree(res, url, scope);
      else if (path === "/v1/workspace/file" && method === "GET") await this.getFile(res, url, scope);
      else if (path === "/v1/workspace/file" && method === "PUT") await this.putFile(req, res, scope);
      else if (path === "/v1/workspace/file" && method === "DELETE") await this.deleteFile(res, url, scope);
      else if (path === "/v1/workspace/mkdir" && method === "POST") await this.mkdirRoute(req, res, scope);
      else if (path === "/v1/workspace/rename" && method === "POST") await this.renameRoute(req, res, scope);
      else if (path === "/v1/workspace/search" && method === "POST") await this.search(req, res, scope);
      else if (path === "/v1/workspace/terminal" && method === "POST") await this.terminal(req, res, scope);
      else if (path === "/v1/workspace/devserver" && method === "POST") await this.devServer(req, res, scope);
      else if (path === "/v1/workspace/devserver" && method === "GET") {
        json(res, 200, await this.devServerStatus(scope));
      } else if (path === "/v1/workspace/devserver/logs" && method === "GET") {
        this.devServerLogs(res, url, scope);
      } else if (path === "/v1/workspace/preview-token" && method === "POST") {
        this.issuePreviewToken(req, res, scope);
      } else if (path === "/v1/workspace/preview" || path.startsWith("/v1/workspace/preview/")) {
        await this.preview(req, res, url, path, scope);
      } else if (path === "/v1/workspace/git" && method === "POST") await this.git(req, res, scope);
      else if (path === "/v1/workspace/env" && method === "GET") await this.listEnv(res, scope);
      else if (path === "/v1/workspace/env" && method === "PUT") await this.putEnv(req, res, scope);
      else if (path === "/v1/workspace/env" && method === "DELETE") await this.deleteEnv(req, res, url, scope);
      else json(res, 404, { error: "not found" });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return true;
      }
      if (error instanceof HttpError) json(res, error.status, { error: error.message });
      else if (error instanceof UnjailedOperatorOnlyError) {
        // Honest 403: unjailed subprocesses are operator/owner-only.
        json(res, 403, { error: error.message });
      } else if (error instanceof JailUnavailableError) {
        // Fail-closed jail refusal is an operator configuration state,
        // not a 500: clean 503 the console can show verbatim. The raw
        // reason (bubblewrap probe detail) goes to the operator log.
        this.deps.log("workspace jail unavailable: " + error.reason);
        json(res, 503, { error: error.message });
      } else {
        this.deps.log(
          "workspace request failed: " + method + " " + path + ": " +
            (error instanceof Error ? error.message : String(error))
        );
        json(res, 500, { error: "workspace request failed" });
      }
    }
    return true;
  }

  /* ---- files ---- */

  private async tree(res: ServerResponse, url: URL, scope: Scope): Promise<void> {
    const rel = normalizeRel(url.searchParams.get("path") ?? undefined);
    const depthRaw = Number(url.searchParams.get("depth") ?? "1");
    const depth = Number.isFinite(depthRaw) ? Math.min(5, Math.max(1, Math.trunc(depthRaw))) : 1;
    const target = await this.resolveTarget(scope, rel);
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new HttpError(404, "unknown path");
    if (!info.isDirectory()) throw new HttpError(400, "path is not a directory");
    const cap = envInt(this.env, "BLUD_WORKSPACE_TREE_MAX_ENTRIES", 5000);
    const entries: {
      path: string;
      name: string;
      type: "file" | "dir" | "symlink" | "other";
      size: number;
      modifiedAt: string;
    }[] = [];
    let truncated = false;
    const walk = async (dirAbs: string, dirRel: string, level: number): Promise<void> => {
      const children = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      children.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const child of children) {
        if (scope.operator && dirRel === "" && child.name === "accounts") continue;
        if (entries.length >= cap) {
          truncated = true;
          return;
        }
        const childRel = dirRel === "" ? child.name : dirRel + "/" + child.name;
        const childAbs = join(dirAbs, child.name);
        // lstat: a symlinked entry must not leak the size/mtime of a
        // file outside the workspace.
        const childInfo = await lstat(childAbs).catch(() => undefined);
        const type = child.isSymbolicLink()
          ? "symlink"
          : child.isDirectory()
            ? "dir"
            : child.isFile()
              ? "file"
              : "other";
        entries.push({
          path: childRel,
          name: child.name,
          type,
          size: type === "file" ? (childInfo?.size ?? 0) : 0,
          modifiedAt: childInfo ? childInfo.mtime.toISOString() : new Date(0).toISOString()
        });
        if (type === "dir" && level < depth && !SKIP_DIRS.has(child.name)) {
          await walk(childAbs, childRel, level + 1);
          if (truncated) return;
        }
      }
    };
    await walk(target, rel, 1);
    json(res, 200, { path: rel, entries, truncated });
  }

  private async getFile(res: ServerResponse, url: URL, scope: Scope): Promise<void> {
    const rel = normalizeRel(url.searchParams.get("path") ?? undefined);
    if (rel === "") throw new HttpError(400, "path is required");
    const target = await this.resolveTarget(scope, rel);
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new HttpError(404, "unknown path");
    if (!info.isFile()) throw new HttpError(400, "path is not a file");
    const cap = this.fileMaxBytes();
    if (info.size > cap) {
      throw new HttpError(413, "file is larger than the " + cap + " byte editor limit");
    }
    const bytes = await readFile(target);
    const base = { path: rel, size: info.size, modifiedAt: info.mtime.toISOString() };
    if (url.searchParams.get("encoding") === "base64") {
      json(res, 200, { ...base, encoding: "base64", content: bytes.toString("base64"), binary: isBinary(bytes) });
      return;
    }
    if (isBinary(bytes)) {
      json(res, 415, { ...base, binary: true, error: "binary file — request encoding=base64 or use the download route" });
      return;
    }
    json(res, 200, { ...base, encoding: "utf8", content: bytes.toString("utf8"), binary: false });
  }

  private async putFile(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    const cap = this.fileMaxBytes();
    // base64 inflates by 4/3; allow that plus JSON overhead.
    const body = await readJson(req, Math.ceil(cap * 1.4) + 64 * 1024);
    const rel = normalizeRel(stringField(body, "path"));
    if (rel === "") throw new HttpError(400, "path is required");
    if (typeof body.content !== "string") throw new HttpError(400, "content is required");
    const encoding = stringField(body, "encoding") ?? "utf8";
    if (encoding !== "utf8" && encoding !== "base64") throw new HttpError(400, "encoding must be utf8 or base64");
    const bytes =
      encoding === "base64" ? Buffer.from(body.content, "base64") : Buffer.from(body.content, "utf8");
    if (bytes.length > cap) throw new HttpError(413, "content is larger than the " + cap + " byte limit");
    const target = await this.resolveTarget(scope, rel);
    const existing = await lstat(target).catch(() => undefined);
    if (existing?.isDirectory()) throw new HttpError(409, "path is a directory");
    // Workspace disk quota (bounded walk, cached briefly per scope).
    const quota = envInt(this.env, "BLUD_WORKSPACE_QUOTA_BYTES", 500 * 1024 * 1024);
    const used = await this.workspaceBytes(scope);
    const replacing = existing?.isFile() ? existing.size : 0;
    if (used - replacing + bytes.length > quota) {
      throw new HttpError(413, "workspace disk quota reached");
    }
    if (existing?.isSymbolicLink()) throw new HttpError(400, "refusing to write through a symlink");
    await mkdir(dirname(target), { recursive: true });
    // Re-check after creating parents (a parent may have been a
    // symlink planted since the first check).
    await this.resolveTarget(scope, rel);
    const tmp = join(dirname(target), ".blud-write-" + randomBytes(6).toString("hex"));
    await writeFile(tmp, bytes);
    await rename(tmp, target);
    const info = await stat(target);
    json(res, existing ? 200 : 201, {
      path: rel,
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
      created: !existing
    });
  }

  private async deleteFile(res: ServerResponse, url: URL, scope: Scope): Promise<void> {
    const rel = normalizeRel(url.searchParams.get("path") ?? undefined);
    if (rel === "") throw new HttpError(400, "refusing to delete the workspace root");
    const recursive = url.searchParams.get("recursive") === "1";
    const target = await this.resolveTarget(scope, rel);
    const info = await lstat(target).catch(() => undefined);
    if (!info) throw new HttpError(404, "unknown path");
    if (info.isDirectory() && !recursive) {
      const children = await readdir(target).catch(() => []);
      if (children.length > 0) {
        throw new HttpError(409, "directory is not empty — pass recursive=1 to delete it and its contents");
      }
      await rmdir(target);
    } else {
      // rm on a symlink removes the link, never its target.
      await rm(target, { recursive: info.isDirectory(), force: false });
    }
    json(res, 200, { removed: true, path: rel });
  }

  private async mkdirRoute(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    const body = await readJson(req, 64 * 1024);
    const rel = normalizeRel(stringField(body, "path"));
    if (rel === "") throw new HttpError(400, "path is required");
    const target = await this.resolveTarget(scope, rel);
    const existing = await lstat(target).catch(() => undefined);
    if (existing) {
      if (existing.isDirectory()) {
        json(res, 200, { path: rel, created: false });
        return;
      }
      throw new HttpError(409, "path exists and is not a directory");
    }
    await mkdir(target, { recursive: true });
    await this.resolveTarget(scope, rel);
    json(res, 201, { path: rel, created: true });
  }

  private async renameRoute(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    const body = await readJson(req, 64 * 1024);
    const from = normalizeRel(stringField(body, "from"));
    const to = normalizeRel(stringField(body, "to"));
    if (from === "" || to === "") throw new HttpError(400, "from and to are required");
    if (from === to) throw new HttpError(400, "from and to are the same path");
    if (to.startsWith(from + "/")) throw new HttpError(400, "cannot move a directory into itself");
    const source = await this.resolveTarget(scope, from);
    const dest = await this.resolveTarget(scope, to);
    const sourceInfo = await lstat(source).catch(() => undefined);
    if (!sourceInfo) throw new HttpError(404, "unknown path");
    const destInfo = await lstat(dest).catch(() => undefined);
    if (destInfo) {
      if (body.overwrite !== true) throw new HttpError(409, "destination exists — pass overwrite:true to replace it");
      await rm(dest, { recursive: destInfo.isDirectory(), force: true });
    }
    await mkdir(dirname(dest), { recursive: true });
    await this.resolveTarget(scope, to);
    await rename(source, dest);
    json(res, 200, { from, to });
  }

  /* ---- search ---- */

  private async search(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    const body = await readJson(req, 64 * 1024);
    const query = stringField(body, "query") ?? "";
    if (query.length === 0 || query.length > 500) {
      throw new HttpError(400, "query is required (max 500 chars)");
    }
    const rel = normalizeRel(stringField(body, "path"));
    const useRegex = body.regex === true;
    const caseSensitive = body.caseSensitive === true;
    if (useRegex) {
      // Strict rejection of catastrophic-backtracking shapes instead
      // of running user regex unbounded on the event loop.
      if (query.length > 200) throw new HttpError(400, "regex is too long (max 200 chars)");
      if (/\(\?<?[=!]|\\[1-9]|\(\?:[^)]*[+*]\)[+*]|\([^)]*[+*]\)[+*]|\(\.\*\)|\(\.\+\+/.test(query)) {
        throw new HttpError(400, "regex is too complex (nested quantifiers, backreferences and lookarounds are not allowed)");
      }
    }
    let pattern: RegExp;
    try {
      pattern = new RegExp(
        useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        caseSensitive ? "" : "i"
      );
    } catch {
      throw new HttpError(400, "invalid regular expression");
    }
    const maxMatches = Math.min(
      500,
      Math.max(1, Math.trunc(Number(body.limit)) || envInt(this.env, "BLUD_WORKSPACE_SEARCH_MAX_MATCHES", 200))
    );
    const maxFiles = envInt(this.env, "BLUD_WORKSPACE_SEARCH_MAX_FILES", 5000);
    const fileCap = Math.min(this.fileMaxBytes(), 1024 * 1024);
    const root = await this.resolveTarget(scope, rel);
    const rootInfo = await stat(root).catch(() => undefined);
    if (!rootInfo) throw new HttpError(404, "unknown path");

    const matches: { path: string; line: number; column: number; text: string }[] = [];
    let scannedFiles = 0;
    let scannedBytes = 0;
    let truncated = false;
    const searchDeadline = Date.now() + envInt(this.env, "BLUD_WORKSPACE_SEARCH_TIMEOUT_MS", 5000);

    const scanFile = async (abs: string, fileRel: string): Promise<void> => {
      if (scannedFiles >= maxFiles) {
        truncated = true;
        return;
      }
      const info = await stat(abs).catch(() => undefined);
      if (!info?.isFile() || info.size > fileCap) return;
      if (Date.now() > searchDeadline || scannedBytes > 64 * 1024 * 1024) { truncated = true; return; }
      scannedFiles += 1;
      scannedBytes += info.size;
      const bytes = await readFile(abs).catch(() => undefined);
      if (!bytes || isBinary(bytes)) return;
      const lines = bytes.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] as string;
        // Cap the line fed to a user regex: bounds backtracking cost.
        const found = pattern.exec(line.slice(0, 2000));
        if (!found) continue;
        matches.push({
          path: fileRel,
          line: i + 1,
          column: found.index + 1,
          text: line.trim().slice(0, 500)
        });
        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
      }
    };

    const walk = async (dirAbs: string, dirRel: string, depth: number): Promise<void> => {
      if (truncated || depth > 12) return;
      const children = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      children.sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (truncated) return;
        if (child.isSymbolicLink()) continue;
        if (scope.operator && dirRel === "" && rel === "" && child.name === "accounts") continue;
        const childRel = dirRel === "" ? child.name : dirRel + "/" + child.name;
        if (child.isDirectory()) {
          if (!SKIP_DIRS.has(child.name)) await walk(join(dirAbs, child.name), childRel, depth + 1);
        } else if (child.isFile()) {
          await scanFile(join(dirAbs, child.name), childRel);
        }
      }
    };

    if (rootInfo.isFile()) await scanFile(root, rel);
    else await walk(root, rel, 0);
    json(res, 200, { matches, truncated, scannedFiles });
  }

  /* ---- project env vars ---- */

  /**
   * Key material for encrypting env values at rest, in preference
   * order: BLUD_WORKSPACE_ENV_KEY / BLUD_BACKUP_KEY (base64 32 bytes,
   * same shape as the backup key), else a hash of the operator API
   * key. With none configured, values are stored as-is in the
   * runtime DB (which itself rides the encrypted snapshot) and the
   * list endpoint says so plainly. Values are never returned.
   */
  private envKey(): Buffer | undefined {
    for (const name of ["BLUD_WORKSPACE_ENV_KEY", "BLUD_BACKUP_KEY"]) {
      const raw = (this.env[name] ?? "").trim();
      if (!raw) continue;
      const key = Buffer.from(raw, "base64");
      if (key.length === 32) return key;
    }
    if (this.deps.apiKey) {
      return createHash("sha256").update("blud-workspace-env\0" + this.deps.apiKey).digest();
    }
    return undefined;
  }

  private encryptEnvValue(value: string, recordId: string): { value: string; encrypted: boolean } {
    const key = this.envKey();
    if (!key) return { value, encrypted: false };
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    // Bind ciphertext to scope+name so a blob copied to another
    // account's row (DB/backup tampering) does not decrypt there.
    cipher.setAAD(Buffer.from(recordId, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      value: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64"),
      encrypted: true
    };
  }

  private decryptEnvValue(record: EnvRecord): string | undefined {
    if (!record.encrypted) return record.value;
    const key = this.envKey();
    if (!key) return undefined;
    const blob = Buffer.from(record.value, "base64");
    const attempt = (aad: boolean): string => {
      const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
      if (aad) decipher.setAAD(Buffer.from(record.id, "utf8"));
      decipher.setAuthTag(blob.subarray(12, 28));
      return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString("utf8");
    };
    try {
      return attempt(true);
    } catch {
      try {
        return attempt(false); // pre-AAD rows
      } catch {
      // Key rotated since the value was stored: treat as unset rather
      // than failing the terminal/dev-server start. Never log values.
        this.deps.log("workspace env var " + record.name + " could not be decrypted (key changed?); treating as unset");
        return undefined;
      }
    }
  }

  private async envRecords(scope: Scope): Promise<EnvRecord[]> {
    const rows = await this.deps.store.list<EnvRecord>(WORKSPACE_ENV_TABLE);
    return rows
      .filter((row) => (row.accountId ?? undefined) === scope.accountId)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Decrypted name->value map for child-process injection. Never logged. */
  private async envVarsFor(scope: Scope): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const record of await this.envRecords(scope)) {
      const value = this.decryptEnvValue(record);
      if (value !== undefined) out[record.name] = value;
    }
    return out;
  }

  private async listEnv(res: ServerResponse, scope: Scope): Promise<void> {
    const records = await this.envRecords(scope);
    json(res, 200, {
      vars: records.map((record) => ({
        name: record.name,
        set: true,
        encrypted: record.encrypted,
        updatedAt: record.updatedAt
      })),
      storage: this.envKey()
        ? "encrypted at rest (AES-256-GCM); values are never returned"
        : "stored in the runtime database as-is (no BLUD_WORKSPACE_ENV_KEY/BLUD_BACKUP_KEY/operator key configured); values are never returned"
    });
  }

  private async putEnv(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    const body = await readJson(req, 64 * 1024);
    const name = stringField(body, "name") ?? "";
    const value = stringField(body, "value");
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
      throw new HttpError(400, "name must be a valid environment variable name");
    }
    const reserved = new Set([
      "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SHELL", "USER", "LOGNAME",
      "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS", "GIT_SSH_COMMAND",
      "GIT_ASKPASS", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
      // Egress filtering owns proxy vars; a planted HTTP_PROXY/
      // NO_PROXY would route around the private-destination block.
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
      "BASH_ENV", "ENV", "ZDOTDIR"
    ]);
    // Case-insensitive: lowercase http_proxy is the spelling git
    // and curl actually read.
    const upperName = name.toUpperCase();
    if (reserved.has(upperName) || upperName.startsWith("BLUD_") || upperName.startsWith("DYLD_")) {
      throw new HttpError(400, name + " is reserved and cannot be set");
    }
    if (value === undefined || value.length > 8192 || value.includes("\0")) {
      throw new HttpError(400, "value is required (max 8192 chars)");
    }
    const existing = await this.envRecords(scope);
    const isNew = !existing.some((record) => record.name === name);
    if (isNew && existing.length >= envInt(this.env, "BLUD_WORKSPACE_ENV_MAX_VARS", 100)) {
      throw new HttpError(413, "env var limit reached — delete some first");
    }
    const stored = this.encryptEnvValue(value, scope.key + ":" + name);
    const record: EnvRecord = {
      id: scope.key + ":" + name,
      ...(scope.accountId ? { accountId: scope.accountId } : {}),
      name,
      value: stored.value,
      encrypted: stored.encrypted,
      updatedAt: new Date().toISOString()
    };
    await this.deps.store.put(WORKSPACE_ENV_TABLE, record);
    json(res, isNew ? 201 : 200, { name, set: true, encrypted: stored.encrypted });
  }

  private async deleteEnv(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    scope: Scope
  ): Promise<void> {
    let name = url.searchParams.get("name") ?? "";
    if (!name) {
      const body = await readJson(req, 64 * 1024).catch(() => ({}) as Record<string, unknown>);
      name = stringField(body, "name") ?? "";
    }
    if (!name) throw new HttpError(400, "name is required");
    const records = await this.envRecords(scope);
    const record = records.find((row) => row.name === name);
    if (!record) throw new HttpError(404, "unknown env var");
    await this.deps.store.remove(WORKSPACE_ENV_TABLE, record.id);
    json(res, 200, { removed: true, name });
  }

  /* ---- jailed processes ---- */

  /**
   * Early, side-effect-free refusal for subprocess routes when the
   * jail is unavailable under BLUD_ALLOW_UNJAILED=1 and the caller
   * is neither operator nor owner account (jail.ts). spawnJailed
   * enforces the same gate at spawn time.
   */
  private assertExecAllowed(scope: Scope): void {
    const refusal = operatorOnlyUnjailedRefusal(scope.execPrivileged);
    if (refusal) throw new HttpError(403, refusal);
  }

  /**
   * Spawn a command jailed to the scope workspace (bubblewrap when
   * available, exactly like the exec tool), with a scrubbed
   * allowlist env plus deliberate extras. `cwdRel` must already be
   * validated inside the workspace; shell commands are cd'ed there
   * inside the jail (the jail binds/chdirs to the workspace root).
   */
  private async spawnJailed(
    scope: Scope,
    cwdRel: string,
    file: string,
    args: string[],
    options: { network: boolean; extraEnv?: Record<string, string> }
  ): Promise<{ child: ChildProcess; jailed: boolean; root: string }> {
    if (process.platform === "win32") {
      if (!unjailedAllowed()) throw new JailUnavailableError("bubblewrap jail is Linux-only");
      if (process.env.BLUD_ALLOW_UNJAILED === "1" && !scope.execPrivileged) {
        throw new UnjailedOperatorOnlyError();
      }
    }
    const wrapped =
      process.platform === "win32"
        ? { file, args, jailed: false, workspaceDir: scope.root }
        : jailedCommand(file, args, {
          workspaceDir: scope.root,
          network: options.network,
          operator: scope.execPrivileged,
          // Operator terminal/devserver/git must not reach tenant
          // workspaces under the root (file routes already refuse).
          // The owner account's root is its own accounts/<id> dir:
          // no accounts/ subtree of tenants to mask there.
          ...(scope.operator ? { maskDirs: [join(scope.root, "accounts")] } : {})
        });
    if (process.platform !== "win32") logJailModeOnce();
    const root = wrapped.workspaceDir;
    // Deliberate extras first (project env vars, PORT/HOST, the
    // git-push token), then the pinned allowlist: extras must not
    // override PATH/HOME/TMPDIR, and the runtime's own env (model
    // keys, SMTP, backup/operator secrets) is never inherited —
    // only LANG/LC_ALL/TZ cross over.
    const extras: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.extraEnv ?? {})) {
      // Project env vars are the account's own (their dev app's API
      // keys belong there), but proxy/loader/shell-init names never
      // ride in — a pre-existing stored record must not bypass the
      // reserved-name check or route around egress filtering.
      // Runtime secrets are not in extras to begin with: the parent
      // env is never inherited (allowlist below).
      if (
        /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|BASH_ENV|ENV|ZDOTDIR)$/i.test(name)
      ) {
        continue;
      }
      extras[name] = value;
    }
    const env: Record<string, string> = {
      TERM: "xterm-256color",
      ...extras,
      PATH: scrubbedPath(),
      HOME: root,
      TMPDIR: join(root, ".tmp"),
      NODE_V8_COVERAGE: ""
    };
    for (const name of ["LANG", "LC_ALL", "TZ"]) {
      const value = process.env[name];
      if (value && env[name] === undefined) env[name] = value;
    }
    if (process.platform === "win32") {
      for (const name of ["SystemRoot", "windir", "ComSpec", "PATHEXT"]) {
        const value = process.env[name];
        if (value) env[name] = value;
      }
    }
    // Egress filtering whenever the child can reach the network
    // (share-net jail, or unjailed where it cannot be withheld):
    // proxy vars win over project env so a planted HTTP_PROXY/
    // NO_PROXY cannot route around the filter. Git children also
    // carry these but runGit pins `-c http.proxy=` empty — clone/
    // push instead dial only validated, pinned public addresses.
    // Fail closed if the proxy cannot start.
    if (options.network || !wrapped.jailed) {
      try {
        Object.assign(env, await egressProxyEnv());
      } catch (error) {
        this.deps.log(
          "egress filtering proxy unavailable: " +
            (error instanceof Error ? error.message : String(error))
        );
        throw new HttpError(
          503,
          "Can't run that right now: the network safety filter isn't available, " +
            "so commands that need network access are paused. Try again in a moment."
        );
      }
    }
    try {
      mkdirSync(join(root, ".tmp"), { recursive: true });
    } catch {
      // A missing TMPDIR only breaks tools that need it.
    }
    void cwdRel; // shell commands cd into it; git uses -C. Spawn cwd stays the root.
    let child: ChildProcess;
    try {
      child = spawn(wrapped.file, wrapped.args, {
        cwd: root,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env
      });
    } catch (error) {
      // spawn() throws synchronously for some failures (a workspace
      // root replaced by a file is ENOTDIR, a NUL in a stored env
      // value is ERR_INVALID_ARG_VALUE) and reports others through
      // the child's error event (missing binary). Callers all handle
      // the error-event shape; normalize the sync throw into it so a
      // corrupt workspace answers "spawn error", not a bare 500.
      const failure = error instanceof Error ? error : new Error(String(error));
      child = new ChildProcess();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      setImmediate(() => {
        child.emit("error", failure);
        child.emit("close", null, null);
      });
    }
    return { child, jailed: wrapped.jailed, root };
  }

  private shellArgs(cwdRel: string, command: string): string[] {
    // cd first so relative paths and $PWD match the requested cwd;
    // the rest of the command runs in the same shell, so `cd sub`
    // inside it behaves normally for that one invocation.
    const prefix = cwdRel === "" ? "" : "cd -- " + shellQuote(cwdRel) + " && ";
    // NOT a login shell: profile scripts run first and can
    // overwrite the scrubbed env / egress proxy vars (see exec.ts).
    return ["-c", prefix + command];
  }

  private async resolveCwd(scope: Scope, raw: string | undefined): Promise<string> {
    const rel = normalizeRel(raw);
    const target = await this.resolveTarget(scope, rel);
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new HttpError(404, "unknown cwd");
    if (!info.isDirectory()) throw new HttpError(400, "cwd is not a directory");
    return rel;
  }

  /* ---- terminal ---- */

  /**
   * One shell command, streamed as NDJSON:
   *   {"type":"meta","cwd","jailed","network"}
   *   {"type":"stdout"|"stderr","data"} ...
   *   {"type":"exit","code","signal","timedOut","truncated","durationMs","cwd"}
   * cwd persistence is client-side: pass cwd on each call (the exit
   * event echoes it). Aborting the request kills the process group.
   */
  private async terminal(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    this.assertExecAllowed(scope);
    const body = await readJson(req, 64 * 1024);
    const command = stringField(body, "command") ?? "";
    if (command.trim().length === 0 || command.length > 32768) {
      throw new HttpError(400, "command is required (max 32768 chars)");
    }
    const cwd = await this.resolveCwd(scope, stringField(body, "cwd"));
    const maxTimeout = envInt(this.env, "BLUD_WORKSPACE_TERMINAL_MAX_TIMEOUT_MS", 600_000);
    const requestedTimeout = Math.trunc(Number(body.timeoutMs));
    const timeoutMs =
      Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? Math.min(requestedTimeout, maxTimeout)
        : Math.min(60_000, maxTimeout);
    const outputCap = envInt(this.env, "BLUD_WORKSPACE_TERMINAL_MAX_BYTES", 4 * 1024 * 1024);
    const maxConcurrent = envInt(this.env, "BLUD_WORKSPACE_TERMINAL_MAX_CONCURRENT", 4);
    const maxGlobal = envInt(this.env, "BLUD_WORKSPACE_TERMINAL_MAX_GLOBAL", 16);
    const running = this.terminals.get(scope.key) ?? 0;
    if (running >= maxConcurrent || this.terminalTotal >= maxGlobal) {
      throw new HttpError(429, "too many terminal commands running at once");
    }
    // Reserve the slot synchronously, before any await (env load),
    // so concurrent requests cannot all pass the check.
    this.terminals.set(scope.key, running + 1);
    this.terminalTotal += 1;
    let slotHeld = true;
    const releaseSlot = (): void => {
      if (!slotHeld) return;
      slotHeld = false;
      this.terminals.set(scope.key, Math.max(0, (this.terminals.get(scope.key) ?? 1) - 1));
      this.terminalTotal = Math.max(0, this.terminalTotal - 1);
    };
    // Network only when the operator enabled it for exec AND this
    // request asks for it. Without a working jail the network cannot
    // be withheld at all — meta.jailed says so honestly.
    const network = body.network === true && this.env.BLUD_EXEC_NETWORK === "1";
    let projectEnv: Record<string, string>;
    try {
      projectEnv = await this.envVarsFor(scope);
    } catch (error) {
      releaseSlot();
      throw error;
    }
    const startedAt = Date.now();
    const shell = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/bash";
    const args =
      process.platform === "win32" ? ["/d", "/s", "/c", command] : this.shellArgs(cwd, command);
    let spawned: Awaited<ReturnType<WorkspaceApi["spawnJailed"]>>;
    try {
      spawned = await this.spawnJailed(scope, cwd, shell, args, {
        network,
        extraEnv: projectEnv
      });
    } catch (error) {
      releaseSlot();
      throw error;
    }
    const { child, jailed } = spawned;

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    });
    const send = (event: Record<string, unknown>): void => {
      if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(event) + "\n");
    };
    send({ type: "meta", cwd, jailed, network: jailed ? network : true });

    let outputBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (truncated) return;
      outputBytes += chunk.length;
      if (outputBytes > outputCap) {
        truncated = true;
        const room = Math.max(0, outputCap - (outputBytes - chunk.length));
        if (room > 0) send({ type: stream, data: chunk.subarray(0, room).toString("utf8") });
        send({ type: "stderr", data: "\n[output limit reached; command killed]\n" });
        killTree(child);
        return;
      }
      send({ type: stream, data: chunk.toString("utf8") });
    };
    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    timer.unref?.();

    // Client abort (stop button / closed tab) kills the whole group.
    const onClose = (): void => {
      if (!settled) killTree(child);
    };
    res.on("close", onClose);

    await new Promise<void>((resolvePromise) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.off("close", onClose);
        releaseSlot();
        send({
          type: "exit",
          code,
          signal,
          timedOut,
          truncated,
          durationMs: Date.now() - startedAt,
          cwd
        });
        if (!res.writableEnded && !res.destroyed) res.end();
        resolvePromise();
      };
      child.on("error", (error) => {
        send({ type: "stderr", data: "spawn error: " + error.message + "\n" });
        finish(null, null);
      });
      child.on("close", (code, signal) => finish(code, signal));
    });
  }

  /* ---- dev server + preview ---- */

  private async packageScripts(scope: Scope, cwdRel: string): Promise<Record<string, string>> {
    try {
      const target = await this.resolveTarget(scope, cwdRel === "" ? "package.json" : cwdRel + "/package.json");
      const parsed = JSON.parse(await readFile(target, "utf8")) as { scripts?: Record<string, unknown> };
      const scripts: Record<string, string> = {};
      for (const [name, value] of Object.entries(parsed.scripts ?? {})) {
        if (typeof value === "string") scripts[name] = value;
      }
      return scripts;
    } catch {
      return {};
    }
  }

  private async devServerStatus(scope: Scope): Promise<Record<string, unknown>> {
    const state = this.devServers.get(scope.key);
    const scripts = await this.packageScripts(scope, state?.cwd ?? "");
    if (!state) {
      return { running: false, status: "stopped", scripts, previewPath: "/v1/workspace/preview/" };
    }
    return {
      running: state.status === "running",
      status: state.status,
      command: state.command,
      cwd: state.cwd,
      port: state.port,
      startedAt: state.startedAt,
      exitCode: state.exitCode,
      signal: state.signal,
      scripts,
      previewPath: "/v1/workspace/preview/"
    };
  }

  private devServerLogs(res: ServerResponse, url: URL, scope: Scope): void {
    const state = this.devServers.get(scope.key);
    const tailRaw = Number(url.searchParams.get("tail") ?? "200");
    const tail = Number.isFinite(tailRaw) ? Math.min(500, Math.max(1, Math.trunc(tailRaw))) : 200;
    json(res, 200, {
      running: state?.status === "running",
      logs: state ? state.logs.slice(-tail) : []
    });
  }

  private async devServer(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    const body = await readJson(req, 64 * 1024);
    json(res, 200, await this.devServerAction(scope, body));
  }

  /**
   * Agent-tool entry to the same dev-server machinery the console
   * uses (same jail, memory gate, port claim and preview proxy):
   * the model can start/status/logs/stop the preview it built
   * instead of telling the user to open a Code tab.
   */
  async agentDevServer(
    accountId: string | undefined,
    owner: boolean,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const scope = accountId
      ? this.scopeOf({ kind: "account", account: { id: accountId, email: "" }, owner })
      : this.scopeOf({ kind: "operator" });
    try {
      return await this.devServerAction(scope, body);
    } catch (error) {
      throw error instanceof HttpError ? new Error(error.message) : error;
    }
  }

  private async devServerAction(
    scope: Scope,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const action = stringField(body, "action") ?? "";
    if (action === "status") {
      return this.devServerStatus(scope);
    }
    if (action === "logs") {
      const state = this.devServers.get(scope.key);
      const tailRaw = Number(body.tail ?? 200);
      const tail = Number.isFinite(tailRaw) ? Math.min(500, Math.max(1, Math.trunc(tailRaw))) : 200;
      return {
        running: state?.status === "running",
        logs: state ? state.logs.slice(-tail) : []
      };
    }
    if (action === "stop") {
      const state = this.devServers.get(scope.key);
      if (state?.status === "running") killTree(state.child);
      this.devServers.delete(scope.key);
      return { running: false, status: "stopped", scripts: await this.packageScripts(scope, "") };
    }
    if (action !== "start" && action !== "restart") {
      throw new HttpError(400, "action must be start, stop, restart, status or logs");
    }
    // Refuse before any side effect (killing a running server,
    // reserving the slot) when unjailed is operator/owner-only.
    this.assertExecAllowed(scope);
    if (this.devServerReservations.has(scope.key)) {
      throw new HttpError(409, "dev server start already in progress");
    }
    const existing = this.devServers.get(scope.key);
    const runningServers = [...this.devServers.values()].filter((state) => state.status === "running").length;
    if (existing?.status !== "running" && runningServers >= envInt(this.env, "BLUD_WORKSPACE_DEVSERVER_MAX_GLOBAL", 4)) {
      throw new HttpError(429, "too many dev servers running at once");
    }
    this.devServerReservations.add(scope.key);
    try {
      return await this.devServerStart(scope, body, action, existing);
    } finally {
      this.devServerReservations.delete(scope.key);
    }
  }

  private async devServerStart(
    scope: Scope,
    body: Record<string, unknown>,
    action: string,
    existing: DevServerState | undefined
  ): Promise<Record<string, unknown>> {
    // Idempotent start of an already-running server allocates
    // nothing; only a real spawn is memory-gated.
    if (!(action === "start" && existing?.status === "running")) {
      const memoryProblem = devServerMemoryProblem(this.env);
      if (memoryProblem) throw new HttpError(503, memoryProblem);
    }
    if (existing?.status === "running") {
      if (action === "start") {
        return this.devServerStatus(scope);
      }
      killTree(existing.child);
      this.devServers.delete(scope.key);
      // Give the old process group a moment to release the port.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
    }

    const cwd = await this.resolveCwd(scope, stringField(body, "cwd") ?? existing?.cwd);
    const scripts = await this.packageScripts(scope, cwd);
    let command = stringField(body, "command")?.trim() ?? "";
    if (!command) {
      const scriptName = scripts.dev ? "dev" : scripts.start ? "start" : undefined;
      if (!scriptName) {
        throw new HttpError(
          400,
          "no command given and no dev/start script in package.json" +
            (Object.keys(scripts).length > 0 ? " (scripts: " + Object.keys(scripts).join(", ") + ")" : "")
        );
      }
      command = "npm run " + scriptName;
    }
    if (command.length > 2000) throw new HttpError(400, "command is too long (max 2000 chars)");

    let port = Math.trunc(Number(body.port)) || existing?.port || 0;
    if (port !== 0 && (port < 1024 || port > 65535)) {
      throw new HttpError(400, "port must be between 1024 and 65535");
    }
    if (port === 0) {
      const allocatePort = this.deps.freePort ?? freePort;
      port = await allocatePort();
      // Never hand out a port another scope's dev server claims:
      // the preview proxy dials 127.0.0.1:<port>, so a shared port
      // would proxy one account into another's app.
      while ([...this.devServers.values()].some((state) => state.port === port && state.status === "running")) {
        port = await allocatePort();
      }
    } else {
      const claimed = [...this.devServers.entries()].some(
        ([key, state]) => key !== scope.key && state.port === port && state.status === "running"
      );
      if (claimed) throw new HttpError(409, "that port is already in use by another dev server");
      const restartingOwn = action === "restart" && existing?.port === port;
      if (!restartingOwn && (await portListening(port))) {
        throw new HttpError(409, "that port is already in use");
      }
    }

    const projectEnv = await this.envVarsFor(scope);
    const shell = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/bash";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : this.shellArgs(cwd, command);
    // Share-net is required for the preview proxy to reach the dev
    // port on localhost; the filesystem jail still applies. PORT and
    // HOST are injected after project env so the preview target is
    // the port we report (commands may also use $PORT explicitly).
    const { child } = await this.spawnJailed(scope, cwd, shell, args, {
      network: true,
      extraEnv: { ...projectEnv, PORT: String(port), HOST: "127.0.0.1" }
    });
    const state: DevServerState = {
      child,
      command,
      cwd,
      port,
      startedAt: new Date().toISOString(),
      status: "running",
      exitCode: null,
      signal: null,
      logs: [],
      logBytes: 0
    };
    this.devServers.set(scope.key, state);
    const capture = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length === 0) continue;
        const text = line.slice(0, 2000);
        state.logs.push({ at: new Date().toISOString(), stream, text });
        state.logBytes += text.length;
        while (state.logs.length > 500 || state.logBytes > 256 * 1024) {
          const dropped = state.logs.shift();
          if (!dropped) break;
          state.logBytes -= dropped.text.length;
        }
      }
    };
    child.stdout?.on("data", capture("stdout"));
    child.stderr?.on("data", capture("stderr"));
    child.on("error", (error) => {
      state.logs.push({ at: new Date().toISOString(), stream: "stderr", text: "spawn error: " + error.message });
    });
    const ttlMs = envInt(this.env, "BLUD_WORKSPACE_DEVSERVER_TTL_MS", 2 * 60 * 60 * 1000);
    const ttlTimer = setTimeout(() => {
      if (state.status === "running") {
        this.deps.log("dev server for " + scope.key + " stopped at TTL");
        killTree(state.child);
      }
    }, ttlMs);
    ttlTimer.unref?.();
    child.on("close", (code, signal) => {
      clearTimeout(ttlTimer);
      state.status = "exited";
      state.exitCode = code;
      state.signal = signal;
    });
    return this.devServerStatus(scope);
  }

  /**
   * Authenticated reverse proxy to the caller's dev server. The
   * principal gate in server.ts already authenticated the request;
   * blud credentials (authorization/cookie) are stripped before
   * forwarding so previewed code never sees them, and the response
   * is sandboxed to an opaque origin so it cannot reach the
   * console's storage on this origin.
   */
  private async preview(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    scope: Scope
  ): Promise<void> {
    const state = this.devServers.get(scope.key);
    if (!state || state.status !== "running") {
      throw new HttpError(502, "dev server is not running — start it first");
    }
    const rest = path.slice("/v1/workspace/preview".length) || "/";
    let decoded: string;
    try {
      decoded = rest.split("/").map((segment) => encodeURIComponent(decodeURIComponent(segment))).join("/");
    } catch {
      throw new HttpError(400, "bad preview path");
    }
    const targetPath = decoded + url.search;
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (value === undefined || HOP_HEADERS.has(lower)) continue;
      if (lower === "host" || lower === "authorization" || lower === "cookie") continue;
      if (lower === "x-blud-key" || lower === "x-api-key" || lower.startsWith("x-blud-")) continue;
      headers[lower] = value;
    }
    headers.host = "127.0.0.1:" + state.port;
    headers["x-forwarded-for"] = req.socket.remoteAddress ?? "";
    headers["x-forwarded-proto"] = "http";

    await new Promise<void>((resolvePromise) => {
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port: state.port,
          method: req.method ?? "GET",
          path: targetPath,
          headers,
          timeout: 30_000
        },
        (upstreamRes) => {
          const responseHeaders: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(upstreamRes.headers)) {
            const lower = name.toLowerCase();
            if (value === undefined || HOP_HEADERS.has(lower)) continue;
            // A dev app must not set cookies on the blud origin or
            // relax the sandbox we impose below.
            if (lower === "set-cookie" || lower === "content-security-policy") continue;
            responseHeaders[lower] = value;
          }
          responseHeaders["content-security-policy"] =
            "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
          responseHeaders["x-content-type-options"] = "nosniff";
          responseHeaders["referrer-policy"] = "no-referrer";
          responseHeaders["cache-control"] = "no-store";
          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on("end", resolvePromise);
          upstreamRes.on("error", () => {
            res.destroy();
            resolvePromise();
          });
        }
      );
      upstream.on("timeout", () => upstream.destroy(new Error("dev server timed out")));
      upstream.on("error", () => {
        if (!res.headersSent) {
          json(res, 502, { error: "dev server is not responding on port " + state.port + " yet" });
        } else {
          res.destroy();
        }
        resolvePromise();
      });
      req.on("aborted", () => upstream.destroy());
      // Bounded request body forwarding.
      let forwarded = 0;
      const bodyCap = envInt(this.env, "BLUD_WORKSPACE_PREVIEW_MAX_BODY_BYTES", 10 * 1024 * 1024);
      req.on("data", (chunk: Buffer) => {
        forwarded += chunk.length;
        if (forwarded > bodyCap) {
          upstream.destroy();
          if (!res.headersSent) json(res, 413, { error: "preview request body too large" });
          resolvePromise();
          return;
        }
        if (!upstream.write(chunk)) {
          req.pause();
          upstream.once("drain", () => req.resume());
        }
      });
      req.on("end", () => upstream.end());
      req.on("error", () => upstream.destroy());
    });
  }

  /* ---- git ---- */

  private async runGit(
    scope: Scope,
    cwdRel: string,
    args: string[],
    options: { network?: boolean; timeoutMs?: number; extraEnv?: Record<string, string>; capBytes?: number; configArgs?: string[] } = {}
  ): Promise<{ code: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }> {
    const cap = options.capBytes ?? 1024 * 1024;
    // Local git ops get the operator-tunable budget (clone/push pass
    // their own longer explicit timeouts above).
    const timeoutMs =
      options.timeoutMs ?? envInt(this.env, "BLUD_WORKSPACE_GIT_TIMEOUT_MS", 30_000);
    const cwdAbs = cwdRel === "" ? scope.root : join(scope.root, cwdRel);
    // http(s).proxy pinned empty: git must not use the egress proxy
    // env (or a planted proxy config) — clone/push dial only the
    // validated, pinned public addresses from gitHttpsPinArgs, and
    // local git ops have no network to filter.
    const { child } = await this.spawnJailed(
      scope,
      cwdRel,
      this.gitBinary(),
      [
        "-c", "protocol.ext.allow=never",
        "-c", "credential.helper=",
        "-c", "http.sslVerify=true",
        "-c", "https.sslVerify=true",
        "-c", "http.proxy=",
        "-c", "https.proxy=",
        ...(options.configArgs ?? []),
        "-C", cwdAbs,
        ...args
      ],
      {
        network: options.network === true,
        extraEnv: {
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          ...(options.extraEnv ?? {})
        }
      }
    );
    return new Promise((resolvePromise) => {
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let timedOut = false;
      let settled = false;
      const append = (current: string, chunk: Buffer): string => {
        if (current.length >= cap) {
          truncated = true;
          return current;
        }
        const text = current + chunk.toString("utf8");
        if (text.length > cap) truncated = true;
        return text.slice(0, cap);
      };
      child.stdout?.on("data", (chunk: Buffer) => (stdout = append(stdout, chunk)));
      child.stderr?.on("data", (chunk: Buffer) => (stderr = append(stderr, chunk)));
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      timer.unref?.();
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({ code, stdout, stderr, truncated, timedOut });
      };
      child.on("error", (error) => {
        stderr += "spawn error: " + error.message;
        finish(null);
      });
      child.on("close", (code) => finish(code));
    });
  }

  /**
   * The git executable to run in the jail. Some hosts wrap git in a
   * shell script that uses process substitution (/dev/fd), which
   * breaks when the jail cannot mount /proc; prefer a real binary
   * when one is present beside the wrapper. BLUD_GIT_PATH overrides.
   */
  private gitBinary(): string {
    const configured = (this.env.BLUD_GIT_PATH ?? "").trim();
    if (configured) return configured;
    const realPath = this.deps.gitRealPath ?? "/usr/lib/git-core/git.real";
    if (existsSync(realPath)) return realPath;
    return "git";
  }

  private gitError(result: { stderr: string; stdout: string; timedOut: boolean }, fallback: string): HttpError {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join("\n").slice(0, 1000);
    if (result.timedOut) return new HttpError(504, "git operation timed out");
    if (/not a git repository/i.test(detail)) return new HttpError(400, "not a git repository");
    return new HttpError(400, detail ? fallback + ": " + detail : fallback);
  }

  private async git(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    // Every git action spawns a subprocess (push/clone also network);
    // unjailed that is host-wide, so operator/owner-only like terminal.
    this.assertExecAllowed(scope);
    const body = await readJson(req, 64 * 1024);
    const action = stringField(body, "action") ?? "";
    const path = normalizeRel(stringField(body, "path"));

    if (action === "clone") {
      await this.gitClone(res, scope, body, path);
      return;
    }

    const cwd = await this.resolveCwd(scope, path === "" ? undefined : path);

    if (action === "init") {
      const result = await this.runGit(scope, cwd, ["init", "-b", "main"]);
      if (result.code !== 0) throw this.gitError(result, "git init failed");
      json(res, 200, { initialized: true, path: cwd, branch: "main" });
      return;
    }

    if (action === "status") {
      const result = await this.runGit(scope, cwd, ["status", "--porcelain=v1", "-b"]);
      if (result.code !== 0) throw this.gitError(result, "git status failed");
      const lines = result.stdout.split("\n").filter((line) => line.length > 0);
      let branch: string | null = null;
      let upstream: string | null = null;
      let ahead = 0;
      let behind = 0;
      const entries: { path: string; index: string; worktree: string; origPath?: string }[] = [];
      for (const line of lines) {
        if (line.startsWith("## ")) {
          const header = line.slice(3);
          const [branchPart, tracking] = header.split("...");
          branch = (branchPart ?? "").replace(/^No commits yet on /, "") || null;
          if (tracking) {
            upstream = tracking.split(" ")[0] ?? null;
            ahead = Number(/ahead (\d+)/.exec(tracking)?.[1] ?? 0);
            behind = Number(/behind (\d+)/.exec(tracking)?.[1] ?? 0);
          }
          continue;
        }
        const index = line[0] ?? " ";
        const worktree = line[1] ?? " ";
        const rest = line.slice(3);
        const arrow = rest.indexOf(" -> ");
        entries.push(
          arrow === -1
            ? { path: unquoteGitPath(rest), index, worktree }
            : {
                path: unquoteGitPath(rest.slice(arrow + 4)),
                origPath: unquoteGitPath(rest.slice(0, arrow)),
                index,
                worktree
              }
        );
      }
      const remotes = await this.gitRemotes(scope, cwd);
      json(res, 200, {
        path: cwd,
        branch,
        upstream,
        ahead,
        behind,
        clean: entries.length === 0,
        entries: entries.slice(0, 1000),
        truncated: entries.length > 1000 || result.truncated,
        remotes
      });
      return;
    }

    if (action === "diff") {
      const staged = body.staged === true;
      const file = stringField(body, "file");
      const args = ["diff", "--no-color", ...(staged ? ["--cached"] : [])];
      if (file) args.push("--", normalizeRel(file));
      const cap = envInt(this.env, "BLUD_WORKSPACE_GIT_DIFF_MAX_BYTES", 256 * 1024);
      const result = await this.runGit(scope, cwd, args, { capBytes: cap });
      if (result.code !== 0) throw this.gitError(result, "git diff failed");
      json(res, 200, { path: cwd, staged, diff: result.stdout, truncated: result.truncated });
      return;
    }

    if (action === "log") {
      const limit = Math.min(100, Math.max(1, Math.trunc(Number(body.limit)) || 20));
      const result = await this.runGit(scope, cwd, [
        "log",
        "-n", String(limit),
        "--pretty=format:%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e"
      ]);
      if (result.code !== 0) {
        // A fresh repo has no commits yet; that is an empty log, not an error.
        if (/does not have any commits|unknown revision|bad default revision/i.test(result.stderr)) {
          json(res, 200, { path: cwd, commits: [] });
          return;
        }
        throw this.gitError(result, "git log failed");
      }
      const commits = result.stdout
        .split("\x1e")
        .map((record) => record.trim())
        .filter((record) => record.length > 0)
        .map((record) => {
          const [hash, authorName, authorEmail, date, subject] = record.split("\x1f");
          return { hash, authorName, authorEmail, date, subject };
        });
      json(res, 200, { path: cwd, commits });
      return;
    }

    if (action === "commit") {
      const message = (stringField(body, "message") ?? "").trim();
      if (message.length === 0 || message.length > 2000) {
        throw new HttpError(400, "message is required (max 2000 chars)");
      }
      const paths = Array.isArray(body.paths)
        ? body.paths.filter((entry): entry is string => typeof entry === "string").map((entry) => normalizeRel(entry))
        : undefined;
      if (paths && paths.length > 0) {
        const add = await this.runGit(scope, cwd, ["add", "--", ...paths]);
        if (add.code !== 0) throw this.gitError(add, "git add failed");
      } else if (body.all !== false) {
        const add = await this.runGit(scope, cwd, ["add", "-A"]);
        if (add.code !== 0) throw this.gitError(add, "git add failed");
      }
      const stagedCheck = await this.runGit(scope, cwd, ["diff", "--cached", "--quiet"]);
      if (stagedCheck.code === 0) {
        throw new HttpError(409, "nothing to commit");
      }
      if (stagedCheck.code !== 1) throw this.gitError(stagedCheck, "git diff failed");
      const authorName =
        (stringField(body, "authorName") ?? "").trim() ||
        (scope.email ? scope.email.split("@")[0] : undefined) ||
        "blud";
      const authorEmail =
        (stringField(body, "authorEmail") ?? "").trim() || scope.email || "blud@localhost";
      if (/[<>\n]/.test(authorName) || !/^[^<>\s@]+@[^<>\s@]+$/.test(authorEmail)) {
        throw new HttpError(400, "invalid author name or email");
      }
      const result = await this.runGit(scope, cwd, [
        "-c", "user.name=" + authorName,
        "-c", "user.email=" + authorEmail,
        "-c", "core.hooksPath=/dev/null",
        "commit", "-m", message
      ]);
      if (result.code !== 0) throw this.gitError(result, "git commit failed");
      const head = await this.runGit(scope, cwd, ["rev-parse", "HEAD"]);
      json(res, 200, {
        committed: true,
        path: cwd,
        hash: head.stdout.trim(),
        authorName,
        authorEmail,
        summary: result.stdout.trim().split("\n")[0] ?? ""
      });
      return;
    }

    if (action === "push") {
      if (body.confirm !== true) {
        throw new HttpError(400, "push requires confirm:true — it publishes commits to the remote");
      }
      const remote = (stringField(body, "remote") ?? "origin").trim();
      const branch = (stringField(body, "branch") ?? "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw new HttpError(400, "invalid remote name");
      if (branch && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes("..")) {
        throw new HttpError(400, "invalid branch name");
      }
      const token = stringField(body, "token") ?? "";
      if (token.length > 500) throw new HttpError(400, "token is too long");
      const remotes = await this.gitRemotes(scope, cwd);
      const remoteInfo = remotes.find((entry) => entry.name === remote);
      if (!remoteInfo) throw new HttpError(400, "unknown remote " + JSON.stringify(remote));
      // The remote URL lives in repo config (plantable via terminal /
      // a cloned repo): pushing must not become SSRF to a private
      // host or a file/ssh/ext transport, and the token must only
      // ever go to a validated public https host.
      const pushUrlResult = await this.runGit(scope, cwd, ["remote", "get-url", "--push", "--all", remote]);
      const pushUrls = pushUrlResult.stdout.trim().split("\n").map((line) => line.trim()).filter(Boolean);
      if (pushUrls.length !== 1) {
        throw new HttpError(400, "remote must have exactly one push URL");
      }
      const insteadOf = await this.runGit(scope, cwd, ["config", "--get-regexp", "^url\\..*\\.insteadof$"]);
      if (insteadOf.stdout.trim().length > 0) {
        throw new HttpError(400, "url.insteadOf rewrites are not allowed for push");
      }
      const pushUrl = pushUrls[0] as string;
      const { url: validatedPushUrl, configArgs: pushConfigArgs } = await this.gitHttpsPinArgs(pushUrl);
      // The token rides only in the child env, read by a throwaway
      // askpass script that contains no secret itself. It is never
      // stored, logged, or placed in argv / the remote URL.
      let askpassPath: string | undefined;
      const extraEnv: Record<string, string> = {};
      if (token) {
        const script =
          "#!/bin/sh\n" +
          "case \"$1\" in *sername*) printf '%s' \"x-access-token\" ;; *) printf '%s' \"$BLUD_GIT_TOKEN\" ;; esac\n";
        askpassPath = join(scope.root, ".tmp", "askpass-" + randomBytes(6).toString("hex") + ".sh");
        await mkdir(dirname(askpassPath), { recursive: true });
        await writeFile(askpassPath, script, { mode: 0o700 });
        extraEnv.GIT_ASKPASS = askpassPath;
        extraEnv.BLUD_GIT_TOKEN = token;
      }
      try {
        const result = await this.runGit(
          scope,
          cwd,
          ["-c", "core.hooksPath=/dev/null", "push", validatedPushUrl.toString(), ...(branch ? [branch] : ["HEAD"])],
          { network: true, timeoutMs: 120_000, extraEnv, configArgs: pushConfigArgs }
        );
        const scrub = (text: string): string =>
          token ? text.split(token).join("[redacted]") : text;
        if (result.code !== 0) {
          const detail = scrub((result.stderr || result.stdout).trim()).slice(-1000);
          throw new HttpError(
            result.timedOut ? 504 : 400,
            "git push failed" + (detail ? ": " + detail : "")
          );
        }
        json(res, 200, {
          pushed: true,
          path: cwd,
          remote,
          remoteUrl: remoteInfo.url,
          branch: branch || null,
          output: scrub((result.stderr + result.stdout).trim()).slice(-2000)
        });
      } finally {
        if (askpassPath) await rm(askpassPath, { force: true }).catch(() => undefined);
      }
      return;
    }

    throw new HttpError(400, "action must be status, diff, log, clone, commit, push or init");
  }

  private async gitRemotes(
    scope: Scope,
    cwdRel: string
  ): Promise<{ name: string; url: string }[]> {
    const result = await this.runGit(scope, cwdRel, ["remote", "-v"]);
    if (result.code !== 0) return [];
    const byName = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
      if (match) byName.set(match[1] as string, sanitizeRemoteUrl(match[2] as string));
    }
    return [...byName.entries()].map(([name, url]) => ({ name, url }));
  }

  /**
   * Validate a git https remote against SSRF and return -c args that
   * pin curl's resolution to the validated addresses
   * (http.curloptResolve), so DNS rebinding between this check and
   * git's own lookup cannot land on a private address. Redirects
   * are disabled for the same reason (a redirect target would be
   * unvalidated), and only the https transport is allowed.
   */
  private async gitHttpsPinArgs(rawUrl: string): Promise<{ url: URL; configArgs: string[] }> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new HttpError(400, "remote URL must be a public https git URL");
    }
    if (url.protocol !== "https:") throw new HttpError(400, "only https git remotes are allowed");
    if (url.username || url.password) {
      throw new HttpError(400, "remote URL must not contain credentials");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      throw new HttpError(400, "remote URL host must be public");
    }
    const resolveHost: NonNullable<WorkspaceDeps["dnsLookup"]> =
      this.deps.dnsLookup ?? ((hostname, options) => dnsLookup(hostname, options));
    const addresses = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await resolveHost(host, { all: true, verbatim: true }).catch(() => {
          throw new HttpError(400, "could not resolve remote host");
        });
    if (addresses.length === 0 || addresses.some(({ address }) => isBlockedAddress(address))) {
      throw new HttpError(400, "remote URL host must be public");
    }
    const configArgs = [
      "-c", "protocol.allow=never",
      "-c", "protocol.https.allow=always",
      "-c", "http.followRedirects=false"
    ];
    if (!isIP(host)) {
      const port = url.port ? Number(url.port) : 443;
      configArgs.push(
        "-c",
        "http.curloptResolve=" + host + ":" + port + ":" + addresses.map((entry) => entry.address).join(",")
      );
    }
    return { url, configArgs };
  }

  private async gitClone(
    res: ServerResponse,
    scope: Scope,
    body: Record<string, unknown>,
    path: string
  ): Promise<void> {
    const rawUrl = (stringField(body, "url") ?? "").trim();
    const { url, configArgs } = await this.gitHttpsPinArgs(rawUrl);
    const repoName = basename(url.pathname).replace(/\.git$/, "");
    const dest = path !== "" ? path : normalizeRel(repoName);
    if (dest === "") throw new HttpError(400, "path is required (could not derive one from the URL)");
    const destAbs = await this.resolveTarget(scope, dest);
    const existing = await lstat(destAbs).catch(() => undefined);
    if (existing) {
      const emptyDir = existing.isDirectory() && (await readdir(destAbs).catch(() => ["x"])).length === 0;
      if (!emptyDir) throw new HttpError(409, "destination exists and is not an empty directory");
    }
    await mkdir(dirname(destAbs), { recursive: true });
    await this.resolveTarget(scope, dest);
    const depthRaw = Math.trunc(Number(body.depth));
    const depth = Number.isFinite(depthRaw) && depthRaw >= 0 ? Math.min(depthRaw, 1000) : 1;
    const args = [
      "-c", "core.hooksPath=/dev/null",
      "clone",
      ...(depth > 0 ? ["--depth", String(depth)] : []),
      "--", url.toString(), destAbs
    ];
    const result = await this.runGit(scope, "", args, { network: true, timeoutMs: 180_000, configArgs });
    if (result.code !== 0) {
      // A failed clone may leave a partial directory; remove it so a
      // retry starts clean (only what this call created).
      if (!existing) await rm(destAbs, { recursive: true, force: true }).catch(() => undefined);
      throw this.gitError(result, "git clone failed");
    }
    json(res, 201, { cloned: true, path: dest, url: sanitizeRemoteUrl(url.toString()) });
  }
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Kill a detached child's whole process group (POSIX), like exec.ts. Exported for tests. */
export function killTree(child: ChildProcess): void {
  if (!child.pid) {
    child.kill("SIGKILL");
    return;
  }
  if (process.platform === "win32") {
    child.kill("SIGKILL");
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}


/** True when something already listens on 127.0.0.1:<port>. */
function portListening(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (value: boolean) => {
      socket.destroy();
      resolvePromise(value);
    };
    socket.setTimeout(250, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}
