import { spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertPublicHttpUrl, isBlockedAddress } from "@blud/computer/http.js";
import { jailHealth, scrubbedPath } from "@blud/computer/jail.js";

import { ToolError } from "./tools.js";

/**
 * Headless-browser sessions over the Chrome DevTools Protocol (CDP),
 * zero third-party dependencies: Node's global WebSocket speaks CDP
 * directly to a remote provider (Browserless/Cloudflare/...) or to a
 * locally spawned Chromium. Kernel (onkernel.com) is the exception
 * among the free lanes: it has no static CDP endpoint, so a Kernel
 * lane creates a browser session via its API (KERNEL_API_KEY) at
 * connect time, drives the returned CDP websocket, and deletes the
 * session when the blud session closes (close, idle, shutdown, or a
 * dropped CDP connection).
 *
 * Why remote-first: blud runs on Render's free 512MB instance, where a
 * local Chromium is heavy and may not even be installed. Providers are
 * tried as a chain with per-provider cooldown, exactly like the model
 * chain: free lanes are small, so failover is the capacity strategy.
 * A local Chromium (BLUD_CHROMIUM_PATH) is the last-resort entry.
 *
 * Config is read defensively: `config.browser` is parsed by the
 * runtime/config layer (BLUD_BROWSER_CHAIN / BLUD_CHROMIUM_PATH); this
 * module declares the shape locally and casts, so it compiles and
 * behaves (honest "not configured" errors) before that wiring lands.
 * As a fallback it can also parse the same env vars itself from
 * `config.env` / process.env when `config.browser` is absent.
 *
 * Safety posture:
 * - Navigation targets must pass assertPublicHttpUrl (public DNS).
 * - Every page request is Fetch-intercepted and refused when its host
 *   is localhost/*.local/a metadata name/a blocked IP literal. This
 *   catches redirects and subresources to private addresses, but NOT
 *   DNS rebinding of a public name to a private address inside the
 *   remote browser (we cannot pin the provider's resolver). See
 *   skills/browser.md for the honest residual.
 * - browser_type refuses password and payment-card fields outright.
 * - Downloads are denied (Browser.setDownloadBehavior, best effort).
 * - Provider tokens are appended to the connect URL only; they never
 *   appear in status, errors, or logs produced here.
 */

/** One BLUD_BROWSER_CHAIN entry, token resolved from its named env var. */
export interface BrowserProviderConfig {
  name: string;
  /**
   * ws:// or wss:// CDP endpoint (browser-level or /devtools/page/...),
   * or the sentinel "api" for a Kernel lane (kind: "kernel"): no static
   * endpoint exists, a session is created via the Kernel API instead.
   */
  endpoint: string;
  /** "kernel" = API-created session lane; absent = static CDP endpoint. */
  kind?: "kernel";
  /** Kernel API base override (tests/proxies). Default https://api.onkernel.com. */
  apiBaseUrl?: string;
  /** Name of the env var the token came from (never logged with value). */
  tokenEnv?: string;
  /** Resolved token; appended as a query param at connect time only. */
  token?: string;
  /** Query param name for the token. Default "token" (static lanes). */
  tokenParam?: string;
}

/** Kernel API base; sessions are POST/DELETE {base}/browsers[/:id]. */
export const KERNEL_API_BASE_URL = "https://api.onkernel.com";

export interface BrowserConfig {
  chain?: BrowserProviderConfig[];
  /** Local Chromium/Chrome binary; empty/undefined disables local. */
  chromiumPath?: string;
  /** Idle session auto-close. Default 300000; 0 disables. */
  idleMs?: number;
  /** Global concurrent session cap. Default 4. */
  maxSessions?: number;
  /** Refuse new sessions above this process RSS (MB). Default 420; 0 disables. */
  memorySoftLimitMb?: number;
}

interface NormalizedProvider {
  name: string;
  kind: "remote" | "local" | "kernel";
  endpoint: string;
  /** Kernel lanes only: API base for session create/delete. */
  apiBaseUrl: string;
  tokenEnv: string;
  token: string;
  tokenParam: string;
  chromiumPath: string;
  configured: boolean;
  index: number;
}

export interface NormalizedBrowserConfig {
  providers: NormalizedProvider[];
  idleMs: number;
  maxSessions: number;
  memorySoftLimitMb: number;
}

export interface BrowserProviderStatus {
  name: string;
  kind: "remote" | "local" | "kernel";
  configured: boolean;
  cooldownRemainingMs: number;
  sessions: number;
  uses: number;
  failures: number;
  /** Sanitized last connect failure (operator health only). */
  lastFailure?: string;
  /** When that failure happened, ISO 8601 (operator health only). */
  lastFailureAt?: string;
}

export interface BrowserStatus {
  configured: boolean;
  providers: BrowserProviderStatus[];
  sessions: number;
  maxSessions: number;
  idleMs: number;
  /**
   * Bubblewrap jail state. Operator health also wires jailHealth()
   * directly (main.ts); this copy keeps browserStatus() consumers
   * self-contained.
   */
  jail: ReturnType<typeof jailHealth>;
}

/**
 * Model-facing when no browser lane is configured. Deliberately
 * carries no env-var or provider names: this text can be relayed to
 * the user verbatim. Operator setup lives in docs/FREE-DEPLOY.md.
 */
export const BROWSER_NOT_CONFIGURED =
  "the browser isn't available on this server right now — use web search and " +
  "page reading instead, and tell the user the browser is unavailable";

const DEFAULT_IDLE_MS = 900_000;
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_MEMORY_SOFT_LIMIT_MB = 420;
const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_MAX_MS = 15 * 60_000;
const SNAPSHOT_TEXT_CAP = 12_000;
const SNAPSHOT_ELEMENT_CAP = 150;
const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;
const EVAL_MAX_CHARS = 8_000;
const EVAL_RESULT_CAP = 12_000;

export class BrowserConnectionError extends ToolError {}

/** A captured preview frame for the in-chat browser card. */
export interface BrowserPreview {
  url: string;
  title: string;
  /** Live screencast JPEG or validated PNG data URI; null on failure. */
  image: string | null;
  /** True while the browser session is still open. */
  active: boolean;
  /** Monotonic frame sequence; clients drop out-of-order frames. */
  seq?: number;
  /** Epoch ms the frame was captured/streamed. */
  capturedAt?: number;
  /** True when image came from the live screencast stream. */
  live?: boolean;
  /** Honest reason the image is missing, when it is. */
  error?: string;
}

/**
 * Validate screenshot bytes server-side: real PNG, sane dimensions,
 * and not a blank/uniform frame. Remote lanes (Browserless/Kernel)
 * can return a perfectly valid all-white PNG when the page surface
 * was never presented — bytes exist, the card looks broken. Decode
 * just enough (inflate IDAT, unfilter, sample a grid) to reject
 * uniform frames instead of shipping them as a "preview".
 */
export function validateScreenshotPng(
  data: Buffer
): { ok: true; width: number; height: number } | { ok: false; reason: string } {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (data.length < 33 || signature.some((byte, i) => data[i] !== byte)) {
    return { ok: false, reason: "provider returned non-PNG image data" };
  }
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Buffer | undefined;
  const idat: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("ascii", offset + 4, offset + 8);
    const body = data.subarray(offset + 8, offset + 8 + length);
    if (body.length < length) return { ok: false, reason: "provider returned a truncated PNG" };
    if (type === "IHDR" && length >= 13) {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8] as number;
      colorType = body[9] as number;
      interlace = body[12] as number;
    } else if (type === "PLTE") {
      palette = Buffer.from(body);
    } else if (type === "IDAT") {
      idat.push(Buffer.from(body));
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (width < 16 || height < 16 || width > 8192 || height > 8192) {
    return { ok: false, reason: "provider returned an implausible screenshot size" };
  }
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0 || (bitDepth !== 8 && bitDepth !== 16) || interlace !== 0 || idat.length === 0) {
    // A format we cannot sample: accept only a payload far too large
    // to be a uniform frame at these dimensions.
    return data.length > 8192
      ? { ok: true, width, height }
      : { ok: false, reason: "provider returned a blank screenshot" };
  }
  const bytesPerChannel = bitDepth / 8;
  const rowBytes = width * channels * bytesPerChannel;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), {
      maxOutputLength: (rowBytes + 1) * height + 1024
    });
  } catch {
    return { ok: false, reason: "provider returned an undecodable PNG" };
  }
  if (raw.length < (rowBytes + 1) * height) {
    return { ok: false, reason: "provider returned a truncated PNG" };
  }
  // Unfilter in place (filters reference the previous row), sampling
  // a grid of pixels for color diversity as rows are reconstructed.
  const bpp = channels * bytesPerChannel;
  const colors = new Set<string>();
  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  let previous: Buffer | undefined;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (rowBytes + 1);
    const filter = raw[rowStart] as number;
    const row = raw.subarray(rowStart + 1, rowStart + 1 + rowBytes);
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= bpp ? (row[i - bpp] as number) : 0;
      const up = previous ? (previous[i] as number) : 0;
      const upLeft = previous && i >= bpp ? (previous[i - bpp] as number) : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) {
        return { ok: false, reason: "provider returned an undecodable PNG" };
      }
      row[i] = ((row[i] as number) + predictor) & 0xff;
    }
    if (y % stepY === 0) {
      for (let x = 0; x < width; x += stepX) {
        const at = x * bpp;
        let r = row[at] as number;
        let g = channels > 1 ? (row[at + bytesPerChannel] as number) : r;
        let b = channels > 2 ? (row[at + 2 * bytesPerChannel] as number) : r;
        if (colorType === 3 && palette) {
          const index = r * 3;
          r = palette[index] ?? r;
          g = palette[index + 1] ?? g;
          b = palette[index + 2] ?? b;
        }
        // Quantize so anti-aliasing noise on an otherwise blank page
        // does not count as content.
        colors.add((r >> 4) + "," + (g >> 4) + "," + (b >> 4));
        if (colors.size > 4) return { ok: true, width, height };
      }
    }
    previous = Buffer.from(row);
  }
  return colors.size > 2
    ? { ok: true, width, height }
    : { ok: false, reason: "provider returned a blank screenshot" };
}

