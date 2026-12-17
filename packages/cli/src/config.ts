/**
 * Where the CLI keeps its sign-in and its last conversation.
 *
 * One JSON file, ~/.config/blud/config.json (XDG_CONFIG_HOME respected, and
 * BLUD_CONFIG_DIR overrides both for tests), readable only by the owner. The
 * token is the account's session bearer - the same one the mobile app keeps in
 * the platform keystore - and nothing else secret is stored here.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CliConfig {
  baseUrl?: string;
  token?: string;
  email?: string;
  /** An account waiting for its 6-digit email code. */
  pendingEmail?: string;
  /** The conversation "blud chat" continues when no --new/--session is given. */
  lastSessionId?: string;
}

const STRING_KEYS = ["baseUrl", "token", "email", "pendingEmail", "lastSessionId"] as const;

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.BLUD_CONFIG_DIR ?? "").trim();
  if (override.length > 0) return override;
  const xdg = (env.XDG_CONFIG_HOME ?? "").trim();
  return join(xdg.length > 0 ? xdg : join(homedir(), ".config"), "blud");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "config.json");
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): CliConfig {
  const path = configPath(env);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const record = parsed as Record<string, unknown>;
    const config: CliConfig = {};
    for (const key of STRING_KEYS) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) config[key] = value;
    }
    return config;
  } catch {
    // An unreadable file is treated as "not signed in" rather than a crash.
    return {};
  }
}

export function writeConfig(config: CliConfig, env: NodeJS.ProcessEnv = process.env): void {
  const dir = configDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}
