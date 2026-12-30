/**
 * Platform connections: OAuth tokens / personal access tokens a signed-in account
 * grants Blud so its tools can act on external services (GitHub, ...).
 *
 * Tokens live in their own SQLite file beside accounts.db and are only ever looked
 * up by account id at tool-call time; nothing here is returned to the browser or
 * the phone except the provider login and connection state.
 *
 * At rest, tokens are AES-256-GCM encrypted (AAD binds each ciphertext
 * to its account+provider, so a row copied to another account does
 * not decrypt). Key resolution, first hit wins:
 * BLUD_CONNECTIONS_KEY, BLUD_WORKSPACE_ENV_KEY, BLUD_BACKUP_KEY (each
 * base64 for 32 bytes), else a key derived from BLUD_API_KEY (the
 * operator key Render generates — present in every real deployment,
 * never stored in this database; rotating it without setting a
 * dedicated BLUD_CONNECTIONS_KEY makes stored tokens undecryptable,
 * which token() reports clearly instead of returning garbage).
 * Production/multi-account with NO key material fails at construction
 * with a clear error — silently storing plaintext OAuth tokens is not
 * an option. Dev/test contexts derive a fixed, clearly-labelled dev
 * key so the suite and local runs work without setup; that key is
 * public knowledge and protects nothing, which is exactly why it is
 * refused in production. Legacy plaintext rows are migrated to
 * ciphertext at construction (secure_delete + VACUUM so the plaintext
 * does not linger in free pages).
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { applySqliteMemoryPragmas } from "@blud/core/store_sqlite.js";

export interface Connection {
  provider: string;
  login: string;
  scopes: string[];
  connectedAt: string;
  /**
   * Last instant the stored credential was proven good: connect,
   * successful token refresh, or a successful live Test. Catalog
   * "connected" is derived from the stored row + this stamp, never
   * from a live probe, so a provider outage cannot flip a healthy
   * connection to disconnected. Absent on rows stored before this
   * column existed (they were verified at connect all the same).
   */
  lastVerifiedAt?: string;
  /** True once the provider rejected the stored token (needs reconnect). */
  stale: boolean;
  needsReconnect: boolean;
}

/**
 * Why a stored credential changed. "connected" = fresh grant stored
 * (connect/reconnect), "refreshed" = OAuth refresh rotation persisted,
 * "verified" = live Test re-proved the same credential, "stale" =
 * definitive provider rejection (invalid_grant/revoked/401), and
 * "disconnected" = row removed (disconnect or account clear).
 */
export type CredentialChangeReason =
  | "connected"
  | "refreshed"
  | "verified"
  | "stale"
  | "disconnected";

export interface CredentialChangedEvent {
  accountId: string;
  provider: string;
  reason: CredentialChangeReason;
}

/**
 * Persistence hook: fired synchronously AFTER the credential write
 * has landed in SQLite (never before), so a listener can snapshot
 * state knowing the new/rotated credential is already durable
 * locally. Default is a no-op; the composition root wires it to the
 * backup snapshotter (snapshot-after-connect/refresh/disconnect).
 * Listener errors (sync or async) are swallowed: a snapshot failure
 * must never break connect/refresh/test for the user.
 */
export type OnCredentialChanged = (
  event: CredentialChangedEvent
) => void | Promise<void>;

export interface ProviderStatus {
  provider: string;
  connected: boolean;
  login: string | null;
  /**
   * The stored token was rejected by the provider (e.g. GitHub 401):
   * the row still exists (connected stays true so the login and
   * disconnect affordance remain), but clients must prompt to
   * reconnect instead of presenting a healthy connection.
   */
  stale: boolean;
  needsReconnect: boolean;
  /** See Connection.lastVerifiedAt. */
  lastVerifiedAt?: string;
}

export const PROVIDERS = ["github"] as const;
export type Provider = (typeof PROVIDERS)[number];

