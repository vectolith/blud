import { join, resolve } from "node:path";

export interface ModelConfig {
  provider: "openai" | "echo";
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  /** Per-request timeout for the model endpoint. Slow local models need more than the 120s default. */
  timeoutMs: number;
}

export interface AgentConfig {
  identity: string;
  maxSteps: number;
  maxContextMessages: number;
}

export interface ExecConfig {
  timeoutMs: number;
  /** Hard ceiling on a model-chosen exec timeout (BLUD_EXEC_MAX_TIMEOUT_MS). */
  maxTimeoutMs: number;
  maxBytes: number;
}

export interface FetchConfig {
  timeoutMs: number;
  maxBytes: number;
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
  mail: MailConfig;
  model: ModelConfig;
  agent: AgentConfig;
  exec: ExecConfig;
  fetch: FetchConfig;
  store: StoreConfig;
  env: Record<string, string | undefined>;
}

function int(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const DEFAULT_IDENTITY = [
  "You are Blud, an agent running in the Blud runtime.",
  "You have a local workspace, shell access, file tools, an HTTP fetcher, and a scheduler.",
  "Be concise and concrete. Never claim an action succeeded unless a tool result says it did.",
  "Reply in plain text. No markdown headings, no tables."
].join("\n");

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const provider = env.BLUD_MODEL_PROVIDER === "echo" ? "echo" : "openai";
  const kind: StoreKind = env.BLUD_STORE === "file" ? "file" : "sqlite";
  const dataDir = resolve(env.BLUD_DATA_DIR ?? "./data");

  return {
    host: env.BLUD_HOST ?? "127.0.0.1",
    port: int(env.BLUD_PORT, 8080),
        dataDir,
    workspaceDir: resolve(env.BLUD_WORKSPACE_DIR ?? "./workspace"),
    apiKey: env.BLUD_API_KEY ?? "",
    mail: {
      host: env.BLUD_SMTP_HOST ?? "",
      port: int(env.BLUD_SMTP_PORT, 587),
      user: env.BLUD_SMTP_USER ?? "",
      pass: env.BLUD_SMTP_PASS ?? "",
      from: env.BLUD_SMTP_FROM ?? ""
    },
    model: {
      provider,
      baseUrl: (env.BLUD_MODEL_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
      apiKey: env.BLUD_MODEL_API_KEY ?? "",
      model: env.BLUD_MODEL ?? "gpt-4o-mini",
      maxTokens: int(env.BLUD_MODEL_MAX_TOKENS, 1200),
      timeoutMs: int(env.BLUD_MODEL_TIMEOUT_MS, 120000)
    },
    agent: {
      identity: env.BLUD_IDENTITY ?? DEFAULT_IDENTITY,
      maxSteps: int(env.BLUD_MAX_STEPS, 8),
      maxContextMessages: int(env.BLUD_MAX_CONTEXT_MESSAGES, 40)
    },
    exec: {
      timeoutMs: int(env.BLUD_EXEC_TIMEOUT_MS, 60000),
      maxTimeoutMs: int(env.BLUD_EXEC_MAX_TIMEOUT_MS, 120000),
      maxBytes: int(env.BLUD_EXEC_MAX_BYTES, 262144)
    },
    fetch: {
      timeoutMs: int(env.BLUD_FETCH_TIMEOUT_MS, 20000),
      maxBytes: int(env.BLUD_FETCH_MAX_BYTES, 1048576)
    },
        store: {
          kind,
          path: resolve(env.BLUD_DB_PATH ?? join(dataDir, "blud.db"))
        },
    env
  };
}
