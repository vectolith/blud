/**
 * Platform connections: OAuth tokens / personal access tokens a signed-in account
 * grants Blud so its tools can act on external services (GitHub, ...).
 *
 * Tokens live in their own SQLite file beside accounts.db and are only ever looked
 * up by account id at tool-call time; nothing here is returned to the browser or
 * the phone except the provider login and connection state.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { DatabaseSync } from "node:sqlite";

export interface Connection {
  provider: string;
  login: string;
  scopes: string[];
  connectedAt: string;
}

export interface ProviderStatus {
  provider: string;
  connected: boolean;
  login: string | null;
}

export const PROVIDERS = ["github"] as const;
export type Provider = (typeof PROVIDERS)[number];

interface Row {
  provider: string;
  token: string;
  login: string;
  scopes: string;
  connected_at: string;
}

const GITHUB_API = "https://api.github.com";
const GITHUB_HEADERS: Record<string, string> = {
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "blud-runtime"
};

export interface GitHubUser {
  login: string;
  name?: string | null;
  email?: string | null;
  public_repos?: number;
}

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type DevicePollResult =
  | { state: "pending" }
  | { state: "slow_down" }
  | { state: "expired" }
  | { state: "denied" }
  | { state: "connected"; token: string };

export class Connections {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS connections (" +
        "account_id TEXT NOT NULL, provider TEXT NOT NULL, token TEXT NOT NULL, " +
        "login TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '', connected_at TEXT NOT NULL, " +
        "PRIMARY KEY (account_id, provider))"
    );
  }

  private row(accountId: string, provider: string): Row | undefined {
    return this.db
      .prepare("SELECT provider, token, login, scopes, connected_at FROM connections WHERE account_id = ? AND provider = ?")
      .get(accountId, provider) as unknown as Row | undefined;
  }

  token(accountId: string, provider: string): string | undefined {
    return this.row(accountId, provider)?.token;
  }

  get(accountId: string, provider: string): Connection | undefined {
    const row = this.row(accountId, provider);
    if (!row) return undefined;
    return {
      provider: row.provider,
      login: row.login,
      scopes: row.scopes ? row.scopes.split(",").filter(Boolean) : [],
      connectedAt: row.connected_at
    };
  }

  status(accountId: string): ProviderStatus[] {
    return PROVIDERS.map((provider) => {
      const connection = this.get(accountId, provider);
      return { provider, connected: Boolean(connection), login: connection?.login ?? null };
    });
  }

  set(accountId: string, provider: Provider, token: string, login: string, scopes: string[] = []): Connection {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(account_id, provider) DO UPDATE SET token = excluded.token, login = excluded.login, " +
          "scopes = excluded.scopes, connected_at = excluded.connected_at"
      )
      .run(accountId, provider, token, login, scopes.join(","), now);
    return { provider, login, scopes, connectedAt: now };
  }

  remove(accountId: string, provider: string): boolean {
    const result = this.db.prepare("DELETE FROM connections WHERE account_id = ? AND provider = ?").run(accountId, provider);
    return Number(result.changes) > 0;
  }

  /** Drop every connection for an account (account deletion). */
  clear(accountId: string): void {
    this.db.prepare("DELETE FROM connections WHERE account_id = ?").run(accountId);
  }
}

/** GET /user with a token: resolves the GitHub login, or null when GitHub rejects it. */
export async function verifyGitHubToken(token: string): Promise<GitHubUser | null> {
  const response = await fetch(GITHUB_API + "/user", {
    headers: { ...GITHUB_HEADERS, authorization: "Bearer " + token }
  });
  if (!response.ok) return null;
  const body = (await response.json()) as GitHubUser;
  return typeof body.login === "string" && body.login.length > 0 ? body : null;
}

/** Start the GitHub OAuth device flow (works with only a client id, no secret). */
export async function startGitHubDeviceFlow(clientId: string): Promise<DeviceStart> {
  const response = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: { ...GITHUB_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ client_id: clientId, scope: "repo read:user" })
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok || typeof body.device_code !== "string") {
    const reason = typeof body.error_description === "string" ? body.error_description : String(body.error ?? response.status);
    throw new Error("GitHub device flow could not start: " + reason);
  }
  return {
    deviceCode: body.device_code,
    userCode: String(body.user_code ?? ""),
    verificationUri: String(body.verification_uri ?? "https://github.com/login/device"),
    expiresIn: Number(body.expires_in ?? 900),
    interval: Number(body.interval ?? 5)
  };
}

/** One poll of the device flow token endpoint. */
export async function pollGitHubDeviceFlow(clientId: string, deviceCode: string): Promise<DevicePollResult> {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { ...GITHUB_HEADERS, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code"
    })
  });
  const body = (await response.json()) as Record<string, unknown>;
  const error = typeof body.error === "string" ? body.error : "";
  if (error === "authorization_pending") return { state: "pending" };
  if (error === "slow_down") return { state: "slow_down" };
  if (error === "expired_token") return { state: "expired" };
  if (error === "access_denied") return { state: "denied" };
  if (error) throw new Error("GitHub device flow failed: " + (typeof body.error_description === "string" ? body.error_description : error));
  if (typeof body.access_token !== "string") throw new Error("GitHub device flow returned no access token");
  return { state: "connected", token: body.access_token };
}