/* ------------------------------------------------------------------ */
/* Config normalization                                                */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function strField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function numField(record: Record<string, unknown>, key: string, fallback: number): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * BLUD_BROWSER_CHAIN: comma-separated entries of
 *   name|wss://endpoint|TOKEN_ENV[|tokenParam]
 *   kernel|api|KERNEL_API_KEY
 * The token itself never sits in the chain string; TOKEN_ENV names the
 * env var holding it. Entries whose token env var is unset stay in the
 * list as unconfigured (visible in status, skipped at connect), which
 * is how optional free lanes are expressed. TOKEN_ENV may be empty for
 * a tokenless endpoint (e.g. a self-hosted browser on a private LAN
 * reached over wss, or a local ws:// endpoint). The "api" sentinel is
 * the Kernel lane: no static endpoint, sessions are created/deleted
 * via the Kernel API with the named key (default KERNEL_API_KEY).
 * When KERNEL_API_KEY is set and the chain has no kernel entry (an
 * "api" lane or a legacy kernel|wss://... lane), a kernel|api lane is
 * auto-appended last, so the key alone enables the lane.
 */
export function parseBrowserChain(
  raw: string | undefined,
  env: Record<string, string | undefined>
): BrowserProviderConfig[] {
  const entries: BrowserProviderConfig[] = [];
  let sawKernelEntry = false;
  if (raw !== undefined && raw.trim() !== "") {
    for (const part of raw.split(",")) {
      const entry = part.trim();
      if (!entry) continue;
      const fields = entry.split("|").map((field) => field.trim());
      if (fields.length < 2 || fields.length > 4 || !fields[0] || !fields[1]) {
        throw new Error(
          "BLUD_BROWSER_CHAIN entry must be name|wss://endpoint|TOKEN_ENV[|tokenParam] " +
            "or kernel|api|KERNEL_API_KEY, got: " +
            JSON.stringify(entry)
        );
      }
      const [name, endpoint, tokenEnvRaw = "", tokenParam = ""] = fields as [
        string,
        string,
        string?,
        string?
      ];
      if (endpoint.toLowerCase() === "api") {
        sawKernelEntry = true;
        if (tokenParam !== "") {
          throw new Error(
            "BLUD_BROWSER_CHAIN kernel|api entry takes no tokenParam for provider " + name +
              " (the key is sent to the Kernel API, not the CDP URL)"
          );
        }
        const tokenEnv = tokenEnvRaw || "KERNEL_API_KEY";
        entries.push({
          name,
          endpoint: "api",
          kind: "kernel",
          tokenEnv,
          token: (env[tokenEnv] ?? "").trim(),
          tokenParam: "token"
        });
        continue;
      }
      if (name.toLowerCase() === "kernel") sawKernelEntry = true;
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch {
        throw new Error("BLUD_BROWSER_CHAIN endpoint is not a valid URL for provider " + name);
      }
      if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
        throw new Error("BLUD_BROWSER_CHAIN endpoint must be ws(s) for provider " + name);
      }
      if (parsed.username || parsed.password) {
        throw new Error(
          "BLUD_BROWSER_CHAIN endpoint must not carry credentials for provider " + name +
            " (use TOKEN_ENV)"
        );
      }
      entries.push({
        name,
        endpoint,
        tokenEnv: tokenEnvRaw,
        token: tokenEnvRaw ? (env[tokenEnvRaw] ?? "").trim() : "",
        tokenParam: tokenParam || "token"
      });
    }
  }
  if (!sawKernelEntry) {
    const kernelKey = (env.KERNEL_API_KEY ?? "").trim();
    if (kernelKey !== "") {
      entries.push({
        name: "kernel",
        endpoint: "api",
        kind: "kernel",
        tokenEnv: "KERNEL_API_KEY",
        token: kernelKey,
        tokenParam: "token"
      });
    }
  }
  return entries;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Valid Kernel API base: https anywhere, http only on loopback (tests/proxies). */
function normalizeKernelApiBase(raw: string): string | undefined {
  const candidate = (raw || KERNEL_API_BASE_URL).replace(/\/+$/, "");
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password || parsed.search) return undefined;
    if (parsed.protocol === "https:") return candidate;
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return candidate;
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeProvider(
  raw: unknown,
  index: number,
  env: Record<string, string | undefined>
): NormalizedProvider | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const endpoint = strField(record, "endpoint");
  const isKernel = strField(record, "kind") === "kernel" || endpoint.toLowerCase() === "api";
  const tokenEnv = strField(record, "tokenEnv") || (isKernel ? "KERNEL_API_KEY" : "");
  // Resolve from env when the entry names a var but carries no value
  // (hand-built configs, kernel|api entries): config.ts normally
  // resolves already, this keeps the fallback path equivalent.
  const token = strField(record, "token") || (tokenEnv ? (env[tokenEnv] ?? "").trim() : "");
  if (isKernel) {
    const apiBaseUrl = normalizeKernelApiBase(strField(record, "apiBaseUrl"));
    return {
      name: strField(record, "name") || "kernel",
      kind: "kernel",
      endpoint: "api",
      apiBaseUrl: apiBaseUrl ?? "",
      tokenEnv,
      token,
      tokenParam: "token",
      chromiumPath: "",
      // No key (or a malformed API base) = lane not set up yet; never
      // call the Kernel API unauthenticated and burn a cooldown.
      configured: apiBaseUrl !== undefined && token !== "",
      index
    };
  }
  let endpointOk = false;
  try {
    const parsed = new URL(endpoint);
    endpointOk = parsed.protocol === "ws:" || parsed.protocol === "wss:";
  } catch {
    endpointOk = false;
  }
  return {
    name: strField(record, "name") || "provider-" + (index + 1),
    kind: "remote",
    endpoint,
    apiBaseUrl: "",
    tokenEnv,
    token,
    tokenParam: strField(record, "tokenParam") || "token",
    chromiumPath: "",
    // A named-but-unresolved token env var means "lane not set up yet",
    // not "connect without a token and burn a failure".
    configured: endpointOk && (tokenEnv === "" || token !== ""),
    index
  };
}

/**
 * Accept either a full blud Config (reads `.browser`, falling back to
 * parsing BLUD_BROWSER_CHAIN / BLUD_CHROMIUM_PATH from `.env`), a bare
 * BrowserConfig, or undefined. Never throws on shape surprises: worst
 * case is "not configured", which the tools report honestly. When
 * KERNEL_API_KEY is present in the env and the chain has no kernel
 * entry, the kernel lane is auto-appended (config.ts does the same at
 * load; this covers bare/hand-built configs and the env fallback).
 */
export function normalizeBrowserConfig(
  input: unknown,
  fallbackEnv?: Record<string, string | undefined>
): NormalizedBrowserConfig {
  const record = asRecord(input) ?? {};
  const env =
    (asRecord(record.env) as Record<string, string | undefined> | undefined) ??
    fallbackEnv ??
    process.env;
  let browser = asRecord(record.browser);
  if (!browser && (Array.isArray(record.chain) || typeof record.chromiumPath === "string")) {
    browser = record;
  }
  if (!browser) {
    try {
      browser = {
        chain: parseBrowserChain(env.BLUD_BROWSER_CHAIN, env),
        chromiumPath: (env.BLUD_CHROMIUM_PATH ?? "").trim()
      };
    } catch {
      browser = {};
    }
  }
  const providers: NormalizedProvider[] = [];
  const chain = Array.isArray(browser.chain) ? browser.chain : [];
  chain.forEach((entry, index) => {
    const provider = normalizeProvider(entry, index, env);
    if (provider) providers.push(provider);
  });
  const hasKernelEntry = providers.some(
    (provider) => provider.kind === "kernel" || provider.name.toLowerCase() === "kernel"
  );
  const kernelKey = (env.KERNEL_API_KEY ?? "").trim();
  if (!hasKernelEntry && kernelKey !== "") {
    providers.push({
      name: "kernel",
      kind: "kernel",
      endpoint: "api",
      apiBaseUrl: KERNEL_API_BASE_URL,
      tokenEnv: "KERNEL_API_KEY",
      token: kernelKey,
      tokenParam: "token",
      chromiumPath: "",
      configured: true,
      index: providers.length
    });
  }
  const chromiumPath = strField(browser, "chromiumPath");
  if (chromiumPath !== "") {
    providers.push({
      name: "local-chromium",
      kind: "local",
      endpoint: "",
      apiBaseUrl: "",
      tokenEnv: "",
      token: "",
      tokenParam: "token",
      chromiumPath,
      configured: true,
      index: providers.length
    });
  }
  const maxSessionsRaw = Math.floor(numField(browser, "maxSessions", DEFAULT_MAX_SESSIONS));
  return {
    providers,
    idleMs: Math.floor(numField(browser, "idleMs", DEFAULT_IDLE_MS)),
    maxSessions: Math.max(1, maxSessionsRaw),
    memorySoftLimitMb: numField(browser, "memorySoftLimitMb", DEFAULT_MEMORY_SOFT_LIMIT_MB)
  };
}

/* ------------------------------------------------------------------ */
/* SSRF guards                                                         */
/* ------------------------------------------------------------------ */

const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.google",
  "instance-data",
  "instance-data-compute"
]);

/**
 * Synchronous host check for Fetch interception: true when a page
 * request must be refused. Covers localhost/*.localhost, *.local
 * (mDNS), *.internal and friends, cloud metadata names, and blocked
 * IP literals via isBlockedAddress (private, loopback, link-local
 * incl. 169.254.169.254, CGNAT 100.64.0.0/10, benchmarking
 * 198.18.0.0/15, documentation/reserved/multicast, and IPv6 forms —
 * ULA, link-local, mapped/compatible/NAT64/6to4 embeddings of the
 * above). Public hostnames pass here; their DNS
 * answers are the provider browser's business (rebinding residual).
 * Non-http(s)/ws(s) schemes are refused except page-internal ones.
 */
export function isBlockedBrowserRequestUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme === "about:" || scheme === "data:" || scheme === "blob:") return false;
  if (scheme !== "http:" && scheme !== "https:" && scheme !== "ws:" && scheme !== "wss:") {
    return true;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "") return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local")) return true;
  // Internal-only naming: *.internal (cloud/service discovery),
  // *.home.arpa (RFC 8375 home networks), *.intranet/*.corp/*.lan
  // (common split-horizon names that only resolve inside a network).
  if (
    host === "internal" || host.endsWith(".internal") ||
    host.endsWith(".home.arpa") || host.endsWith(".intranet") ||
    host.endsWith(".corp") || host.endsWith(".lan")
  ) return true;
  if (METADATA_HOSTS.has(host)) return true;
  if (isIP(host) !== 0) return isBlockedAddress(host);
  return false;
}

type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