interface Row {
  provider: string;
  token: string;
  login: string;
  scopes: string;
  connected_at: string;
  stale_at: string | null;
  last_verified_at: string | null;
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
  /** OAuth scopes GitHub reports for the token (X-OAuth-Scopes), when any. */
  scopes: string[];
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
  | {
      state: "connected";
      token: string;
      scopes: string[];
      /**
       * Present only when the GitHub app has expiring user tokens
       * enabled: the caller must then store an OAuth envelope
       * (encodeOAuthCredential) instead of the bare token, or the
       * connection dies at expiresAt with nothing to refresh with.
       * Classic OAuth apps issue neither field (non-expiring token).
       */
      refreshToken?: string;
      expiresAt?: number;
    };

/**
 * Pending device flows, held server-side. The client only ever sees an
 * opaque flow id bound to the account that started the flow: the raw
 * device_code never leaves the server, so a flow cannot be started by
 * one account and harvested by another (the phishing shape where a
 * victim is talked into entering the user code). Flows are consumed on
 * success/denial/expiry and pruned so the map cannot grow unbounded.
 */
export class DeviceFlowStore {
  private readonly flows = new Map<string, { accountId: string; deviceCode: string; expiresAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  create(accountId: string, deviceCode: string, expiresInSeconds: number): string {
    this.prune();
    // Bound memory even under a start-flow flood: drop oldest first.
    while (this.flows.size >= 1000) {
      const oldest = this.flows.keys().next().value;
      if (oldest === undefined) break;
      this.flows.delete(oldest);
    }
    const flowId = randomBytes(24).toString("hex");
    this.flows.set(flowId, {
      accountId,
      deviceCode,
      expiresAt: this.now() + Math.max(1, expiresInSeconds) * 1000
    });
    return flowId;
  }

  /** The device code for a flow, only for the account that started it. */
  lookup(flowId: string, accountId: string): string | undefined {
    const flow = this.flows.get(flowId);
    if (!flow) return undefined;
    if (flow.expiresAt <= this.now()) {
      this.flows.delete(flowId);
      return undefined;
    }
    if (flow.accountId !== accountId) return undefined;
    return flow.deviceCode;
  }

  consume(flowId: string): void {
    this.flows.delete(flowId);
  }

  prune(): number {
    const now = this.now();
    for (const [flowId, flow] of this.flows) {
      if (flow.expiresAt <= now) this.flows.delete(flowId);
    }
    return this.flows.size;
  }

  get size(): number {
    return this.flows.size;
  }
}

const ENCRYPTED_PREFIX = "enc:v1:";

function resolveConnectionsKey(
  explicit: string | Buffer | undefined,
  env: Record<string, string | undefined>
): Buffer {
  const fromBase64 = (name: string, value: string): Buffer => {
    const key = Buffer.from(value.trim(), "base64");
    if (key.length !== 32) {
      throw new Error(
        name + " must be base64 for 32 bytes (openssl rand -base64 32); " +
          "refusing to store connection tokens without a valid encryption key"
      );
    }
    return key;
  };
  if (explicit !== undefined) {
    return Buffer.isBuffer(explicit) ? explicit : fromBase64("connections key", explicit);
  }
  for (const name of ["BLUD_CONNECTIONS_KEY", "BLUD_WORKSPACE_ENV_KEY", "BLUD_BACKUP_KEY"]) {
    const value = env[name];
    if (value && value.trim().length > 0) return fromBase64(name, value);
  }
  const apiKey = env.BLUD_API_KEY;
  if (apiKey && apiKey.trim().length > 0) {
    return createHash("sha256").update("blud-connections-v1\0" + apiKey).digest();
  }
  const production = env.NODE_ENV === "production" || env.BLUD_MULTI_ACCOUNT === "1";
  const devOrTest =
    env.NODE_ENV === "development" || env.NODE_ENV === "test" || Boolean(env.NODE_TEST_CONTEXT);
  if (!production && devOrTest) {
    return createHash("sha256").update("blud-connections-DEV-ONLY-public-key").digest();
  }
  throw new Error(
    "no encryption key for connection tokens: set BLUD_CONNECTIONS_KEY " +
      "(base64 for 32 bytes, openssl rand -base64 32) or BLUD_API_KEY. " +
      "Refusing to store OAuth tokens in plaintext."
  );
}

export class Connections {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  private onCredentialChanged: OnCredentialChanged | null;

