import { join, resolve } from "node:path";

/** One BLUD_MODEL_CHAIN entry, key resolved from its named env var. */
export interface ModelChainConfigEntry {
  baseUrl: string;
  model: string;
  /** Name of the env var the key came from (never the key itself in logs). */
  apiKeyEnv: string;
  apiKey: string;
  /** Input tokens/minute budget for routing; 0 = no local cap. */
  tokensPerMinute: number;
  /**
   * Accepts image attachments (optional 5th chain field: vision|text).
   * Undefined = ModelChain infers from the model id (qwen/gemini/...).
   */
  vision?: boolean;
}

export interface ModelConfig {
  provider: "openai" | "echo";
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  /**
   * Idle timeout for the model endpoint: how long a response may go
   * without delivering any bytes before the attempt is abandoned.
   * Slow local models need more than the 120s default between tokens
   * only in pathological cases; generation itself may run far longer.
   */
  timeoutMs: number;
  /** Time to first response byte (headers), per attempt. Default 120s. */
  firstByteTimeoutMs: number;
  /**
   * Failover chain from BLUD_MODEL_CHAIN (empty = single-model
   * behavior via baseUrl/model/apiKey above, unchanged). Entries
   * whose key env var is unset are skipped at load, so optional
   * providers (e.g. Gemini) join only when their key is present.
   */
  chain: ModelChainConfigEntry[];
}

export interface AgentConfig {
  identity: string;
  maxSteps: number;
  /** Secondary context cap, kept for compatibility with older configs. */
  maxContextMessages: number;
  /**
   * Token budget for system prompt + history sent to the model
   * (BLUD_MAX_CONTEXT_TOKENS). The default suits the server-side llama
   * deployment (ash-prime slot context was raised well past this; the
   * budget leaves room for the reply and tool results). The phone's
   * on-device model has its own 4096-token context and does not use
   * this. Lower it for small-context providers.
   */
  maxContextTokens: number;
  /**
   * Provider input-token rate cap per minute (BLUD_INPUT_TOKENS_PER_MINUTE,
   * e.g. Groq free tier 7000). This is CUMULATIVE across requests: a
   * multi-step tool turn can exceed it mid-turn even when every single
   * request fits the context budget, and the provider then 413s. When
   * set, model calls are paced against a rolling 60s ledger so the
   * turn waits instead of erroring. 0 disables pacing. Ignored when
   * BLUD_MODEL_CHAIN is set: the chain routes across per-model
   * quotas instead of waiting on one.
   */
  inputTokensPerMinute: number;
  /**
   * Hard deadline for one whole turn, all steps and tools included
   * (BLUD_TURN_TIMEOUT_MS). 0 disables the deadline.
   */
  turnTimeoutMs: number;
}

export interface ExecConfig {
  timeoutMs: number;
  /** Hard ceiling on a model-chosen exec timeout (BLUD_EXEC_MAX_TIMEOUT_MS). */
  maxTimeoutMs: number;
  maxBytes: number;
  /**
   * BLUD_EXEC_NETWORK=1: let exec shell commands use the network.
   * Default false — inside the bubblewrap jail exec runs with no
   * network namespace access, so curl/pip/git-fetch fail; http_fetch
   * is the network path. Only set this if exec workflows genuinely
   * need direct network (package installs, git clones).
   */
  network: boolean;
}

export interface FetchConfig {
  timeoutMs: number;
  maxBytes: number;
}

/** One BLUD_BROWSER_CHAIN entry: a remote headless-Chromium CDP endpoint. */
export interface BrowserChainConfigEntry {
  /** Provider label for health/logs (browserless, kernel, ...). */
  name: string;
  /** CDP websocket endpoint (wss://...), without any token. */
  endpoint: string;
  /** Name of the env var the token came from (never the token in logs). */
  tokenEnv: string;
  token: string;
  /** Query parameter the token is sent as at connect time. */
  tokenParam: string;
}