/** Validate a navigation target; throws ToolError with a plain reason. */
export async function assertBrowserNavigationUrl(
  rawUrl: string,
  lookup?: LookupFn
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ToolError("browser_open: not a valid URL: " + rawUrl.slice(0, 200));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError("browser_open: only http and https URLs can be opened");
  }
  if (isBlockedBrowserRequestUrl(parsed.toString())) {
    throw new ToolError(
      "browser_open: refusing to open a non-public address: " + parsed.hostname
    );
  }
  try {
    await assertPublicHttpUrl(parsed, lookup ? { lookup } : {});
  } catch (error) {
    throw new ToolError(
      "browser_open: " + (error instanceof Error ? error.message : "URL refused")
    );
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* Eval guard                                                          */
/* ------------------------------------------------------------------ */

const EVAL_BLOCKED: { pattern: RegExp; what: string }[] = [
  { pattern: /\bdocument\s*\.\s*cookie\b/i, what: "document.cookie" },
  { pattern: /\blocalStorage\b/, what: "localStorage" },
  { pattern: /\bsessionStorage\b/, what: "sessionStorage" },
  { pattern: /\bindexedDB\b/i, what: "indexedDB" },
  { pattern: /\bfetch\s*\(/, what: "fetch()" },
  { pattern: /\bXMLHttpRequest\b/, what: "XMLHttpRequest" },
  { pattern: /\bWebSocket\b/, what: "WebSocket" },
  { pattern: /\beval\s*\(/, what: "eval()" },
  { pattern: /\bFunction\s*\(/, what: "Function()" },
  { pattern: /\bimportScripts\b/, what: "importScripts" },
  { pattern: /\bimport\s*\(/, what: "dynamic import()" },
  { pattern: /\bsendBeacon\b/, what: "navigator.sendBeacon" },
  { pattern: /\bconstructor\b/, what: "constructor access" },
  { pattern: /__proto__|\bprototype\b/, what: "prototype access" },
  { pattern: /\bglobalThis\b/, what: "globalThis" },
  { pattern: /\b(?:window|document|navigator|location)\s*\[/, what: "bracket access on window/document" },
  { pattern: /\[\s*["'`](?:cookie|localStorage|sessionStorage|indexedDB)["'`]\s*\]/, what: "bracket access to storage/cookies" },
  { pattern: /\bReflect\b|\bProxy\b/, what: "Reflect/Proxy" }
];

/**
 * Best-effort guard for browser_eval: the expression runs in the page,
 * so credential/storage exfiltration and network calls are refused by
 * pattern. LIMITS, plainly: this is a seatbelt, not a sandbox. The
 * expression executes with full page privileges; string concatenation
 * ("doc" + "ument"), computed property names built at runtime,
 * page-defined helpers, and any API not named above can evade these
 * regexes, and a hostile page can lie about everything eval returns.
 * The real protections are: sessions are never signed in as the user,
 * password/card typing is refused, every request (including popup/
 * worker sessions) is Fetch-intercepted against private addresses,
 * downloads are denied, and results are size-capped. Do not treat a
 * passing expression as proof of safety, and do not eval against a
 * page holding credentials you care about.
 */
export function assertSafeEvalExpression(expression: string): void {
  if (expression.trim() === "") throw new ToolError("browser_eval: expression must not be empty");
  if (expression.length > EVAL_MAX_CHARS) {
    throw new ToolError("browser_eval: expression must be " + EVAL_MAX_CHARS + " characters or fewer");
  }
  for (const { pattern, what } of EVAL_BLOCKED) {
    if (pattern.test(expression)) {
      throw new ToolError("browser_eval: refusing expression using " + what);
    }
  }
}

function truncateEvalResult(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "string") {
    return value.length > EVAL_RESULT_CAP
      ? { truncated: true, preview: value.slice(0, EVAL_RESULT_CAP) }
      : value;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  // Only objects/arrays reach here, and the value arrived as JSON
  // (CDP returnByValue, parsed from the socket frame), so stringify
  // cannot fail or yield undefined.
  const json = JSON.stringify(value);
  if (json.length > EVAL_RESULT_CAP) {
    return { truncated: true, preview: json.slice(0, EVAL_RESULT_CAP) };
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* CDP client (zero-dep, Node global WebSocket)                        */
/* ------------------------------------------------------------------ */

export interface BrowserWebSocketEvent {
  data?: unknown;
  code?: number;
  reason?: string;
  message?: string;
  error?: unknown;
}

export interface BrowserWebSocket {
  readyState?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: string,
    listener: (event: BrowserWebSocketEvent) => void,
    options?: { once?: boolean }
  ): void;
  removeEventListener?(type: string, listener: (event: BrowserWebSocketEvent) => void): void;
}

export type BrowserWebSocketFactory = (
  url: string
) => BrowserWebSocket | Promise<BrowserWebSocket>;

function defaultWebSocketFactory(url: string): BrowserWebSocket {
  const ctor = (globalThis as { WebSocket?: new (url: string) => BrowserWebSocket }).WebSocket;
  if (!ctor) {
    throw new BrowserConnectionError(
      "no global WebSocket in this Node runtime (need Node >= 22); cannot speak CDP"
    );
  }
  return new ctor(url);
}

interface PendingRequest {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type CdpEventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;

export class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly handlers = new Map<string, Set<CdpEventHandler>>();
  private closeHandlers = new Set<() => void>();
  closed = false;
  private closeReason = "connection closed";

  private constructor(
    private readonly ws: BrowserWebSocket,
    private readonly commandTimeoutMs: number
  ) {
    ws.addEventListener("message", (event) => this.onMessage(event.data));
    ws.addEventListener("close", (event) => {
      this.closeReason =
        "connection closed" + (event.code ? " (code " + event.code + ")" : "");
      this.markClosed();
    });
    ws.addEventListener("error", () => {
      // An error is normally followed by close; if it is not, pending
      // requests still have their own timeouts. Nothing to log here:
      // the error object can embed the connect URL (and its token).
    });
  }

  static async connect(
    url: string,
    factory: BrowserWebSocketFactory,
    timeoutMs: number,
    commandTimeoutMs: number
  ): Promise<CdpClient> {
    const ws = await factory(url);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* already gone */
        }
        reject(new BrowserConnectionError("timed out connecting to browser provider"));
      }, timeoutMs);
      timer.unref?.();
      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      const fail = (what: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new BrowserConnectionError(what));
      };
      // Node's WebSocket does not expose the HTTP status of a refused
      // upgrade (429 quota / 5xx provider trouble look identical), so
      // every connect failure is a failover signal for the chain.
      ws.addEventListener("error", () => fail("browser provider refused the connection"));
      ws.addEventListener("close", (event) =>
        fail(
          "browser provider closed the connection during setup" +
            (event.code ? " (code " + event.code + ")" : "")
        )
      );
    });
    return new CdpClient(ws, commandTimeoutMs);
  }

  on(method: string, handler: CdpEventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  onClose(handler: () => void): void {
    if (this.closed) handler();
    else this.closeHandlers.add(handler);
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs?: number
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new BrowserConnectionError(this.closeReason));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ToolError("browser command timed out: " + method));
      }, timeoutMs ?? this.commandTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new BrowserConnectionError("failed to send browser command: " + method));
      }
    });
  }

  private onMessage(data: unknown): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(typeof data === "string" ? data : String(data)) as Record<
        string,
        unknown
      >;
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      const error = asRecord(message.error);
      if (error) {
        const detail = typeof error.message === "string" ? error.message : "CDP error";
        pending.reject(new ToolError(pending.method + " failed: " + detail.slice(0, 300)));
      } else {
        pending.resolve(asRecord(message.result) ?? {});
      }
      return;
    }
    if (typeof message.method === "string") {
      const set = this.handlers.get(message.method);
      if (!set) return;
      const params = asRecord(message.params) ?? {};
      const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
      for (const handler of [...set]) {
        try {
          handler(params, sessionId);
        } catch {
          /* event handlers must never take the client down */
        }
      }
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BrowserConnectionError(this.closeReason));
    }
    this.pending.clear();
    for (const handler of [...this.closeHandlers]) {
      try {
        handler();
      } catch {
        /* ignore */
      }
    }
    this.closeHandlers.clear();
  }

  close(): void {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      /* already gone */
    }
    this.markClosed();
  }
}

/* ------------------------------------------------------------------ */
/* Local Chromium spawn                                                */
/* ------------------------------------------------------------------ */

export interface BrowserChildProcess {
  pid?: number;
  stderr: { on(event: "data", listener: (chunk: Buffer | string) => void): void } | null;
  kill(signal?: string): boolean;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

export type BrowserSpawnFn = (
  command: string,
  args: string[],
  options: { stdio: ["ignore", "ignore", "pipe"]; env: Record<string, string | undefined> }
) => BrowserChildProcess;

const defaultSpawn: BrowserSpawnFn = (command, args, options) =>
  nodeSpawn(command, args, options) as unknown as BrowserChildProcess;

interface LocalBrowser {
  endpoint: string;
  child: BrowserChildProcess;
  userDataDir: string;
}

/**
 * Environment for a locally spawned Chromium: an allowlist, never the
 * runtime's own environment. The browser renders untrusted pages; a
 * renderer escape or a --dump-dom style leak must not find
 * BLUD_API_KEY, model keys, SMTP passwords or provider tokens in its
 * environment. HOME/TMPDIR point at the throwaway profile dir.
 */
export function scrubbedChromiumEnv(
  env: Record<string, string | undefined>,
  userDataDir: string
): Record<string, string> {
  const out: Record<string, string> = {
    // Constructed, never inherited verbatim: a host PATH that omits
    // /usr/local/bin (service-manager minimal PATH) must not hide
    // node/npm/npx/corepack from anything the browser spawns.
    PATH: scrubbedPath(),
    HOME: userDataDir,
    TMPDIR: userDataDir
  };
  for (const name of ["LANG", "LC_ALL", "TZ", "DISPLAY", "XAUTHORITY", "FONTCONFIG_PATH"]) {
    const value = env[name];
    if (value) out[name] = value;
  }
  return out;
}

async function spawnLocalChromium(
  chromiumPath: string,
  spawnFn: BrowserSpawnFn,
  env: Record<string, string | undefined>,
  timeoutMs: number
): Promise<LocalBrowser> {
  const userDataDir = await mkdtemp(join(tmpdir(), "blud-browser-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--remote-debugging-port=0",
    "--user-data-dir=" + userDataDir
  ];
  // --no-sandbox weakens Chromium's isolation; only when the operator
  // explicitly opts in (some containers cannot run the sandbox).
  if (env.BLUD_CHROMIUM_NO_SANDBOX === "1") args.push("--no-sandbox");
  args.push("about:blank");
  let child: BrowserChildProcess;
  try {
    child = spawnFn(chromiumPath, args, { stdio: ["ignore", "ignore", "pipe"], env: scrubbedChromiumEnv(env, userDataDir) });
  } catch {
    await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    throw new BrowserConnectionError("failed to launch local Chromium at " + chromiumPath);
  }
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new BrowserConnectionError("local Chromium did not start in time"));
      }, timeoutMs);
      timer.unref?.();
      child.stderr?.on("data", (chunk) => {
        buffer += String(chunk);
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[1] as string);
        }
        if (buffer.length > 8192) buffer = buffer.slice(-4096);
      });
      child.on("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new BrowserConnectionError("failed to launch local Chromium at " + chromiumPath));
      });
      child.on("exit", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new BrowserConnectionError("local Chromium exited during startup"));
      });
    });
    return { endpoint, child, userDataDir };
  } catch (error) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Kernel API sessions (no static CDP endpoint)                        */