  constructor(
    path: string,
    options: {
      key?: string | Buffer;
      env?: Record<string, string | undefined>;
      onCredentialChanged?: OnCredentialChanged;
    } = {}
  ) {
    this.onCredentialChanged = options.onCredentialChanged ?? null;
    this.key = resolveConnectionsKey(options.key, options.env ?? process.env);
    this.db = new DatabaseSync(path);
    // WAL + small page cache (see store_sqlite.ts). synchronous
    // stays FULL: token writes are rare and worth the fsync.
    applySqliteMemoryPragmas(this.db);
    this.db.exec("PRAGMA secure_delete = ON");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS connections (" +
        "account_id TEXT NOT NULL, provider TEXT NOT NULL, token TEXT NOT NULL, " +
        "login TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '', connected_at TEXT NOT NULL, " +
        "stale_at TEXT, last_verified_at TEXT, " +
        "PRIMARY KEY (account_id, provider))"
    );
    // Additive migrations for databases created before stale marking /
    // last-verified stamping: nullable columns, no row rewrite. A
    // restored snapshot with the old schema gains the columns here;
    // existing rows keep working with last_verified_at NULL.
    const columns = this.db.prepare("PRAGMA table_info(connections)").all() as unknown as {
      name: string;
    }[];
    for (const column of ["stale_at", "last_verified_at"]) {
      if (!columns.some((existing) => existing.name === column)) {
        this.db.exec("ALTER TABLE connections ADD COLUMN " + column + " TEXT");
      }
    }
    this.migratePlaintext();
  }

  /**
   * Wire (or clear, with null) the persistence hook after
   * construction — the composition root builds Connections before
   * the backup snapshotter exists. See OnCredentialChanged.
   */
  setOnCredentialChanged(listener: OnCredentialChanged | null): void {
    this.onCredentialChanged = listener;
  }

  /** Fire the hook after a landed write; listener faults never propagate. */
  private emitCredentialChanged(
    accountId: string,
    provider: string,
    reason: CredentialChangeReason
  ): void {
    const listener = this.onCredentialChanged;
    if (!listener) return;
    try {
      const result = listener({ accountId, provider, reason });
      if (result && typeof result.catch === "function") {
        result.catch(() => undefined);
      }
    } catch {
      // Snapshot/persistence listeners must not break the user flow.
    }
  }

  private encrypt(accountId: string, provider: string, token: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(accountId + "\0" + provider, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return (
      ENCRYPTED_PREFIX +
      iv.toString("base64") + ":" +
      cipher.getAuthTag().toString("base64") + ":" +
      ciphertext.toString("base64")
    );
  }

  private decrypt(accountId: string, provider: string, stored: string): string {
    const parts = stored.slice(ENCRYPTED_PREFIX.length).split(":");
    if (parts.length !== 3) {
      throw new Error("stored connection token is corrupt (bad encryption format); reconnect the provider");
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(parts[0] as string, "base64"));
      decipher.setAAD(Buffer.from(accountId + "\0" + provider, "utf8"));
      decipher.setAuthTag(Buffer.from(parts[1] as string, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(parts[2] as string, "base64")),
        decipher.final()
      ]).toString("utf8");
    } catch {
      throw new Error(
        "stored connection token cannot be decrypted (encryption key changed? " +
          "set BLUD_CONNECTIONS_KEY to the original key or reconnect the provider)"
      );
    }
  }