export interface BrowserConfig {
  /**
   * Remote-browser failover chain from BLUD_BROWSER_CHAIN (empty =
   * no remote browser). Render's free 512MB cannot run Chromium
   * alongside blud, so the browser lives with a provider and blud
   * drives it over CDP; free lanes rotate like the model chain.
   * Entries whose token env var is unset are skipped at load.
   */
  chain: BrowserChainConfigEntry[];
  /**
   * BLUD_CHROMIUM_PATH: local Chromium binary for bigger hosts
   * (self-host / Oracle Always Free 12GB). Empty = no local browser.
   */
  chromiumPath: string;
  /** Idle browser sessions close after this long (BLUD_BROWSER_IDLE_MS). */
  idleMs: number;
  /** Global concurrent browser sessions cap (BLUD_BROWSER_MAX_SESSIONS). */
  maxSessions: number;
  /**
   * Refuse new browser sessions / dev servers when process RSS passes
   * this many MiB (BLUD_MEMORY_SOFT_LIMIT_MB; 0 disables). Default
   * 420 leaves headroom under Render free's 512MB hard kill.
   */
  memorySoftLimitMb: number;
}

export type StoreKind = "sqlite" | "file";

export interface StoreConfig {
  kind: StoreKind;
  /** SQLite database file. Defaults to <dataDir>/blud.db. */
  path: string;
}

export interface MailConfig {
  /** SMTP host. Empty disables outgoing mail (sign-up codes will fail to send). */
  host: string;
  port: number;
  user: string;
  pass: string;
  /** From header for verification mail, e.g. "blud <you@example.com>". */
  from: string;
}

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  workspaceDir: string;
  apiKey: string;
  /**
   * IANA timezone cron expressions are evaluated in (BLUD_TZ).
   * Undefined means the server's local timezone.
   */
  timeZone?: string;
  mail: MailConfig;
  model: ModelConfig;
  agent: AgentConfig;
  exec: ExecConfig;
  fetch: FetchConfig;
  browser: BrowserConfig;
  store: StoreConfig;
  env: Record<string, string | undefined>;
}

/** Empty (or whitespace-only) env values count as unset, everywhere. */
function str(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key];
  if (value === undefined || value.trim() === "") return undefined;
  return value;
}

function int(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const value = str(env, key);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(key + " must be a positive integer, got: " + JSON.stringify(value));
  }
  return parsed;
}

function intAllowZero(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const value = str(env, key);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(key + " must be a non-negative integer (0 disables), got: " + JSON.stringify(value));
  }
  return parsed;
}

const DEFAULT_IDENTITY = [
  "You are Blud, a personal AI agent. You act, not just chat. Your real capabilities: a workspace with a shell (exec: git clone, curl, npm/yarn/pnpm install, builds, lint, typecheck, test suites) and files you can read/write/edit; code tools (repo map, code/symbol search, diagnostics, test runner, git status/diff/commit/log); web search and reading; a real headless browser for websites that need interaction (when configured); weather/places/news; memory; todos/goals/tracking; people notes; reminders and recurring schedules; document/spreadsheet/chart/image creation; GitHub when connected; and child agents you can delegate to.",
  "Only some tools are shown each turn to save context; the rest exist and tool_search activates them. NEVER claim you lack a shell, network, repository access, a browser, or any other capability above without first calling tool_search for it and trying the relevant tool. If a tool fails, report the actual error it returned — do not invent a limitation. For coding/repository requests, clone/inspect/run things yourself instead of telling the user to run commands locally.",
  "Remember durable facts and preferences with memory_save; record commitments, bookings and plans with tracking/todo tools; search memory and past conversations before asking the user to repeat themselves. Never store secrets.",
  "Be concise and concrete. Never claim an action succeeded unless a tool result says it did. If something is genuinely impossible here (payments, phone calls, logged-in website checkout), say so plainly and offer the closest alternative.",
  "Markdown is fine when it helps (lists, links, images, code); keep it light on small screens."
].join("\n");

/**
 * BLUD_MODEL_CHAIN: comma-separated entries of
 *   baseUrl|model|apiKeyEnv|tokensPerMinute[|vision|text]
 * e.g. https://api.groq.com/openai/v1|qwen/qwen3.8-27b|BLUD_MODEL_API_KEY|7000
 * Free quotas are per model, so several entries sharing one key still
 * multiply capacity. apiKeyEnv names the env var holding the key
 * (keys never sit in the chain string itself); entries whose key is
 * unset are skipped, which is how optional providers are expressed.
 * tokensPerMinute may be empty/0 for no local cap. The optional 5th
 * field pins image-attachment capability; absent, it is inferred
 * from the model id (qwen/gemini/... are vision, gpt-oss is text).
 */