/* ------------------------------------------------------------------ */

/**
 * A Kernel browser session created via the API. `cdpUrl` is a
 * provider-issued, self-authenticating websocket URL: it is used for
 * the CDP connect only and never logged, put in status, or echoed in
 * errors (same posture as provider tokens). `id` is what DELETE
 * /browsers/:id needs; absent only if the API omitted it, in which
 * case closing the CDP connection is the only cleanup available.
 */
interface KernelBrowserSession {
  id?: string;
  cdpUrl: string;
}

const KERNEL_CDP_URL_FIELDS = [
  "cdp_ws_url",
  "cdpWsUrl",
  "cdpWsURL",
  "websocket_url",
  "websocketUrl",
  "websocketURL",
  "cdp_url",
  "cdpUrl",
  "ws_url",
  "wsUrl",
  "connect_url",
  "connectUrl"
];
const KERNEL_ID_FIELDS = [
  "id",
  "session_id",
  "sessionId",
  "sessionID",
  "browser_id",
  "browserId",
  "browserID"
];

/**
 * Defensive response-shape parsing: the create response's exact field
 * names are not pinned in this repo, so accept the plausible spellings
 * at the top level or one wrapper deep (data/session/browser/result).
 * Only the two fields we need are read; the rest of the body (live-view
 * URLs and the like) is discarded unread into errors/logs.
 */