  /** Encrypt any legacy plaintext rows in place; purge the old pages. */
  private migratePlaintext(): void {
    const rows = this.db
      .prepare("SELECT account_id, provider, token FROM connections")
      .all() as unknown as { account_id: string; provider: string; token: string }[];
    const legacy = rows.filter((row) => !row.token.startsWith(ENCRYPTED_PREFIX));
    if (legacy.length === 0) return;
    this.db.exec("BEGIN");
    try {
      const update = this.db.prepare(
        "UPDATE connections SET token = ? WHERE account_id = ? AND provider = ?"
      );
      for (const row of legacy) {
        update.run(this.encrypt(row.account_id, row.provider, row.token), row.account_id, row.provider);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    // Rebuild so migrated plaintext does not survive in free pages/WAL.
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.db.exec("VACUUM");
    } catch {
      // Best effort: rows are ciphertext either way.
    }
  }

  private row(accountId: string, provider: string): Row | undefined {
    return this.db
      .prepare("SELECT provider, token, login, scopes, connected_at, stale_at, last_verified_at FROM connections WHERE account_id = ? AND provider = ?")
      .get(accountId, provider) as unknown as Row | undefined;
  }

  token(accountId: string, provider: string): string | undefined {
    const row = this.row(accountId, provider);
    if (!row) return undefined;
    if (!row.token.startsWith(ENCRYPTED_PREFIX)) {
      // Plaintext row that appeared after construction (restore from
      // an old snapshot, manual insert): encrypt it now, then return.
      this.db
        .prepare("UPDATE connections SET token = ? WHERE account_id = ? AND provider = ?")
        .run(this.encrypt(accountId, provider, row.token), accountId, provider);
      return row.token;
    }
    return this.decrypt(accountId, provider, row.token);
  }

  get(accountId: string, provider: string): Connection | undefined {
    const row = this.row(accountId, provider);
    if (!row) return undefined;
    const stale = Boolean(row.stale_at);
    return {
      provider: row.provider,
      login: row.login,
      scopes: row.scopes ? row.scopes.split(",").filter(Boolean) : [],
      connectedAt: row.connected_at,
      ...(row.last_verified_at ? { lastVerifiedAt: row.last_verified_at } : {}),
      stale,
      needsReconnect: stale
    };
  }

  /**
   * Provider ids with a stored connection for this account — one
   * indexed query, token column untouched (no decrypt, no refresh).
   * The agent uses this to decide which connector tools to offer;
   * the credential itself is only read when a tool actually runs.
   */
  connectedProviderIds(accountId: string): string[] {
    const rows = this.db
      .prepare("SELECT provider FROM connections WHERE account_id = ?")
      .all(accountId) as unknown as { provider: string }[];
    return rows.map((row) => row.provider);
  }

  status(accountId: string): ProviderStatus[] {
    return PROVIDERS.map((provider) => {
      const connection = this.get(accountId, provider);
      return {
        provider,
        connected: Boolean(connection),
        login: connection?.login ?? null,
        stale: connection?.stale ?? false,
        needsReconnect: connection?.needsReconnect ?? false,
        ...(connection?.lastVerifiedAt
          ? { lastVerifiedAt: connection.lastVerifiedAt }
          : {})
      };
    });
  }

  /**
   * Store a credential for any connector id (github, notion, slack, …;
   * see the catalog in @blud/core/tools/connectors.js). PROVIDERS above
   * stays the legacy /v1/connections status list; the connectors
   * catalog derives its own per-account status from get().
   */
  set(
    accountId: string,
    provider: string,
    token: string,
    login: string,
    scopes: string[] = [],
    options: { reason?: CredentialChangeReason } = {}
  ): Connection {
    const reason = options.reason ?? "connected";
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at, stale_at, last_verified_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?) " +
          "ON CONFLICT(account_id, provider) DO UPDATE SET token = excluded.token, login = excluded.login, " +
          "scopes = excluded.scopes, stale_at = NULL, last_verified_at = excluded.last_verified_at, " +
          // A genuine (re)connect restarts "connected since"; a refresh
          // or Test re-store of the same grant must not.
          "connected_at = CASE WHEN ? THEN excluded.connected_at ELSE connections.connected_at END"
      )
      .run(
        accountId,
        provider,
        this.encrypt(accountId, provider, token),
        login,
        scopes.join(","),
        now,
        now,
        reason === "connected" ? 1 : 0
      );
    this.emitCredentialChanged(accountId, provider, reason);
    const stored = this.get(accountId, provider) as Connection;
    return stored;
  }