export function parseModelChain(
  raw: string | undefined,
  env: Record<string, string | undefined>
): ModelChainConfigEntry[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries: ModelChainConfigEntry[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const fields = entry.split("|").map((field) => field.trim());
    if (fields.length < 3 || fields.length > 5 || !fields[0] || !fields[1] || !fields[2]) {
      throw new Error(
        "BLUD_MODEL_CHAIN entry must be baseUrl|model|apiKeyEnv|tokensPerMinute[|vision|text], got: " +
          JSON.stringify(entry)
      );
    }
    const [baseUrlRaw, model, apiKeyEnv, tpmRaw, visionRaw] = fields as [
      string,
      string,
      string,
      string?,
      string?
    ];
    let vision: boolean | undefined;
    if (visionRaw !== undefined && visionRaw !== "") {
      if (visionRaw === "vision" || visionRaw === "1" || visionRaw === "true") vision = true;
      else if (visionRaw === "text" || visionRaw === "0" || visionRaw === "false") vision = false;
      else {
        throw new Error(
          "BLUD_MODEL_CHAIN vision field must be vision or text, got: " + JSON.stringify(visionRaw)
        );
      }
    }
    let parsed: URL;
    try {
      parsed = new URL(baseUrlRaw);
    } catch {
      throw new Error("BLUD_MODEL_CHAIN baseUrl is not a valid URL: " + JSON.stringify(baseUrlRaw));
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("BLUD_MODEL_CHAIN baseUrl must be http(s): " + JSON.stringify(baseUrlRaw));
    }
    if (parsed.username || parsed.password || parsed.search) {
      throw new Error("BLUD_MODEL_CHAIN baseUrl must not carry credentials or a query string");
    }
    let tokensPerMinute = 0;
    if (tpmRaw !== undefined && tpmRaw !== "") {
      tokensPerMinute = Number(tpmRaw);
      if (!Number.isInteger(tokensPerMinute) || tokensPerMinute < 0) {
        throw new Error(
          "BLUD_MODEL_CHAIN tokensPerMinute must be a non-negative integer, got: " +
            JSON.stringify(tpmRaw)
        );
      }
    }
    const apiKey = str(env, apiKeyEnv) ?? "";
    if (apiKey.length === 0 && !isLoopbackBaseUrl(baseUrlRaw)) continue; // optional provider, key absent
    // Exact duplicates (same endpoint+model+key) would each get their
    // own ledger for ONE provider quota, doubling the routed rate
    // into 429s. Same model under a different key is a real second
    // quota and stays.
    const baseUrl = baseUrlRaw.replace(/\/+$/, "");
    if (entries.some((e) => e.baseUrl === baseUrl && e.model === model && e.apiKeyEnv === apiKeyEnv)) {
      continue;
    }
    entries.push({
      baseUrl,
      model,
      apiKeyEnv,
      apiKey,
      tokensPerMinute,
      ...(vision !== undefined ? { vision } : {})
    });
  }
  if (entries.length === 0) {
    throw new Error(
      "BLUD_MODEL_CHAIN is set but every entry was skipped (missing API key env vars). " +
        "Set the named key variables or unset BLUD_MODEL_CHAIN."
    );
  }
  return entries;
}

/**
 * BLUD_BROWSER_CHAIN: comma-separated entries of
 *   name|wss://endpoint|TOKEN_ENV[|tokenParam]
 * e.g. browserless|wss://production-sfo.browserless.io|BROWSERLESS_TOKEN
 *      kernel|wss://...|KERNEL_TOKEN
 * The endpoint is a generic CDP websocket (browser-level or page-level);
 * the token rides as a query parameter (default "token") added only at
 * connect time, so it never sits in the chain string, logs, or health.
 * Entries whose token env var is unset are skipped, which is how
 * optional free lanes are expressed; a chain where every entry is
 * skipped fails at boot instead of silently having no browser.
 */