function kernelField(payload: unknown, fields: string[]): string | undefined {
  const queue: Record<string, unknown>[] = [];
  const root = asRecord(payload);
  if (root) queue.push(root);
  for (let depth = 0; depth < 2 && queue.length > 0; depth += 1) {
    const level = queue.splice(0, queue.length);
    for (const record of level) {
      for (const field of fields) {
        const value = record[field];
        if (typeof value === "string" && value.trim() !== "") return value.trim();
        if (typeof value === "number" && Number.isFinite(value)) return String(value);
      }
    }
    for (const record of level) {
      for (const wrapper of ["data", "session", "browser", "result"]) {
        const nested = asRecord(record[wrapper]);
        if (nested) queue.push(nested);
      }
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Page-side scripts (Runtime.evaluate payloads)                       */
/* ------------------------------------------------------------------ */

export interface BrowserSnapshotElement {
  ref: string;
  tag: string;
  type?: string;
  label: string;
  href?: string;
  placeholder?: string;
  password?: boolean;
  disabled?: boolean;
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  text: string;
  elements: BrowserSnapshotElement[];
}

const SNAPSHOT_EXPRESSION = `/*__bludSnapshot*/ (() => {
  const cap = ${SNAPSHOT_ELEMENT_CAP};
  document.querySelectorAll("[data-blud-ref]").forEach((el) => el.removeAttribute("data-blud-ref"));
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  };
  const clean = (value, max) => String(value || "").replace(/\\s+/g, " ").trim().slice(0, max);
  const labelFor = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria, 200);
    if (el.id) {
      const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (label) return clean(label.innerText, 200);
    }
    const wrapping = el.closest("label");
    if (wrapping) return clean(wrapping.innerText, 200);
    const inputType = (el.getAttribute("type") || "").toLowerCase();
    const buttonValue = inputType === "submit" || inputType === "button" || inputType === "reset" ? el.value : "";
    return clean(el.innerText || buttonValue || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || "", 200);
  };
  const selector = "a[href], button, input, select, textarea, [role=button], [role=link], [contenteditable=true]";
  const elements = [];
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= cap) break;
    if (!visible(el)) continue;
    const ref = "e" + (elements.length + 1);
    el.setAttribute("data-blud-ref", ref);
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    const item = { ref, tag, label: labelFor(el) };
    if (type) item.type = type;
    if (tag === "a" && el.href) item.href = String(el.href).slice(0, 500);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) item.placeholder = clean(placeholder, 200);
    const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (type === "password" || autocomplete === "current-password" || autocomplete === "new-password") item.password = true;
    if (el.disabled) item.disabled = true;
    elements.push(item);
  }
  const text = document.body ? String(document.body.innerText || "") : "";
  return {
    url: location.href,
    title: document.title || "",
    text: text.slice(0, ${SNAPSHOT_TEXT_CAP}),
    elements
  };
})()`;

function inspectExpression(ref: string): string {
  return `/*__bludInspect*/ (() => {
    const el = document.querySelector('[data-blud-ref="' + ${JSON.stringify(ref)} + '"]');
    if (!el) return { found: false };
    return {
      found: true,
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute("type") || "").toLowerCase(),
      autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase(),
      name: el.getAttribute("name") || "",
      id: el.id || "",
      placeholder: el.getAttribute("placeholder") || "",
      ariaLabel: el.getAttribute("aria-label") || "",
      contentEditable: el.isContentEditable === true,
      disabled: el.disabled === true,
      readOnly: el.readOnly === true
    };
  })()`;
}

function clickExpression(ref: string): string {
  return `/*__bludClick*/ (() => {
    const el = document.querySelector('[data-blud-ref="' + ${JSON.stringify(ref)} + '"]');
    if (!el) return { found: false };
    el.scrollIntoView({ block: "center", inline: "center" });
    if (typeof el.focus === "function") el.focus();
    el.click();
    return {
      found: true,
      tag: el.tagName.toLowerCase(),
      label: String(el.innerText || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 200),
      href: el.href ? String(el.href).slice(0, 500) : undefined
    };
  })()`;
}

function typeExpression(ref: string, text: string): string {
  return `/*__bludType*/ (() => {
    const el = document.querySelector('[data-blud-ref="' + ${JSON.stringify(ref)} + '"]');
    if (!el) return { found: false };
    const value = ${JSON.stringify(text)};
    el.scrollIntoView({ block: "center", inline: "center" });
    if (typeof el.focus === "function") el.focus();
    if (el.tagName === "SELECT") {
      const option = [...el.options].find((o) => o.value === value || o.text.trim() === value);
      if (!option) return { found: true, ok: false, reason: "no matching option" };
      el.value = option.value;
    } else if (el.isContentEditable) {
      el.textContent = value;
    } else {
      // Native setter so framework-controlled inputs (React etc.) see
      // the change instead of reverting a plain el.value assignment.
      let proto = Object.getPrototypeOf(el);
      let setter;
      while (proto && !setter) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
        if (descriptor && descriptor.set) setter = descriptor.set;
        proto = Object.getPrototypeOf(proto);
      }
      if (setter) setter.call(el, value); else el.value = value;
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { found: true, ok: true, tag: el.tagName.toLowerCase(), valueLength: value.length };
  })()`;
}

function normalizeSnapshot(raw: unknown): BrowserSnapshot {
  const record = asRecord(raw) ?? {};
  const elementsRaw = Array.isArray(record.elements) ? record.elements : [];
  const elements: BrowserSnapshotElement[] = [];
  for (const entry of elementsRaw.slice(0, SNAPSHOT_ELEMENT_CAP)) {
    const item = asRecord(entry);
    if (!item || typeof item.ref !== "string") continue;
    const element: BrowserSnapshotElement = {
      ref: item.ref,
      tag: typeof item.tag === "string" ? item.tag.slice(0, 32) : "",
      label: typeof item.label === "string" ? item.label.slice(0, 200) : ""
    };
    if (typeof item.type === "string" && item.type) element.type = item.type.slice(0, 32);
    if (typeof item.href === "string" && item.href) element.href = item.href.slice(0, 500);
    if (typeof item.placeholder === "string" && item.placeholder) {
      element.placeholder = item.placeholder.slice(0, 200);
    }
    if (item.password === true) element.password = true;
    if (item.disabled === true) element.disabled = true;
    elements.push(element);
  }
  return {
    url: typeof record.url === "string" ? record.url.slice(0, 2000) : "",
    title: typeof record.title === "string" ? record.title.slice(0, 500) : "",
    text: typeof record.text === "string" ? record.text.slice(0, SNAPSHOT_TEXT_CAP) : "",
    elements
  };
}

/* ------------------------------------------------------------------ */
/* Session                                                             */
/* ------------------------------------------------------------------ */

interface ProviderState {
  uses: number;
  failures: number;
  consecutiveFailures: number;
  cooldownUntil: number;
  lastFailureAt: number;
  lastFailure?: string;
}

export interface BrowserManagerOptions {
  config?: unknown;
  webSocketFactory?: BrowserWebSocketFactory;
  spawnFn?: BrowserSpawnFn;
  /** Kernel API calls (session create/delete); injectable for tests. */
  fetchFn?: typeof fetch;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Process RSS in MB; injectable for the memory-guard tests. */
  rssMb?: () => number;
  /** DNS seam forwarded to assertPublicHttpUrl (tests). */
  lookup?: LookupFn;
  env?: Record<string, string | undefined>;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  loadTimeoutMs?: number;
}

const BLOCKED_URL_PATTERNS = [
  "*://localhost/*", "*://*.localhost/*", "*://*.local/*",
  "*://*.internal/*", "*://*.home.arpa/*", "*://*.intranet/*", "*://*.corp/*", "*://*.lan/*",
  "*://metadata/*", "*://metadata.google.internal/*", "*://instance-data/*",
  "*://127.*", "*://10.*", "*://192.168.*", "*://169.254.*", "*://0.*",
  ...Array.from({ length: 16 }, (_unused, index) => "*://172." + (16 + index) + ".*"),
  // CGNAT 100.64.0.0/10 and benchmarking 198.18.0.0/15.
  ...Array.from({ length: 64 }, (_unused, index) => "*://100." + (64 + index) + ".*"),
  "*://198.18.*", "*://198.19.*",
  // IPv6 literals (best-effort globs; Fetch interception with
  // isBlockedAddress is the authoritative check).
  "*://[::1]*", "*://[::]*", "*://[fe8*", "*://[fe9*", "*://[fea*", "*://[feb*",
  "*://[fc*", "*://[fd*", "*://[ff*", "*://[::ffff:*", "*://[64:ff9b:*", "*://[2001:db8:*"
];

const PASSWORD_REFUSAL =
  "refusing to type into a password field: ask the user to sign in themselves " +
  "(in their own browser, or by completing this step manually); never ask them to " +
  "paste a password, one-time code, or card number into chat";
const CARD_REFUSAL =
  "refusing to type into a payment-card field: ask the user to complete payment " +
  "themselves; never ask them to paste card details into chat";

class BrowserSession {
  lastUsedAt: number;
  readonly createdAt: number;
  idleTimer: unknown;
  closed = false;
  /** Last known page identity, for honest preview fallbacks. */
  lastUrl = "";
  lastTitle = "";
  /** Auto-attached child sessions (popups, workers, iframes). */
  readonly childSessionIds = new Set<string>();
  /** Latest live screencast frame (CDP Page.screencastFrame). */
  liveFrame: { image: string; seq: number; capturedAt: number } | undefined;
  private screencastState: "off" | "starting" | "on" | "failed" = "off";
  private screencastFailedAt = 0;
  private screencastOff: (() => void) | undefined;
  private lastPreviewAt = 0;

  constructor(
    readonly scope: string,
    readonly provider: NormalizedProvider,
    readonly client: CdpClient,
    readonly sessionId: string | undefined,
    readonly targetId: string | undefined,
    private readonly local: LocalBrowser | undefined,
    private readonly manager: BrowserManager,
    /**
     * Provider-side session teardown (Kernel DELETE /browsers/:id).
     * Run exactly once by close(), whichever path closes the session:
     * browser_close, idle timer/sweep, shutdown closeAll, a dropped
     * CDP connection, or a failed open that discards the session.
     */
    private readonly remoteCleanup?: () => Promise<void>
  ) {
    this.createdAt = manager.now();
    this.lastUsedAt = this.createdAt;
  }

  touch(): void {
    this.lastUsedAt = this.manager.now();
    this.manager.armIdleTimer(this);
  }

  private async evaluateRaw(
    expression: string,
    timeoutMs?: number
  ): Promise<Record<string, unknown>> {
    const response = await this.client.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      this.sessionId,
      timeoutMs
    );
    const exception = asRecord(response.exceptionDetails);
    if (exception) {
      const detail =
        (asRecord(exception.exception)?.description as string | undefined) ??
        (exception.text as string | undefined) ??
        "page evaluation failed";
      throw new ToolError("browser: " + String(detail).split("\n")[0]?.slice(0, 300));
    }
    return asRecord(response.result) ?? {};
  }

  async navigate(url: URL): Promise<BrowserSnapshot> {
    this.touch();
    let loadResolve: (() => void) | undefined;
    const loaded = new Promise<void>((resolve) => {
      loadResolve = resolve;
    });
    const off = this.client.on("Page.loadEventFired", (_params, eventSessionId) => {
      if (this.sessionId && eventSessionId && eventSessionId !== this.sessionId) return;
      loadResolve?.();
    });
    try {
      const result = await this.client.send(
        "Page.navigate",
        { url: url.toString() },
        this.sessionId
      );
      if (typeof result.errorText === "string" && result.errorText !== "") {
        throw new ToolError(
          "browser_open: navigation failed: " + result.errorText.slice(0, 200)
        );
      }
      // A page that never fires load (long-polling, hung subresource)
      // should still snapshot what rendered; timeout is not failure.
      await Promise.race([loaded, this.manager.sleep(this.manager.loadTimeoutMs)]);
    } finally {
      off();
    }
    return this.snapshot();
  }

  async snapshot(): Promise<BrowserSnapshot> {
    this.touch();
    const result = await this.evaluateRaw(SNAPSHOT_EXPRESSION);
    const snapshot = normalizeSnapshot(result.value);
    if (snapshot.url) this.lastUrl = snapshot.url;
    if (snapshot.title) this.lastTitle = snapshot.title;
    return snapshot;
  }

  /**
   * Wait for the page to actually paint. Remote headless lanes can
   * answer Runtime.evaluate (snapshot text correct) before any frame
   * is composited, so an immediate captureScreenshot returns a valid
   * all-white PNG. Double-rAF after bringToFront forces presentation;
   * bounded so a hung page cannot wedge the capture.
   */
  private async settleForCapture(): Promise<void> {
    await this.client
      .send("Page.bringToFront", {}, this.sessionId, 3_000)
      .catch(() => undefined);
    await Promise.race([
      this.evaluateRaw(
        "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))",
        2_000
      ).catch(() => undefined),
      this.manager.sleep(600)
    ]);
  }

  private async snapshotAfterAction(): Promise<BrowserSnapshot | undefined> {
    await this.manager.sleep(350);
    try {
      return await this.snapshot();
    } catch {
      // Mid-navigation evaluate can fail; one retry after a beat.
      await this.manager.sleep(650);
      try {
        return await this.snapshot();
      } catch {
        return undefined;
      }
    }
  }

  async click(ref: string): Promise<Record<string, unknown>> {
    this.touch();
    const result = await this.evaluateRaw(clickExpression(ref));
    const value = asRecord(result.value) ?? {};
    if (value.found !== true) {
      throw new ToolError(
        "browser_click: element " + ref + " not found (refs go stale after navigation; " +
          "call browser_snapshot again)"
      );
    }
    const snapshot = await this.snapshotAfterAction();
    return {
      clicked: true,
      ref,
      tag: value.tag,
      label: value.label,
      ...(typeof value.href === "string" ? { href: value.href } : {}),
      provider: this.provider.name,
      ...(snapshot ? { snapshot } : { note: "page still loading; call browser_snapshot" })
    };
  }

  async type(ref: string, text: string, submit: boolean): Promise<Record<string, unknown>> {
    this.touch();
    const inspected = asRecord((await this.evaluateRaw(inspectExpression(ref))).value) ?? {};
    if (inspected.found !== true) {
      throw new ToolError(
        "browser_type: element " + ref + " not found (refs go stale after navigation; " +
          "call browser_snapshot again)"
      );
    }
    const type = String(inspected.type ?? "").toLowerCase();
    const autocomplete = String(inspected.autocomplete ?? "").toLowerCase();
    if (type === "password" || autocomplete === "current-password" || autocomplete === "new-password") {
      throw new ToolError("browser_type: " + PASSWORD_REFUSAL);
    }
    const identity = [autocomplete, inspected.name, inspected.id, inspected.placeholder, inspected.ariaLabel]
      .map((part) => String(part ?? "").toLowerCase())
      .join(" ");
    if (
      autocomplete.startsWith("cc-") ||
      /\b(cvv|cvc|cid|card[-_ ]?number|cc[-_ ]?number|credit[-_ ]?card|debit[-_ ]?card)\b/.test(identity)
    ) {
      throw new ToolError("browser_type: " + CARD_REFUSAL);
    }
    if (inspected.disabled === true || inspected.readOnly === true) {
      throw new ToolError("browser_type: element " + ref + " is disabled or read-only");
    }
    const tag = String(inspected.tag ?? "");
    const TEXT_INPUT_TYPES = new Set([
      "", "text", "search", "email", "url", "tel", "number",
      "date", "time", "datetime-local", "month", "week"
    ]);
    if (tag === "input" && !TEXT_INPUT_TYPES.has(type)) {
      throw new ToolError(
        "browser_type: element " + ref + " is a " + type +
          " input, not a text field (use browser_click for buttons/checkboxes; file uploads are not supported)"
      );
    }
    if (tag !== "input" && tag !== "textarea" && tag !== "select" && inspected.contentEditable !== true) {
      throw new ToolError("browser_type: element " + ref + " is a <" + tag + ">, not a text field");
    }
    const result = asRecord((await this.evaluateRaw(typeExpression(ref, text))).value) ?? {};
    if (result.found !== true) {
      throw new ToolError("browser_type: element " + ref + " disappeared; call browser_snapshot again");
    }
    if (result.ok !== true) {
      throw new ToolError(
        "browser_type: could not set value (" + String(result.reason ?? "unknown") + ")"
      );
    }
    if (submit) {
      const enter = {
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13
      };
      await this.client.send(
        "Input.dispatchKeyEvent",
        { type: "keyDown", ...enter },
        this.sessionId
      );
      await this.client.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter }, this.sessionId);
    }
    const snapshot = await this.snapshotAfterAction();
    return {
      typed: true,
      ref,
      submitted: submit,
      provider: this.provider.name,
      ...(snapshot ? { snapshot } : { note: "page still loading; call browser_snapshot" })
    };
  }

  /**
   * Truly live preview: CDP screencast pushes a JPEG frame on every
   * paint, so the card shows the page as it moves instead of a
   * seconds-old polled screenshot. Best-effort — lanes that refuse
   * screencast fall back to captureScreenshot in preview().
   */
  async ensureScreencast(): Promise<void> {
    this.lastPreviewAt = this.manager.now();
    if (this.closed || this.screencastState === "on" || this.screencastState === "starting") return;
    if (this.screencastState === "failed" && this.manager.now() - this.screencastFailedAt < 30_000) return;
    this.screencastState = "starting";
    if (!this.screencastOff) {
      this.screencastOff = this.client.on("Page.screencastFrame", (params, eventSessionId) => {
        if (this.sessionId && eventSessionId && eventSessionId !== this.sessionId) return;
        const sessionId = typeof params.sessionId === "number" ? params.sessionId : undefined;
        if (sessionId !== undefined) {
          void this.client.send("Page.screencastFrameAck", { sessionId }, this.sessionId, 3_000).catch(() => undefined);
        }
        const data = typeof params.data === "string" ? params.data : "";
        // JPEG magic + sane cap; anything else is not a frame.
        if (!data.startsWith("/9j/") || data.length > 900_000) return;
        this.liveFrame = {
          image: "data:image/jpeg;base64," + data,
          seq: (this.liveFrame?.seq ?? 0) + 1,
          capturedAt: this.manager.now()
        };
        // Nobody watching: stop streaming instead of burning lane
        // bandwidth; the next preview poll restarts it.
        if (this.manager.now() - this.lastPreviewAt > 15_000) void this.stopScreencast();
      });
    }
    try {
      await this.client.send("Page.bringToFront", {}, this.sessionId, 3_000).catch(() => undefined);
      await this.client.send("Page.startScreencast", {
        format: "jpeg", quality: 55, maxWidth: 960, maxHeight: 600, everyNthFrame: 1
      }, this.sessionId, 5_000);
      this.screencastState = "on";
    } catch {
      this.screencastState = "failed";
      this.screencastFailedAt = this.manager.now();
    }
  }

  async stopScreencast(): Promise<void> {
    if (this.screencastState !== "on" && this.screencastState !== "starting") return;
    this.screencastState = "off";
    if (!this.client.closed) {
      await this.client.send("Page.stopScreencast", {}, this.sessionId, 3_000).catch(() => undefined);
    }
  }

  async screenshot(
    options: { preview?: boolean } = {}
  ): Promise<{ data: Buffer; bytes: number }> {
    this.touch();
    let lastReason = "provider returned no image data";
    // Two attempts: a blank first frame usually means the surface was
    // not presented yet; settle and recapture before giving up.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await this.settleForCapture();
      const result = await this.client.send(
        "Page.captureScreenshot",
        {
          format: "png",
          captureBeyondViewport: false,
          // fromSurface captures the composited page; without it some
          // remote lanes return a blank white frame.
          fromSurface: true,
          ...(options.preview
            ? { clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.5 } }
            : {})
        },
        this.sessionId
      );
      const base64 = typeof result.data === "string" ? result.data : "";
      if (base64 === "") {
        lastReason = "provider returned no image data";
        continue;
      }
      // Reject on encoded size before decoding a huge payload into RAM
      // (512MB instance; screenshots must stay a rounding error).
      if (base64.length > Math.ceil(SCREENSHOT_MAX_BYTES / 3) * 4 + 4) {
        throw new ToolError("browser_screenshot: image exceeds the 5MB cap; not saved");
      }
      const data = Buffer.from(base64, "base64");
      if (data.length > SCREENSHOT_MAX_BYTES) {
        throw new ToolError("browser_screenshot: image exceeds the 5MB cap; not saved");
      }
      const valid = validateScreenshotPng(data);
      if (valid.ok) return { data, bytes: data.length };
      lastReason = valid.reason;
    }
    throw new ToolError("browser_screenshot: " + lastReason);
  }

  async evaluate(expression: string): Promise<unknown> {
    this.touch();
    assertSafeEvalExpression(expression);
    const result = await this.evaluateRaw(
      "(() => { return (" + expression + "); })()",
      5_000
    );
    if (result.subtype === "error" || result.type === "undefined") {
      return result.type === "undefined" ? null : truncateEvalResult(result.description);
    }
    return truncateEvalResult(result.value);
  }

  private closePromise: Promise<void> | undefined;
  private cleanupPromise: Promise<void> | undefined;

  /** Idempotent: concurrent/repeat closes share the one teardown. */
  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.doClose();
    return this.closePromise;
  }

  private runRemoteCleanup(): Promise<void> {
    if (!this.cleanupPromise) {
      // Best effort by contract: a failed DELETE must not wedge close
      // (the provider session expires on its own); the callback itself
      // already swallows and bounds its errors.
      this.cleanupPromise = (this.remoteCleanup?.() ?? Promise.resolve()).catch(
        () => undefined
      );
    }
    return this.cleanupPromise;
  }

  private async doClose(): Promise<void> {
    if (this.closed) {
      await this.runRemoteCleanup();
      return;
    }
    this.closed = true;
    this.screencastOff?.();
    this.screencastOff = undefined;
    if (this.idleTimer !== undefined) {
      this.manager.clearIdleTimer(this);
    }
    if (!this.client.closed) {
      if (this.targetId) {
        await this.client
          .send("Target.closeTarget", { targetId: this.targetId }, undefined, 3_000)
          .catch(() => undefined);
      }
      this.client.close();
    }
    if (this.local) {
      try {
        this.local.child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      await rm(this.local.userDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
    await this.runRemoteCleanup();
  }
}

/* ------------------------------------------------------------------ */
/* Manager: provider chain, sessions, caps                             */
/* ------------------------------------------------------------------ */

export class BrowserManager {
  private config: NormalizedBrowserConfig;
  private readonly sessions = new Map<string, BrowserSession>();
  /** Last validated preview frame per scope; survives session close
   * so a finished card keeps its picture instead of going blank. */
  private readonly lastFrames = new Map<string, BrowserPreview>();
  /** One in-flight fallback capture per scope; overlapping polls share it. */
  private readonly previewInFlight = new Map<string, Promise<BrowserPreview | null>>();
  private readonly providerState = new Map<string, ProviderState>();
  private cursor = 0;
  private readonly webSocketFactory: BrowserWebSocketFactory;
  private readonly spawnFn: BrowserSpawnFn;
  private readonly fetchFn: typeof fetch;
  readonly now: () => number;
  private readonly setTimeoutFn: (callback: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  readonly sleep: (ms: number) => Promise<void>;
  private readonly rssMb: () => number;
  private readonly lookup?: LookupFn;
  private readonly env: Record<string, string | undefined>;
  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  readonly loadTimeoutMs: number;

  constructor(options: BrowserManagerOptions = {}) {
    this.config = normalizeBrowserConfig(options.config, options.env ?? process.env);
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.spawnFn = options.spawnFn ?? defaultSpawn;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.setTimeoutFn =
      options.setTimeoutFn ??
      ((callback, ms) => {
        const timer = setTimeout(callback, ms);
        timer.unref?.();
        return timer;
      });
    this.clearTimeoutFn =
      options.clearTimeoutFn ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.rssMb = options.rssMb ?? (() => process.memoryUsage().rss / (1024 * 1024));
    this.lookup = options.lookup;
    this.env = options.env ?? process.env;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.loadTimeoutMs = options.loadTimeoutMs ?? 15_000;
  }

  /** Re-read config (per tool call) without losing sessions/cooldowns. */
  configure(config: unknown): void {
    this.config = normalizeBrowserConfig(config, this.env);
  }

  private stateFor(provider: NormalizedProvider): ProviderState {
    // tokenEnv/kind included: two kernel|api lanes under different
    // keys (or a legacy kernel|wss lane) are distinct quotas and must
    // not share one cooldown.
    const key =
      provider.name + "\n" + provider.kind + "\n" + provider.endpoint + "\n" +
      provider.tokenEnv + "\n" + provider.chromiumPath;
    let state = this.providerState.get(key);
    if (!state) {
      state = { uses: 0, failures: 0, consecutiveFailures: 0, cooldownUntil: 0, lastFailureAt: 0 };
      this.providerState.set(key, state);
    }
    return state;
  }

  status(): BrowserStatus {
    const now = this.now();
    const providers = this.config.providers.map((provider) => {
      const state = this.stateFor(provider);
      let sessions = 0;
      for (const session of this.sessions.values()) {
        const owner = session.provider;
        if (
          owner.name === provider.name &&
          owner.kind === provider.kind &&
          owner.endpoint === provider.endpoint &&
          owner.tokenEnv === provider.tokenEnv &&
          !session.closed
        ) {
          sessions += 1;
        }
      }
      return {
        name: provider.name,
        kind: provider.kind,
        configured: provider.configured,
        cooldownRemainingMs: Math.max(0, state.cooldownUntil - now),
        sessions,
        uses: state.uses,
        failures: state.failures,
        ...(state.lastFailure
          ? {
              lastFailure: state.lastFailure,
              ...(state.lastFailureAt > 0
                ? { lastFailureAt: new Date(state.lastFailureAt).toISOString() }
                : {})
            }
          : {})
      };
    });
    return {
      configured: providers.some((provider) => provider.configured),
      providers,
      sessions: [...this.sessions.values()].filter((session) => !session.closed).length,
      maxSessions: this.config.maxSessions,
      idleMs: this.config.idleMs,
      jail: jailHealth()
    };
  }

  armIdleTimer(session: BrowserSession): void {
    this.clearIdleTimer(session);
    if (this.config.idleMs <= 0) return;
    session.idleTimer = this.setTimeoutFn(() => {
      void this.closeSession(session.scope, session);
    }, this.config.idleMs);
  }

  clearIdleTimer(session: BrowserSession): void {
    if (session.idleTimer !== undefined) {
      this.clearTimeoutFn(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  /**
   * Per-account (scope) FIFO mutex around every session operation.
   * Parallel delegate turns for one account share that account's one
   * browser session; without this their open/click/type/snapshot ops
   * interleave on the same page (a click landing after another turn
   * navigated away, refs resolved against the wrong page). Different
   * scopes have independent queues and run in parallel. A failed op
   * rejects its own caller only; the queue behind it still runs.
   * Internal helpers (doOpen/doCloseSession) assume the lock is held
   * and must never re-enter it.
   */
  private readonly scopeQueues = new Map<string, Promise<unknown>>();

  private withScopeLock<T>(scope: string, run: () => Promise<T>): Promise<T> {
    const previous = this.scopeQueues.get(scope) ?? Promise.resolve();
    const result = previous.then(run, run);
    const tail = result.catch(() => undefined);
    this.scopeQueues.set(scope, tail);
    void tail.then(() => {
      if (this.scopeQueues.get(scope) === tail) this.scopeQueues.delete(scope);
    });
    return result;
  }

  /** Close sessions idle past the limit (timer backstop; testable). */
  async sweepIdle(): Promise<number> {
    if (this.config.idleMs <= 0) return 0;
    const cutoff = this.now() - this.config.idleMs;
    let closed = 0;
    for (const session of [...this.sessions.values()]) {
      if (session.lastUsedAt > cutoff) continue;
      // Queue behind any in-flight op for the scope, then re-check:
      // an op that ran while this sweep waited counts as use.
      await this.withScopeLock(session.scope, async () => {
        if (session.lastUsedAt <= cutoff && (await this.doCloseSession(session.scope, session))) {
          closed += 1;
        }
      });
    }
    return closed;
  }

  private existing(scope: string): BrowserSession | undefined {
    // A mapped session is always live: every close path removes the
    // map entry before (or synchronously with) marking the session
    // or its client closed — doCloseSession/closeAll delete first,
    // and the client's onClose handler (registered before the
    // session enters the map) deletes on a dropped connection.
    return this.sessions.get(scope);
  }

  private requireSession(scope: string): BrowserSession {
    const session = this.existing(scope);
    if (!session) {
      throw new ToolError("no browser session is open; call browser_open with a URL first");
    }
    return session;
  }

  /**
   * Kernel lane connect step 1: POST /browsers with the API key as a
   * Bearer token; the response carries the session id and the CDP
   * websocket URL for that session. Errors are generic by design —
   * status only, never the response body or the underlying fetch
   * error, either of which could echo the key or a session URL. A
   * created-but-unusable session (no/invalid CDP URL) is deleted
   * before failing over, so a bad response cannot leak paid sessions.
   */
  private async createKernelSession(
    provider: NormalizedProvider
  ): Promise<KernelBrowserSession> {
    let response: Response;
    try {
      response = await this.fetchFn(provider.apiBaseUrl + "/browsers", {
        method: "POST",
        headers: {
          authorization: "Bearer " + provider.token,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: "{}",
        signal: AbortSignal.timeout(Math.max(1_000, this.connectTimeoutMs))
      });
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new BrowserConnectionError(
        timedOut
          ? "Kernel session creation timed out"
          : "Kernel session creation failed (network error)"
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new BrowserConnectionError(
        "Kernel session creation failed (HTTP " + response.status + ")"
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await response.text()) as unknown;
    } catch {
      throw new BrowserConnectionError("Kernel session creation returned an invalid response");
    }
    const id = kernelField(payload, KERNEL_ID_FIELDS);
    const cdpUrl = kernelField(payload, KERNEL_CDP_URL_FIELDS);
    let cdpOk = false;
    if (cdpUrl !== undefined) {
      try {
        const parsed = new URL(cdpUrl);
        cdpOk =
          !parsed.username &&
          !parsed.password &&
          (parsed.protocol === "wss:" ||
            (parsed.protocol === "ws:" && isLoopbackHost(parsed.hostname)));
      } catch {
        cdpOk = false;
      }
    }
    if (!cdpOk || cdpUrl === undefined) {
      if (id !== undefined) await this.deleteKernelSession(provider, id);
      throw new BrowserConnectionError(
        "Kernel session creation did not return a usable CDP websocket URL"
      );
    }
    return { ...(id !== undefined ? { id } : {}), cdpUrl };
  }

  /**
   * Kernel lane teardown: DELETE /browsers/:id. Best effort and
   * bounded — every failure (already gone, 5xx, network, timeout) is
   * swallowed so close/idle/shutdown never wedge on the provider; an
   * undeleted session expires provider-side. The key rides the
   * Authorization header only.
   */
  private async deleteKernelSession(
    provider: NormalizedProvider,
    id: string
  ): Promise<void> {
    try {
      const response = await this.fetchFn(
        provider.apiBaseUrl + "/browsers/" + encodeURIComponent(id),
        {
          method: "DELETE",
          headers: {
            authorization: "Bearer " + provider.token,
            accept: "application/json"
          },
          signal: AbortSignal.timeout(Math.max(1_000, Math.min(this.connectTimeoutMs, 10_000)))
        }
      );
      await response.body?.cancel().catch(() => undefined);
    } catch {
      /* best effort: see above */
    }
  }

  private async connectProvider(
    provider: NormalizedProvider,
    scope: string
  ): Promise<BrowserSession> {
    let local: LocalBrowser | undefined;
    let kernel: KernelBrowserSession | undefined;
    let endpoint = provider.endpoint;
    if (provider.kind === "local") {
      local = await spawnLocalChromium(
        provider.chromiumPath,
        this.spawnFn,
        this.env,
        this.connectTimeoutMs
      );
      endpoint = local.endpoint;
    } else if (provider.kind === "kernel") {
      // No static endpoint and no token on the CDP URL: create the
      // session via the API and drive the websocket it returns. A
      // creation failure throws here and the chain fails over with
      // the usual cooldown; a created session is deleted on every
      // exit path below (setup failure, close, idle, shutdown, drop).
      kernel = await this.createKernelSession(provider);
      endpoint = kernel.cdpUrl;
    } else if (provider.token !== "") {
      const url = new URL(endpoint);
      url.searchParams.set(provider.tokenParam, provider.token);
      endpoint = url.toString();
    }
    const kernelId = kernel?.id;
    let client: CdpClient | undefined;
    let session: BrowserSession | undefined;
    try {
      client = await CdpClient.connect(
        endpoint,
        this.webSocketFactory,
        this.connectTimeoutMs,
        this.commandTimeoutMs
      );
      const pageLevel = new URL(endpoint).pathname.includes("/devtools/page/");
      let sessionId: string | undefined;
      let targetId: string | undefined;
      if (!pageLevel) {
        const created = await client.send("Target.createTarget", { url: "about:blank" });
        targetId = typeof created.targetId === "string" ? created.targetId : undefined;
        if (!targetId) throw new BrowserConnectionError("provider did not create a page target");
        const attached = await client.send("Target.attachToTarget", {
          targetId,
          flatten: true
        });
        sessionId = typeof attached.sessionId === "string" ? attached.sessionId : undefined;
        if (!sessionId) throw new BrowserConnectionError("provider did not attach to the page");
        // Downloads: deny outright (best effort; some providers reject
        // browser-level commands). Files the user needs come back via
        // screenshot/artifacts, not page-triggered downloads.
        await client
          .send("Browser.setDownloadBehavior", { behavior: "deny" }, undefined, 5_000)
          .catch(() => undefined);
      }
      session = new BrowserSession(
        scope,
        provider,
        client,
        sessionId,
        targetId,
        local,
        this,
        kernelId !== undefined
          ? () => this.deleteKernelSession(provider, kernelId)
          : undefined
      );
      const activeSession = session;
      this.wireSessionEvents(activeSession);
      await client.send("Page.enable", {}, sessionId);
      await client.send("Runtime.enable", {}, sessionId);
      await client.send("Network.enable", {}, sessionId).catch(() => undefined);
      // Belt-and-braces for request types Fetch interception misses
      // (websockets): block private-host URL patterns at network level.
      await client
        .send("Network.setBlockedURLs", { urls: BLOCKED_URL_PATTERNS }, sessionId, 5_000)
        .catch(() => undefined);
      await client.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
        sessionId
      );
      // Intercept EVERY session, not just the main page: popups,
      // dedicated/shared/service workers and cross-process iframes
      // get their own CDP sessions, and without auto-attach their
      // requests bypass Fetch interception entirely (a popup to
      // 169.254.169.254 would sail through). waitForDebuggerOnStart
      // pauses each new target until wireSessionEvents has enabled
      // Fetch interception on it and released it. Browser-level
      // (popups) and page-level (workers/iframes); page-level
      // endpoints only get the latter. Best effort: a provider that
      // rejects setAutoAttach still gets main-page interception.
      const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
      if (!pageLevel) {
        await client.send("Target.setAutoAttach", autoAttach, undefined, 5_000).catch(() => undefined);
      }
      await client.send("Target.setAutoAttach", autoAttach, sessionId, 5_000).catch(() => undefined);
      await client
        .send(
          "Emulation.setDeviceMetricsOverride",
          { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
          sessionId,
          5_000
        )
        .catch(() => undefined);
      client.onClose(() => {
        if (this.sessions.get(scope) === activeSession) this.sessions.delete(scope);
        // A dropped CDP connection still owes provider-side teardown
        // (Kernel DELETE); close() is idempotent, so the explicit
        // close paths racing this share the one cleanup.
        void activeSession.close().catch(() => undefined);
      });
      activeSession.touch();
      return activeSession;
    } catch (error) {
      // Setup failed after some resource existed: tear all of it down
      // (CDP client, local Chromium, Kernel session) before the chain
      // fails over, so a half-open lane leaks nothing provider-side.
      if (session) {
        await session.close().catch(() => undefined);
      } else {
        client?.close();
        if (kernelId !== undefined) await this.deleteKernelSession(provider, kernelId);
        if (local) {
          try {
            local.child.kill("SIGTERM");
          } catch {
            /* already gone */
          }
          await rm(local.userDataDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      throw error;
    }
  }

  private wireSessionEvents(session: BrowserSession): void {
    const { client, sessionId } = session;
    const belongs = (eventSessionId?: string): boolean =>
      !sessionId ||
      !eventSessionId ||
      eventSessionId === sessionId ||
      session.childSessionIds.has(eventSessionId);
    client.on("Fetch.requestPaused", (params, eventSessionId) => {
      if (!belongs(eventSessionId)) return;
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      if (!requestId) return;
      const request = asRecord(params.request);
      const url = typeof request?.url === "string" ? request.url : "";
      // Answer on the session the request paused on (main, popup or
      // worker), not blindly on the main page session.
      const answerSession = eventSessionId ?? sessionId;
      if (isBlockedBrowserRequestUrl(url)) {
        void client
          .send(
            "Fetch.failRequest",
            { requestId, errorReason: "BlockedByClient" },
            answerSession,
            5_000
          )
          .catch(() => undefined);
      } else {
        void client
          .send("Fetch.continueRequest", { requestId }, answerSession, 5_000)
          .catch(() => undefined);
      }
    });
    client.on("Page.javascriptDialogOpening", (_params, eventSessionId) => {
      if (!belongs(eventSessionId)) return;
      void client
        .send("Page.handleJavaScriptDialog", { accept: false }, eventSessionId ?? sessionId, 5_000)
        .catch(() => undefined);
    });
    // New target (popup/worker/iframe) auto-attached and paused via
    // waitForDebuggerOnStart: arm the same interception on it, arm
    // auto-attach for ITS children, then release it. If arming fails
    // the target is still released (a wedged popup helps no one) —
    // Network.setBlockedURLs on the parent remains as backstop.
    client.on("Target.attachedToTarget", (params) => {
      const childSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      if (!childSessionId || childSessionId === sessionId) return;
      if (session.childSessionIds.has(childSessionId)) return;
      session.childSessionIds.add(childSessionId);
      void (async () => {
        try {
          await client.send("Network.enable", {}, childSessionId, 5_000).catch(() => undefined);
          await client
            .send("Network.setBlockedURLs", { urls: BLOCKED_URL_PATTERNS }, childSessionId, 5_000)
            .catch(() => undefined);
          await client
            .send(
              "Fetch.enable",
              { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
              childSessionId,
              5_000
            )
            .catch(() => undefined);
          await client
            .send(
              "Target.setAutoAttach",
              { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
              childSessionId,
              5_000
            )
            .catch(() => undefined);
        } finally {
          await client
            .send("Runtime.runIfWaitingForDebugger", {}, childSessionId, 5_000)
            .catch(() => undefined);
        }
      })();
    });
    client.on("Target.detachedFromTarget", (params) => {
      const detached = typeof params.sessionId === "string" ? params.sessionId : "";
      if (detached) session.childSessionIds.delete(detached);
    });
  }

  private sanitizeReason(error: unknown, provider: NormalizedProvider): string {
    let message = error instanceof Error ? error.message : String(error);
    if (provider.token !== "") message = message.split(provider.token).join("[redacted]");
    // A Kernel CDP URL is itself a session credential (path or query),
    // and a static lane's connect URL carries its token: no ws(s) URL
    // ever survives into an error reason.
    message = message.replace(/\bwss?:\/\/\S+/g, "[redacted-url]");
    // Strip any query string that might carry a token.
    message = message.replace(/([?&][^=\s&]+)=[^\s&]+/g, "$1=[redacted]");
    return message.slice(0, 200);
  }

  private createQueue: Promise<unknown> = Promise.resolve();

  private createSession(scope: string): Promise<BrowserSession> {
    // Serialized: concurrent opens must not both pass the session cap
    // or create two sessions for one scope (leaking the overwritten).
    const run = () => this.doCreateSession(scope);
    const result = this.createQueue.then(run, run);
    this.createQueue = result.catch(() => undefined);
    return result;
  }

  /** Record a lane failure + exponential cooldown (connect or navigate). */
  private markProviderFailure(provider: NormalizedProvider, error: unknown): void {
    const state = this.stateFor(provider);
    state.failures += 1;
    state.consecutiveFailures += 1;
    state.lastFailureAt = this.now();
    // Sanitized reason for operator health (browserStatus);
    // provider names/reasons stay out of the tool result, which
    // can be relayed to the user verbatim.
    state.lastFailure = this.sanitizeReason(error, provider);
    const cooldown = Math.min(
      COOLDOWN_MAX_MS,
      COOLDOWN_BASE_MS * 2 ** (state.consecutiveFailures - 1)
    );
    state.cooldownUntil = this.now() + cooldown;
  }

  private async doCreateSession(scope: string): Promise<BrowserSession> {
    const already = this.existing(scope);
    if (already) return already;
    const configured = this.config.providers.filter((provider) => provider.configured);
    if (configured.length === 0) throw new ToolError(BROWSER_NOT_CONFIGURED);
    const active = [...this.sessions.values()].filter((session) => !session.closed).length;
    if (active >= this.config.maxSessions) {
      throw new ToolError(
        "too many browser sessions are open right now; close one with browser_close or wait a bit and retry"
      );
    }
    if (this.config.memorySoftLimitMb > 0) {
      const rss = this.rssMb();
      if (rss > this.config.memorySoftLimitMb) {
        throw new ToolError(
          "the server is low on memory right now, so a new browser session was refused; try again shortly"
        );
      }
    }
    const now = this.now();
    // Round-robin starting point, skipping providers in cooldown;
    // least-recently-failed first among the available ones is the
    // tie-break the cursor rotation approximates over time.
    const ordered: NormalizedProvider[] = [];
    for (let offset = 0; offset < configured.length; offset += 1) {
      ordered.push(configured[(this.cursor + offset) % configured.length] as NormalizedProvider);
    }
    const available = ordered.filter(
      (provider) => this.stateFor(provider).cooldownUntil <= now
    );
    if (available.length === 0) {
      const soonest = Math.min(
        ...configured.map((provider) => this.stateFor(provider).cooldownUntil)
      );
      throw new ToolError(
        "the browser is recovering from errors; retry in about " +
          Math.max(1, Math.ceil((soonest - now) / 1000)) + "s"
      );
    }
    for (const provider of available) {
      try {
        const session = await this.connectProvider(provider, scope);
        const state = this.stateFor(provider);
        state.uses += 1;
        state.consecutiveFailures = 0;
        state.cooldownUntil = 0;
        delete state.lastFailure;
        state.lastFailureAt = 0;
        this.cursor = (configured.indexOf(provider) + 1) % configured.length;
        this.sessions.set(scope, session);
        return session;
      } catch (error) {
        this.markProviderFailure(provider, error);
      }
    }
    throw new ToolError(
      "could not start a browser session right now; try again in a moment, " +
        "or use web search and page reading instead"
    );
  }

  /**
   * Every public operation runs under the scope's FIFO lock (see
   * withScopeLock). `config`, when given, is applied inside the lock
   * so a queued op cannot run under another caller's re-read config.
   */
  async open(
    scope: string,
    rawUrl: string,
    config?: unknown
  ): Promise<Record<string, unknown>> {
    return this.withScopeLock(scope, async () => {
      if (config !== undefined) this.configure(config);
      return this.doOpen(scope, rawUrl);
    });
  }

  private async doOpen(scope: string, rawUrl: string): Promise<Record<string, unknown>> {
    const url = await assertBrowserNavigationUrl(rawUrl, this.lookup);
    let session = this.existing(scope);
    if (session) {
      try {
        const snapshot = await session.navigate(url);
        return { provider: session.provider.name, url: snapshot.url, title: snapshot.title, snapshot };
      } catch (error) {
        if (!(error instanceof BrowserConnectionError)) throw error;
        await this.doCloseSession(scope, session);
        session = undefined;
      }
    }
    // Fresh session: a lane that connects but dies on navigate is a
    // lane failure, not the user's — mark it cooling down and fail
    // over to the next lane (createSession skips cooled lanes),
    // once per configured lane. Non-connection errors (bad page,
    // navigation refused) surface immediately.
    const lanes = Math.max(1, this.config.providers.filter((provider) => provider.configured).length);
    let lastError: unknown;
    for (let attempt = 0; attempt < lanes; attempt += 1) {
      session = await this.createSession(scope);
      try {
        const snapshot = await session.navigate(url);
        return { provider: session.provider.name, url: snapshot.url, title: snapshot.title, snapshot };
      } catch (error) {
        lastError = error;
        if (!(error instanceof BrowserConnectionError)) throw error;
        // Cooldown only when another lane can take over; cooling the
        // sole lane would block the user's immediate retry for 60s
        // with nowhere else to go.
        if (lanes > 1) this.markProviderFailure(session.provider, error);
        await this.doCloseSession(scope, session);
      }
    }
    throw lastError;
  }

  async snapshot(scope: string, config?: unknown): Promise<BrowserSnapshot> {
    return this.withScopeLock(scope, async () => {
      if (config !== undefined) this.configure(config);
      return this.requireSession(scope).snapshot();
    });
  }

  async click(scope: string, ref: string, config?: unknown): Promise<Record<string, unknown>> {
    return this.withScopeLock(scope, async () => {
      if (config !== undefined) this.configure(config);
      return this.requireSession(scope).click(ref);
    });
  }

  async type(
    scope: string,
    ref: string,
    text: string,
    submit: boolean,
    config?: unknown
  ): Promise<Record<string, unknown>> {
    return this.withScopeLock(scope, async () => {
      if (config !== undefined) this.configure(config);
      return this.requireSession(scope).type(ref, text, submit);
    });
  }

  async screenshot(
    scope: string,
    config?: unknown
  ): Promise<{ data: Buffer; bytes: number; provider: string }> {
    return this.withScopeLock(scope, async () => {
      if (config !== undefined) this.configure(config);
      const session = this.requireSession(scope);
      const shot = await session.screenshot();
      return { ...shot, provider: session.provider.name };
    });
  }

  /** Live preview for the in-chat browser card / computer view.
   * Primary path is the CDP screencast stream: frames arrive on
   * every paint and preview() returns the newest instantly, so a
   * 700ms client poll shows real motion. Fallback (lane refuses
   * screencast, or no frame yet) is one deduped captureScreenshot —
   * overlapping polls share it instead of queueing stale captures
   * that land out of order. Never creates a session. */
  async preview(scope: string): Promise<BrowserPreview | null> {
    const session = this.sessions.get(scope);
    const cached = this.lastFrames.get(scope);
    if (!session || session.closed) {
      return cached ? { ...cached, active: false, live: false } : null;
    }
    void session.ensureScreencast();
    const live = session.liveFrame;
    if (live && this.now() - live.capturedAt < 4_000) {
      const frame: BrowserPreview = {
        url: session.lastUrl, title: session.lastTitle,
        image: live.image, active: true,
        seq: live.seq, capturedAt: live.capturedAt, live: true
      };
      this.lastFrames.set(scope, frame);
      return frame;
    }
    const inFlight = this.previewInFlight.get(scope);
    if (inFlight) return inFlight;
    const capture = this.capturePreview(scope, session, cached)
      .finally(() => { this.previewInFlight.delete(scope); });
    this.previewInFlight.set(scope, capture);
    return capture;
  }

  private async capturePreview(
    scope: string,
    session: BrowserSession,
    cached: BrowserPreview | undefined
  ): Promise<BrowserPreview> {
    // Identity is maintained by open/click/type snapshots; only pay
    // for a heavy DOM snapshot when we have none yet. The old path
    // snapshotted + settled + captured on EVERY poll, so each frame
    // was seconds old before it reached the card.
    let url = session.lastUrl;
    let title = session.lastTitle;
    if (!url && !title) {
      try {
        const snap = await session.snapshot();
        url = snap.url || url;
        title = snap.title || title;
      } catch { /* screenshot below decides the image */ }
    }
    // A screencast frame may have landed while we waited.
    const live = session.liveFrame;
    if (live && this.now() - live.capturedAt < 4_000) {
      const frame: BrowserPreview = {
        url, title, image: live.image, active: !session.closed,
        seq: live.seq, capturedAt: live.capturedAt, live: true
      };
      this.lastFrames.set(scope, frame);
      return frame;
    }
    try {
      const shot = await session.screenshot({ preview: true });
      const frame: BrowserPreview = {
        url, title,
        image: "data:image/png;base64," + shot.data.toString("base64"),
        active: !session.closed,
        seq: (cached?.seq ?? 0) + 1, capturedAt: this.now(), live: false
      };
      this.lastFrames.set(scope, frame);
      return frame;
    } catch (error) {
      const reason =
        error instanceof Error ? error.message.replace(/^browser_screenshot: /, "") : "capture failed";
      if (cached && cached.image) {
        return { ...cached, url: url || cached.url, title: title || cached.title, active: !session.closed, live: false, error: reason };
      }
      return { url, title, image: null, active: !session.closed, live: false, error: reason };
    }
  }

  async evaluate(scope: string, expression: string, config?: unknown): Promise<unknown> {
    return this.withScopeLock(scope, async () => {
      if (config !== undefined) this.configure(config);
      return this.requireSession(scope).evaluate(expression);
    });
  }

  async closeSession(scope: string, only?: BrowserSession, config?: unknown): Promise<boolean> {
    return this.withScopeLock(scope, async () => {
      if (config !== undefined) this.configure(config);
      return this.doCloseSession(scope, only);
    });
  }

  private async doCloseSession(scope: string, only?: BrowserSession): Promise<boolean> {
    const session = this.sessions.get(scope);
    if (!session || (only && session !== only)) return false;
    this.sessions.delete(scope);
    await session.close();
    return true;
  }

  /** Shutdown path: closes immediately, without queueing behind ops. */
  async closeAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.lastFrames.clear();
    await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));
  }
}

/** Process-wide singleton the tools use; health reads its status. */
export const browserManager = new BrowserManager();

export function getBrowserManager(): BrowserManager {
  return browserManager;
}

/** For /health-style reporting: provider lanes without any tokens. */
export function browserStatus(config?: unknown): BrowserStatus {
  if (config !== undefined) browserManager.configure(config);
  return browserManager.status();
}

export async function closeAllBrowserSessions(): Promise<void> {
  await browserManager.closeAll();
}