  /**
   * Compare-and-swap credential replace: overwrite the row ONLY if it
   * still holds exactly `expectedToken`. Refresh/Test complete
   * asynchronously while the user may disconnect or reconnect the
   * same connector; a plain set() would resurrect a disconnected
   * credential or clobber the newer grant with the older rotation.
   * The read-compare-write is one synchronous turn on this process's
   * single SQLite connection, so no other writer can interleave.
   * Returns false (writing nothing, firing no hook) when the row is
   * gone or holds a different credential.
   */
  replaceCredential(
    accountId: string,
    provider: string,
    expectedToken: string,
    token: string,
    login: string,
    scopes: string[] = [],
    reason: CredentialChangeReason = "refreshed"
  ): boolean {
    const row = this.row(accountId, provider);
    if (!row) return false;
    const current = row.token.startsWith(ENCRYPTED_PREFIX)
      ? this.decrypt(accountId, provider, row.token)
      : row.token;
    if (current !== expectedToken) return false;
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE connections SET token = ?, login = ?, scopes = ?, stale_at = NULL, " +
          "last_verified_at = ? WHERE account_id = ? AND provider = ?"
      )
      .run(this.encrypt(accountId, provider, token), login, scopes.join(","), now, accountId, provider);
    this.emitCredentialChanged(accountId, provider, reason);
    return true;
  }

  /**
   * Store ONE credential across several provider rows atomically
   * (shared-grant families: the Google connectors share a single
   * OAuth grant, mirrored per row so per-provider AAD, labels and
   * connectedProviderIds keep working). One SQLite transaction:
   * either every row holds the new grant or none does. Labels are
   * per provider; scopes/reason apply to all.
   */
  setAll(
    accountId: string,
    entries: { provider: string; login: string }[],
    token: string,
    scopes: string[] = [],
    options: { reason?: CredentialChangeReason } = {}
  ): void {
    const reason = options.reason ?? "connected";
    this.db.exec("BEGIN");
    try {
      for (const entry of entries) {
        const now = new Date().toISOString();
        this.db
          .prepare(
            "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at, stale_at, last_verified_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?) " +
              "ON CONFLICT(account_id, provider) DO UPDATE SET token = excluded.token, login = excluded.login, " +
              "scopes = excluded.scopes, stale_at = NULL, last_verified_at = excluded.last_verified_at, " +
              "connected_at = CASE WHEN ? THEN excluded.connected_at ELSE connections.connected_at END"
          )
          .run(
            accountId,
            entry.provider,
            this.encrypt(accountId, entry.provider, token),
            entry.login,
            scopes.join(","),
            now,
            now,
            reason === "connected" ? 1 : 0
          );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    for (const entry of entries) {
      this.emitCredentialChanged(accountId, entry.provider, reason);
    }
  }

  /**
   * CAS replace across a shared-grant family: every listed row must
   * still hold exactly `expectedToken` (a missing row means a
   * concurrent disconnect won; never resurrect it), then all rows move to the
   * new credential in one transaction. False (writing nothing) when
   * any existing row holds a different credential — a concurrent
   * reconnect/disconnect wins over a refresh rotation.
   */
  replaceAll(
    accountId: string,
    entries: { provider: string; login: string }[],
    expectedToken: string,
    token: string,
    scopes: string[] = [],
    reason: CredentialChangeReason = "refreshed"
  ): boolean {
    for (const entry of entries) {
      const row = this.row(accountId, entry.provider);
      if (!row) return false;
      const current = row.token.startsWith(ENCRYPTED_PREFIX)
        ? this.decrypt(accountId, entry.provider, row.token)
        : row.token;
      if (current !== expectedToken) return false;
    }
    this.setAll(accountId, entries, token, scopes, { reason });
    return true;
  }

  /** Remove several provider rows atomically; returns rows removed. */
  removeAll(accountId: string, providers: string[]): number {
    let removed = 0;
    this.db.exec("BEGIN");
    try {
      for (const provider of providers) {
        const result = this.db
          .prepare("DELETE FROM connections WHERE account_id = ? AND provider = ?")
          .run(accountId, provider);
        removed += Number(result.changes);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (removed > 0) {
      for (const provider of providers) {
        this.emitCredentialChanged(accountId, provider, "disconnected");
      }
    }
    return removed;
  }

  /**
   * Record that the provider rejected the stored token (GitHub 401 /
   * bad credentials, or an unreadable stored token): status then
   * reports stale/needsReconnect until a fresh token is set.
   * Idempotent — the first stale instant is kept. Returns whether a
   * connection row exists to mark.
   */
  markStale(accountId: string, provider: string): boolean {
    // Transition-only write: the first stale instant is kept and the
    // hook fires once, not on every repeated rejection.
    const result = this.db
      .prepare(
        "UPDATE connections SET stale_at = ? WHERE account_id = ? AND provider = ? AND stale_at IS NULL"
      )
      .run(new Date().toISOString(), accountId, provider);
    if (Number(result.changes) > 0) {
      this.emitCredentialChanged(accountId, provider, "stale");
      return true;
    }
    return Boolean(this.row(accountId, provider));
  }

  /** Clear the stale mark after a live re-verification succeeds. */
  clearStale(accountId: string, provider: string): boolean {
    const wasStale = Boolean(this.row(accountId, provider)?.stale_at);
    const result = this.db
      .prepare(
        "UPDATE connections SET stale_at = NULL, last_verified_at = ? WHERE account_id = ? AND provider = ?"
      )
      .run(new Date().toISOString(), accountId, provider);
    if (Number(result.changes) === 0) return false;
    if (wasStale) this.emitCredentialChanged(accountId, provider, "verified");
    return true;
  }

  remove(accountId: string, provider: string): boolean {
    const result = this.db.prepare("DELETE FROM connections WHERE account_id = ? AND provider = ?").run(accountId, provider);
    const removed = Number(result.changes) > 0;
    if (removed) this.emitCredentialChanged(accountId, provider, "disconnected");
    return removed;
  }

  /** Drop every connection for an account (account deletion). */
  clear(accountId: string): void {
    const providers = this.connectedProviderIds(accountId);
    this.db.prepare("DELETE FROM connections WHERE account_id = ?").run(accountId);
    for (const provider of providers) {
      this.emitCredentialChanged(accountId, provider, "disconnected");
    }
  }
}

/** Every GitHub call here is small JSON: bound time and body size. */
const GITHUB_FETCH_TIMEOUT_MS = 10_000;
const GITHUB_JSON_MAX_BYTES = 256 * 1024;

/**
 * Read a GitHub JSON body with a hard byte cap (streaming, never
 * unbounded — same discipline as backup.ts/supabase.ts). Throws on
 * an oversized or unparseable body, as response.json() did.
 */
async function readGitHubJson(response: Response): Promise<Record<string, unknown>> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > GITHUB_JSON_MAX_BYTES) {
    throw new Error("GitHub response exceeds " + GITHUB_JSON_MAX_BYTES + " byte cap (declared " + declared + ")");
  }
  let raw = "";
  if (response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > GITHUB_JSON_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("GitHub response exceeds " + GITHUB_JSON_MAX_BYTES + " byte cap");
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } else {
    raw = await response.text();
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * GET /user with a token: resolves the GitHub login, or null ONLY
 * when GitHub definitively rejects the credential (401 Bad
 * credentials). Every other failure — 403 (rate limit, abuse
 * detection, SSO enforcement), 429, 5xx, network, malformed body —
 * throws, so callers classify it as transient/unreachable and never
 * mark a healthy connection stale or tell the user to reconnect
 * over a GitHub blip.
 */
export async function verifyGitHubToken(token: string): Promise<GitHubUser | null> {
  const response = await fetch(GITHUB_API + "/user", {
    headers: { ...GITHUB_HEADERS, authorization: "Bearer " + token },
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS)
  });
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("GitHub /user answered " + response.status);
  }
  const body = (await readGitHubJson(response)) as Omit<GitHubUser, "scopes">;
  if (typeof body.login !== "string" || body.login.length === 0) {
    throw new Error("GitHub /user answered 200 without a login");
  }
  // Classic OAuth/PAT tokens report their scopes here; fine-grained
  // tokens send no header, which records as an empty scope list.
  const scopes = (response.headers.get("x-oauth-scopes") ?? "")
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
  return { ...body, scopes };
}

/**
 * Default device-flow scope. Classic OAuth has no narrower scope that
 * still reads/writes private repos (`public_repo` would break them), so
 * `repo` stays the default and operators may override with
 * GITHUB_OAUTH_SCOPE when their deployment needs less.
 */
export const GITHUB_DEFAULT_SCOPE = "repo workflow read:org write:org user gist notifications delete_repo project read:packages";

/** Start the GitHub OAuth device flow (works with only a client id, no secret). */
export async function startGitHubDeviceFlow(
  clientId: string,
  scope: string = GITHUB_DEFAULT_SCOPE
): Promise<DeviceStart> {
  const response = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: { ...GITHUB_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ client_id: clientId, scope }),
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS)
  });
  const body = await readGitHubJson(response);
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
    }),
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS)
  });
  const body = await readGitHubJson(response);
  const error = typeof body.error === "string" ? body.error : "";
  if (error === "authorization_pending") return { state: "pending" };
  if (error === "slow_down") return { state: "slow_down" };
  if (error === "expired_token") return { state: "expired" };
  if (error === "access_denied") return { state: "denied" };
  if (error) throw new Error("GitHub device flow failed: " + (typeof body.error_description === "string" ? body.error_description : error));
  if (typeof body.access_token !== "string") throw new Error("GitHub device flow returned no access token");
  const scopes = typeof body.scope === "string" ? body.scope.split(/[\s,]+/).filter(Boolean) : [];
  // Expiring-token apps also return refresh_token + expires_in;
  // surface them so the caller can store a refreshable envelope
  // instead of a bare token that silently dies (see DevicePollResult).
  const expiresIn = Number(body.expires_in);
  return {
    state: "connected",
    token: body.access_token,
    scopes,
    ...(typeof body.refresh_token === "string" && body.refresh_token
      ? { refreshToken: body.refresh_token }
      : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0
      ? { expiresAt: Date.now() + expiresIn * 1000 }
      : {})
  };
}