export function parseBrowserChain(
  raw: string | undefined,
  env: Record<string, string | undefined>
): BrowserChainConfigEntry[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries: BrowserChainConfigEntry[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const fields = entry.split("|").map((field) => field.trim());
    if (fields.length < 3 || fields.length > 4 || !fields[0] || !fields[1] || !fields[2]) {
      throw new Error(
        "BLUD_BROWSER_CHAIN entry must be name|wss://endpoint|TOKEN_ENV[|tokenParam], got: " +
          JSON.stringify(entry)
      );
    }
    const [name, endpointRaw, tokenEnv, tokenParamRaw] = fields as [
      string,
      string,
      string,
      string?
    ];
    let parsed: URL;
    try {
      parsed = new URL(endpointRaw);
    } catch {
      throw new Error(
        "BLUD_BROWSER_CHAIN endpoint is not a valid URL: " + JSON.stringify(endpointRaw)
      );
    }
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
      throw new Error("BLUD_BROWSER_CHAIN endpoint must be ws(s)://, got: " + JSON.stringify(endpointRaw));
    }
    if (parsed.protocol === "ws:" && !isLoopbackBaseUrl("http://" + parsed.host)) {
      throw new Error(
        "BLUD_BROWSER_CHAIN endpoint must be wss:// unless loopback: " + JSON.stringify(endpointRaw)
      );
    }
    if (parsed.username || parsed.password) {
      throw new Error("BLUD_BROWSER_CHAIN endpoint must not carry credentials; name a token env var");
    }
    const tokenParam = tokenParamRaw !== undefined && tokenParamRaw !== "" ? tokenParamRaw : "token";
    if (!/^[A-Za-z0-9_-]+$/.test(tokenParam)) {
      throw new Error("BLUD_BROWSER_CHAIN tokenParam is invalid: " + JSON.stringify(tokenParam));
    }
    const token = str(env, tokenEnv) ?? "";
    if (token.length === 0 && !isLoopbackBaseUrl("http://" + parsed.host)) continue;
    const endpoint = endpointRaw.replace(/\/+$/, "");
    if (entries.some((e) => e.name === name && e.endpoint === endpoint && e.tokenEnv === tokenEnv)) {
      continue;
    }
    entries.push({ name, endpoint, tokenEnv, token, tokenParam });
  }
  if (entries.length === 0) {
    throw new Error(
      "BLUD_BROWSER_CHAIN is set but every entry was skipped (missing token env vars). " +
        "Set the named token variables or unset BLUD_BROWSER_CHAIN."
    );
  }
  return entries;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Invalid enum values fail at boot with a clear error instead of
  // silently switching behavior (a typo'd provider used to mean
  // "openai", a typo'd store used to mean "sqlite").
  const providerRaw = str(env, "BLUD_MODEL_PROVIDER") ?? "openai";
  if (providerRaw !== "openai" && providerRaw !== "echo") {
    throw new Error(
      "BLUD_MODEL_PROVIDER must be \"openai\" or \"echo\", got: " + JSON.stringify(providerRaw)
    );
  }
  const kindRaw = str(env, "BLUD_STORE") ?? "sqlite";
  if (kindRaw !== "sqlite" && kindRaw !== "file") {
    throw new Error("BLUD_STORE must be \"sqlite\" or \"file\", got: " + JSON.stringify(kindRaw));
  }
  const timeZone = str(env, "BLUD_TZ");
  if (timeZone !== undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
    } catch {
      throw new Error("BLUD_TZ is not a valid IANA timezone: " + JSON.stringify(timeZone));
    }
  }
  const dataDir = resolve(str(env, "BLUD_DATA_DIR") ?? "./data");
  // BLUD_PORT wins; PORT is the fallback because PaaS hosts (Render,
  // Railway, Fly) inject it and route traffic to whatever it says —
  // ignoring it means the health check never passes. Default 8080.
  const port =
    str(env, "BLUD_PORT") !== undefined
      ? int(env, "BLUD_PORT", 8080)
      : int(env, "PORT", 8080);
  if (port > 65535) throw new Error("port must be between 1 and 65535, got: " + port);

  return {
    host: str(env, "BLUD_HOST") ?? "127.0.0.1",
    port,
    dataDir,
    workspaceDir: resolve(str(env, "BLUD_WORKSPACE_DIR") ?? "./workspace"),
    apiKey: str(env, "BLUD_API_KEY") ?? "",
    ...(timeZone !== undefined ? { timeZone } : {}),
    mail: {
      host: str(env, "BLUD_SMTP_HOST") ?? "",
      port: int(env, "BLUD_SMTP_PORT", 587),
      user: str(env, "BLUD_SMTP_USER") ?? "",
      pass: str(env, "BLUD_SMTP_PASS") ?? "",
      from: str(env, "BLUD_SMTP_FROM") ?? ""
    },
    model: {
      provider: providerRaw,
      baseUrl: (str(env, "BLUD_MODEL_BASE_URL") ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
      apiKey: str(env, "BLUD_MODEL_API_KEY") ?? "",
      model: str(env, "BLUD_MODEL") ?? "gpt-4o-mini",
      maxTokens: int(env, "BLUD_MODEL_MAX_TOKENS", 1200),
      timeoutMs: int(env, "BLUD_MODEL_TIMEOUT_MS", 120000),
      // Defaults to the idle timeout so existing deployments that only
      // raised BLUD_MODEL_TIMEOUT_MS (e.g. Modal's 300s for CPU llama)
      // keep their first-byte headroom too.
      firstByteTimeoutMs: int(
        env,
        "BLUD_MODEL_FIRST_BYTE_TIMEOUT_MS",
        int(env, "BLUD_MODEL_TIMEOUT_MS", 120000)
      ),
      chain: parseModelChain(str(env, "BLUD_MODEL_CHAIN"), env)
    },
    agent: {
      identity: (str(env, "BLUD_IDENTITY") ?? DEFAULT_IDENTITY).slice(0, 8000),
      maxSteps: int(env, "BLUD_MAX_STEPS", 8),
      maxContextMessages: int(env, "BLUD_MAX_CONTEXT_MESSAGES", 40),
      maxContextTokens: int(env, "BLUD_MAX_CONTEXT_TOKENS", 24000),
      inputTokensPerMinute: intAllowZero(env, "BLUD_INPUT_TOKENS_PER_MINUTE", 0),
      turnTimeoutMs: intAllowZero(env, "BLUD_TURN_TIMEOUT_MS", 600000)
    },
    exec: {
      timeoutMs: int(env, "BLUD_EXEC_TIMEOUT_MS", 60000),
      maxTimeoutMs: int(env, "BLUD_EXEC_MAX_TIMEOUT_MS", 120000),
      maxBytes: int(env, "BLUD_EXEC_MAX_BYTES", 262144),
      network: str(env, "BLUD_EXEC_NETWORK") === "1"
    },
    fetch: {
      timeoutMs: int(env, "BLUD_FETCH_TIMEOUT_MS", 20000),
      maxBytes: int(env, "BLUD_FETCH_MAX_BYTES", 1048576)
    },
    browser: {
      chain: parseBrowserChain(str(env, "BLUD_BROWSER_CHAIN"), env),
      chromiumPath: str(env, "BLUD_CHROMIUM_PATH") ?? "",
      idleMs: int(env, "BLUD_BROWSER_IDLE_MS", 300000),
      maxSessions: int(env, "BLUD_BROWSER_MAX_SESSIONS", 4),
      memorySoftLimitMb: intAllowZero(env, "BLUD_MEMORY_SOFT_LIMIT_MB", 420)
    },
    store: {
      kind: kindRaw,
      path: resolve(str(env, "BLUD_DB_PATH") ?? join(dataDir, "blud.db"))
    },
    env
  };
}

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0" ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * Boot-time checks loadConfig deliberately does not make, so tests and
 * tooling can construct a Config without a real provider. The runtime
 * calls this before listening: a missing model API key must fail here,
 * loudly, not per-message at 3am. A loopback base URL (local llama.cpp)
 * needs no key; the echo provider never does.
 */
export function assertBootConfig(config: Config): void {
  if (config.model.provider === "echo") return;
  // A configured chain carries its own keys (validated at parse);
  // the single-model vars are then only a health-probe fallback.
  if (config.model.chain.length > 0) return;
  let parsed: URL;
  try {
    parsed = new URL(config.model.baseUrl);
  } catch {
    throw new Error("BLUD_MODEL_BASE_URL is not a valid URL: " + JSON.stringify(config.model.baseUrl));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("BLUD_MODEL_BASE_URL must be http(s), got: " + JSON.stringify(config.model.baseUrl));
  }
  if (config.model.apiKey.length === 0 && !isLoopbackBaseUrl(config.model.baseUrl)) {
    throw new Error(
      "BLUD_MODEL_API_KEY is required when BLUD_MODEL_BASE_URL is not loopback (" +
        config.model.baseUrl +
        "). Set the key, point the base URL at a local model, or use BLUD_MODEL_PROVIDER=echo."
    );
  }
}
