/**
 * Connectors service: the catalog/API logic behind /v1/connectors.
 *
 * OAuth only. The catalog offers exactly two kinds of entry:
 * (a) OAuth connectors whose operator app env is configured
 * (oauth.ready; GitHub is also ready with GITHUB_CLIENT_ID alone,
 * because device sign-in needs no secret), and (b) any connector
 * this account already has stored — a legacyOnly platform, a pasted
 * credential on an OAuth platform from before the OAuth-only rule,
 * or an OAuth platform whose operator env was later removed — so a
 * wired connection stays visible, testable, disconnectable and its
 * tools keep working. Everything else is hidden entirely: there are
 * no needs_setup entries in the catalog and no paste form anywhere.
 *
 * Status is derived, never stored as a claim: an entry is "connected"
 * only when an encrypted credential row exists for THIS account (it
 * got there only after a live verification), else "available" when a
 * sign-in can start now, else "needs_setup". needs_setup only ever
 * appears on a direct entry() (e.g. the disconnect response for a
 * connector that just left the catalog), never in catalog(). A stale
 * row (provider rejected the credential) stays "connected" in the
 * enum but carries stale/needsReconnect so clients prompt a
 * reconnect instead of presenting a healthy link.
 *
 * Credentials are written only through Connections.set (AES-256-GCM,
 * account+provider AAD) and are never returned, logged or included in
 * any response shape built here.
 *
 * Token lifecycle (connect once, never reconnect — per user; every
 * row, lock and refresh below is keyed by (accountId, connector), so
 * one user's revocation or provider blip can never touch another's):
 *
 *   github        device OAuth; classic app token non-expiring, no
 *                 refresh. Expiring-token apps return refresh+expiry
 *                 (pollGitHubDeviceFlow surfaces them; store an
 *                 envelope then). 401 only = stale; 403/429/5xx
 *                 are transient (verifyGitHubToken throws).
 *   notion        non-expiring integration token, no refresh.
 *   slack         bot token non-expiring unless app token-rotation
 *                 is on; then expires_in+refresh_token are stored
 *                 and refreshed like any envelope grant.
 *   gmail/calendar/drive/youtube
 *                 ONE shared Google grant (see core oauth.ts):
 *                 union scopes + include_granted_scopes, one
 *                 credential mirrored atomically across the four
 *                 rows. Connecting any one connects all four;
 *                 disconnecting any one disconnects (and revokes)
 *                 the family. ~1h access, offline refresh token
 *                 that does NOT rotate (kept when omitted).
 *   huggingface   expiring access + refresh token (kept/rotated
 *                 per response); access:<level> scope preserved
 *                 across refresh.
 *   linear        secretless PKCE (client_id only at exchange AND
 *                 refresh); expiring access + rotating refresh
 *                 when issued.
 *   trello        Atlassian 3LO, secretless PKCE public client;
 *                 1h access + rotating refresh (offline_access).
 *   calendly      secretless PKCE (S256 mandatory); expiring access
 *                 + rotating refresh, client_id only when no
 *                 secret is configured.
 *   airtable      ~1h access + single-use rotating refresh:
 *                 persisting the rotation before use is critical.
 *   asana         ~1h access + refresh token (kept when the
 *                 response does not rotate it).
 *
 * Refresh rules (freshToken): refresh ahead of expiry (5-minute
 * window absorbs clock skew + tool runtime), single-flight per
 * (account, connector) with a global concurrency cap so many users
 * expiring together cannot thundering-herd a provider, rotated
 * credential persisted (CAS, see Connections.replaceCredential)
 * BEFORE the new access token is handed out, one retry on transient
 * failure, and ONLY a definitive invalid_grant-class answer marks
 * the connection stale. Network/429/5xx/invalid_client (operator
 * config) never mark stale or disconnect anyone.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  CONNECTOR_CATALOG,
  ConnectorProblem,
  connectorDefinition,
  verifyConnectorCredential,
  type ConnectorAuth,
  type ConnectorCredentialInput,
  type ConnectorFetch,
  type ConnectorId
} from "@blud/core/tools/connectors.js";
import {
  GOOGLE_SHARED_FAMILY,
  OAUTH_PROVIDERS,
  buildAuthorizeUrl,
  encodeOAuthCredential,
  enrichOAuthGrant,
  exchangeOAuthCode,
  oauthProvider,
  parseOAuthCredential,
  refreshOAuthToken,
  revokeOAuthToken
} from "@blud/core/tools/oauth.js";
import type { Connections } from "./connections.js";

export type ConnectorStatus = "connected" | "available" | "needs_setup";

/**
 * How a client should present the primary connect action: "oauth"
 * for OAuth sign-in (GitHub device sign-in included), "legacy" for a
 * legacyOnly platform that takes no new connections — clients show
 * no connect action for it, only test/disconnect when connected.
 */
export type ConnectorConnectMethod = "oauth" | "legacy";

/** Operator OAuth app state for one connector (never any secret value). */
export interface ConnectorOAuthInfo {
  /**
   * A sign-in can start now: both operator env vars are set, or —
   * GitHub only — GITHUB_CLIENT_ID alone, for device sign-in.
   */
  ready: boolean;
  /** GitHub only: device sign-in is the flow that needs no secret. */
  deviceFlow?: true;
  /** GitHub with client id but no secret: only device sign-in can
   * start; clients must route there, not to oauth/start. */
  deviceOnly?: true;
  /** Where the operator registers the OAuth app. */
  appUrl: string;
  /** Callback path to register as the app's redirect URI (on this origin). */
  redirectPath: string;
  /** Env var names the operator must set: [clientIdEnv, clientSecretEnv]. */
  env: string[];
  /** The flow needs a shop domain from the user before it can start. */
  needsShop?: boolean;
}

export interface ConnectorCatalogEntry {
  id: ConnectorId;
  name: string;
  description: string;
  icon: string;
  auth: ConnectorAuth;
  status: ConnectorStatus;
  setupSteps: string[];
  /**
   * True for the three platforms with no OAuth flow (plaid, render,
   * openai_compatible): no new connections, but an
   * already-stored credential keeps working until disconnected.
   */
  legacy: boolean;
  /** Present only when connected: who the credential belongs to. */
  accountLabel?: string;
  /** Hugging Face only: the token's detected access level. */
  accessLevel?: "read" | "write" | "admin";
  /** Plain warning when access is below what the connector needs. */
  accessWarning?: string;
  /** Agent tools available once connected (real registered tools). */
  tools: string[];
  /** Primary connect action: OAuth sign-in, or none ("legacy"). */
  connectMethod: ConnectorConnectMethod;
  /** OAuth app state, or null when this connector has no OAuth flow. */
  oauth: ConnectorOAuthInfo | null;
  /** Stored credential was rejected by the provider; reconnect needed. */
  stale: boolean;
  needsReconnect: boolean;
  /**
   * Shared-grant family members (Google): connecting/disconnecting
   * this connector connects/disconnects these too. Clients must say
   * so in the disconnect confirmation.
   */
  sharedWith?: string[];
  connectedAt?: string;
  /**
   * When the stored credential was last proven good (connect,
   * refresh, or Test). "connected" rests on the stored row + this
   * stamp, never on a live probe at catalog time.
   */
  lastVerifiedAt?: string;
}

export interface ConnectorTestResult {
  id: ConnectorId;
  ok: boolean;
  status: ConnectorStatus;
  accountLabel?: string;
  accessLevel?: "read" | "write" | "admin";
  accessWarning?: string;
  stale: boolean;
  needsReconnect: boolean;
  /** Classified failure when ok is false. */
  code?: string;
  message?: string;
  action?: string;
  retryable?: boolean;
}

/**
 * Internal freshToken outcome. Test needs the distinction a bare
 * token cannot carry: a transient refresh failure over an expired
 * access token must not be probed (the inevitable 401 would falsely
 * mark a healthy grant stale), and a dead grant must short-circuit
 * to the reconnect state.
 */
interface FreshTokenResult {
  token?: string;
  outcome:
    | "none"
    | "current"
    | "refreshed"
    | "superseded"
    | "expired_no_refresh"
    | "refresh_dead"
    | "refresh_transient"
    | "refresh_unavailable";
  /** Recorded access-token expiry has passed (our clock). */
  accessExpired: boolean;
}

/** HTTP-shaped failure for the route layer; message is user-safe. */
export class ConnectorServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly action?: string;
  readonly retryable: boolean;
  readonly detail?: string;
  /** oauth_not_configured: where the operator registers the OAuth app. */
  readonly appUrl?: string;
  /** oauth_not_configured: env var names the operator must set. */
  readonly env?: string[];

  constructor(
    status: number,
    code: string,
    message: string,
    options: {
      action?: string;
      retryable?: boolean;
      detail?: string;
      appUrl?: string;
      env?: string[];
    } = {}
  ) {
    super(message);
    this.name = "ConnectorServiceError";
    this.status = status;
    this.code = code;
    if (options.action) this.action = options.action;
    this.retryable = options.retryable ?? false;
    if (options.detail) this.detail = options.detail;
    if (options.appUrl) this.appUrl = options.appUrl;
    if (options.env) this.env = options.env;
  }
}

export interface ConnectorServiceDeps {
  connections: Connections;
  /** Operator env (config.env): decides which OAuth apps are offered. */
  env: Record<string, string | undefined>;
  /** Provider fetch seam for tests; defaults to the SSRF-guarded fetch. */
  fetchFn?: ConnectorFetch;
  /**
   * GitHub verification seam (the server's existing injectable GitHub
   * API): resolves login+scopes, or null when GitHub rejects the token.
   */
  verifyGitHubToken: (token: string) => Promise<{ login: string; scopes: string[] } | null>;
  log?: (message: string) => void;
  /** Clock seam for OAuth state expiry / token refresh tests. */
  now?: () => number;
  /** Sleep seam for the transient-refresh retry delay. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Global cap on simultaneous provider refresh calls across ALL
   * users/connectors (default 8): per-(user, connector) refresh is
   * already single-flight, this stops a many-user expiry wave from
   * bursting a provider into 429s. Excess refreshes queue FIFO.
   */
  maxConcurrentRefreshes?: number;
}

/** One in-flight OAuth authorization, bound to its account by state. */
interface OAuthPending {
  accountId: string;
  id: ConnectorId;
  verifier?: string;
  shop?: string;
  /** Exact redirect URI sent at authorize; reused at exchange. */
  redirectUri: string;
  /** Web starts bind the callback to the initiating browser cookie. */
  browserBound?: boolean;
  expiresAt: number;
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
/**
 * Refresh this far ahead of recorded expiry. Five minutes absorbs
 * clock skew in both directions (our clock behind the provider's
 * would otherwise hand out an already-dead token; ahead would
 * refresh early, which is harmless) plus the runtime of the tool
 * call the token is being fetched for.
 */
export const OAUTH_REFRESH_WINDOW_MS = 5 * 60 * 1000;
/** One retry after this delay on a transient refresh failure. */
const OAUTH_REFRESH_RETRY_DELAY_MS = 400;

/**
 * Refresh-failure classes. Only "dead" (the grant itself is gone:
 * invalid_grant / invalid_token / revoked, on a 4xx) may mark a
 * connection stale. "transient" (network, 429, 5xx) and "config"
 * (invalid_client / unauthorized_client / other 4xx: operator app
 * problem, not the user's grant) must never flip connection state.
 * Detail comes from core oauthProblem: "status <n> <code>" or
 * "network", never a credential.
 */
type RefreshFailureKind = "dead" | "transient" | "config";

const DEAD_GRANT_CODES = new Set([
  "invalid_grant",
  "invalid_token",
  // Slack token-rotation / GitHub expiring-token spellings.
  "invalid_refresh_token",
  "bad_refresh_token",
  "token_revoked",
  "revoked_token",
  "revoked"
]);

function classifyRefreshFailure(error: unknown): RefreshFailureKind {
  const detail =
    error instanceof ConnectorProblem && error.detail ? error.detail : "";
  if (detail === "network") return "transient";
  const match = /^status (\d{3})(?:\s+(\S+))?/.exec(detail);
  if (!match) return "config";
  const status = Number(match[1]);
  const code = match[2] ?? "";
  // A 429/5xx is a provider blip even if its body names a grant
  // error; only a definitive 4xx rejection kills the grant.
  if (status === 429 || status >= 500) return "transient";
  if (DEAD_GRANT_CODES.has(code)) return "dead";
  return "config";
}

/** Split an OAuth scope string ("a b,c") into stored scope names. */
function splitScopes(scope: string | undefined): string[] {
  return (scope ?? "").split(/[\s,]+/).filter(Boolean);
}

/** Shared-grant family for a connector, or null (Google only). */
function sharedFamily(id: string): readonly ConnectorId[] | null {
  return (GOOGLE_SHARED_FAMILY as readonly string[]).includes(id)
    ? GOOGLE_SHARED_FAMILY
    : null;
}

/** Lock key: family members serialize against each other. */
function lockId(id: string): string {
  return sharedFamily(id) ? "google-shared-grant" : id;
}

/** Normalize a user-entered Shopify shop to its myshopify.com domain. */
function normalizeShop(raw: string | undefined): string | undefined {
  const shop = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  const domain = shop && !shop.includes(".") ? shop + ".myshopify.com" : shop;
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain) ? domain : undefined;
}

/** Access level + read-only warning from stored HF scopes ("access:<level>"). */
function hfAccessFields(scopes: string[]): {
  accessLevel: "read" | "write" | "admin";
  accessWarning?: string;
} {
  const level = scopes.includes("access:admin")
    ? "admin"
    : scopes.includes("access:write")
      ? "write"
      : "read";
  return {
    accessLevel: level,
    ...(level === "read"
      ? {
          accessWarning:
            "This connection is read-only: search and inspection work, but creating repos, uploading and changing settings need write/admin access. Reconnect via OAuth granting write/admin to enable writes."
        }
      : {})
  };
}

export class ConnectorService {
  private readonly deps: ConnectorServiceDeps;
  /** In-flight OAuth states (single-use, 10-minute expiry, in-memory). */
  private readonly pending = new Map<string, OAuthPending>();
  /** Per-(account, connector) serialization for refresh/test/disconnect/store. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Global refresh concurrency cap state (see maxConcurrentRefreshes). */
  private refreshInFlight = 0;
  private readonly refreshWaiters: Array<() => void> = [];

  private withLock<T>(accountId: string, id: string, run: () => Promise<T>): Promise<T> {
    const key = accountId + "\u0000" + id;
    const prior = this.locks.get(key) ?? Promise.resolve();
    const next = prior.then(run, run);
    this.locks.set(key, next);
    return next.finally(() => {
      if (this.locks.get(key) === next) this.locks.delete(key);
    });
  }

  /**
   * Run one provider refresh call under the global cap. Callers
   * already hold their per-(account, connector) lock, so the same
   * user's refresh is single-flight; this only bounds how many
   * DIFFERENT users/connectors hit providers at once.
   */
  private async withRefreshSlot<T>(run: () => Promise<T>): Promise<T> {
    const cap = Math.max(1, this.deps.maxConcurrentRefreshes ?? 8);
    if (this.refreshInFlight >= cap) {
      await new Promise<void>((resolve) => this.refreshWaiters.push(resolve));
    } else {
      this.refreshInFlight += 1;
    }
    try {
      return await run();
    } finally {
      const next = this.refreshWaiters.shift();
      if (next) {
        // Hand the slot straight to the next waiter (count unchanged).
        next();
      } else {
        this.refreshInFlight -= 1;
      }
    }
  }

  constructor(deps: ConnectorServiceDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** OAuth app info for the catalog, or null without an OAuth provider. */
  private oauthInfo(id: ConnectorId): ConnectorOAuthInfo | null {
    const provider = oauthProvider(id);
    if (!provider) return null;
    // Discord/Telegram tools act as the operator bot, whose token
    // the OAuth exchange never returns: the bot token env must also
    // be set or the connector stays hidden, never a dead Connect.
    const botEnv =
      id === "discord" ? "DISCORD_BOT_TOKEN" : id === "telegram" ? "TELEGRAM_BOT_TOKEN" : null;
    const env = [
      provider.clientIdEnv,
      provider.clientSecretEnv,
      ...(botEnv ? [botEnv] : [])
    ];
    const clientId = (this.deps.env[provider.clientIdEnv] ?? "").trim();
    const clientSecret = (this.deps.env[provider.clientSecretEnv] ?? "").trim();
    const botToken = botEnv ? (this.deps.env[botEnv] ?? "").trim() : "";
    return {
      // GitHub device sign-in needs only the client id; secret-
      // optional providers (Linear/Trello/Calendly/Todoist public-
      // client PKCE) also connect with the client id alone. Every
      // other flow needs the secret too (Discord/Telegram
      // additionally need the operator bot token).
      ready:
        id === "github"
          ? clientId.length > 0
          : Boolean(
              clientId &&
                (clientSecret || provider.secretOptional) &&
                (!botEnv || botToken)
            ),
      ...(id === "github" ? { deviceFlow: true as const } : {}),
      ...(id === "github" && clientId && !clientSecret
        ? { deviceOnly: true as const }
        : {}),
      appUrl: provider.appUrl,
      redirectPath: "/v1/connectors/" + id + "/oauth/callback",
      env,
      ...(provider.needsShop ? { needsShop: true } : {})
    };
  }

  /**
   * The OAuth provider + operator credentials, or the classified
   * failure clients render as operator setup guidance. A connector
   * with no OAuth flow is a plain 400; a flow whose operator app env
   * is missing is 409 oauth_not_configured carrying appUrl + env
   * names (never values) so the operator can see the exact setup.
   * There is no pasted-key fallback.
   */
  private requireOAuth(id: ConnectorId): {
    provider: NonNullable<ReturnType<typeof oauthProvider>>;
    clientId: string;
    clientSecret: string;
  } {
    const provider = oauthProvider(id);
    if (!provider) {
      throw new ConnectorServiceError(
        400,
        "oauth_not_supported",
        (connectorDefinition(id)?.name ?? id) +
          " does not offer OAuth sign-in, so new connections are not available. " +
          "An existing connection keeps working until you disconnect it."
      );
    }
    const clientId = (this.deps.env[provider.clientIdEnv] ?? "").trim();
    const clientSecret = (this.deps.env[provider.clientSecretEnv] ?? "").trim();
    if (!clientId || (!clientSecret && !provider.secretOptional)) {
      throw new ConnectorServiceError(
        409,
        "oauth_not_configured",
        "OAuth sign-in for " + (connectorDefinition(id)?.name ?? id) +
          " needs an operator-registered app: set " + provider.clientIdEnv +
          (provider.secretOptional
            ? " on the server (the client secret is optional for this provider), then try again."
            : " and " + provider.clientSecretEnv + " on the server, then try again.") +
          (id === "github" && clientId
            ? " GitHub device sign-in is available instead."
            : ""),
        { appUrl: provider.appUrl, env: [provider.clientIdEnv, provider.clientSecretEnv] }
      );
    }
    const botEnv =
      id === "discord" ? "DISCORD_BOT_TOKEN" : id === "telegram" ? "TELEGRAM_BOT_TOKEN" : null;
    if (botEnv && !(this.deps.env[botEnv] ?? "").trim()) {
      throw new ConnectorServiceError(
        409,
        "oauth_not_configured",
        "OAuth sign-in for " +
          (connectorDefinition(id)?.name ?? id) +
          " needs the operator bot token: set " +
          botEnv +
          " on the server, then try again.",
        {
          appUrl: provider.appUrl,
          env: [provider.clientIdEnv, provider.clientSecretEnv, botEnv]
        }
      );
    }
    return { provider, clientId, clientSecret };
  }

  /**
   * Migrate/heal the Google family to one shared credential.
   * Pre-shared-grant rows hold separate grants of which only the
   * newest consent is still valid at Google (siblings were
   * invalidated), so the newest non-stale readable row wins and is
   * mirrored to every member, preserving per-member labels. Rows
   * already holding one identical credential are left untouched
   * (including stale flags: a dead shared grant stays honestly
   * stale until reconnect). No-op when nothing is stored.
   */
  private healSharedFamily(accountId: string): void {
    const rows = GOOGLE_SHARED_FAMILY.map((member) => ({
      member,
      connection: this.deps.connections.get(accountId, member)
    })).filter((row) => row.connection !== undefined);
    if (rows.length === 0) return;
    const readable = rows.flatMap((row) => {
      try {
        const token = this.deps.connections.token(accountId, row.member);
        return token ? [{ ...row, token }] : [];
      } catch {
        return []; // corrupt row: a readable sibling still heals it
      }
    });
    if (readable.length === 0) return;
    const stamp = (row: (typeof readable)[number]): string =>
      row.connection?.lastVerifiedAt ?? row.connection?.connectedAt ?? "";
    const winner = [...readable].sort((a, b) =>
      a.connection?.stale === b.connection?.stale
        ? stamp(b).localeCompare(stamp(a))
        : a.connection?.stale
          ? 1
          : -1
    )[0] as (typeof readable)[number];
    const uniform =
      rows.length === GOOGLE_SHARED_FAMILY.length &&
      readable.length === rows.length &&
      readable.every((row) => row.token === winner.token);
    if (uniform) return;
    const scopes = [
      ...new Set([
        ...splitScopes(oauthProvider(winner.member)?.scopes),
        ...rows.flatMap((row) => row.connection?.scopes ?? [])
      ])
    ];
    this.deps.connections.setAll(
      accountId,
      GOOGLE_SHARED_FAMILY.map((member) => ({
        provider: member,
        login:
          rows.find((row) => row.member === member)?.connection?.login ??
          (winner.connection as { login: string }).login
      })),
      winner.token,
      scopes,
      { reason: "verified" }
    );
    if (winner.connection?.stale) this.markFamilyStale(accountId, winner.member);
  }

  /** Mark every family row stale (the shared grant is dead). */
  private markFamilyStale(accountId: string, id: string): void {
    const family = sharedFamily(id);
    if (!family) {
      this.deps.connections.markStale(accountId, id);
      return;
    }
    for (const member of family) this.deps.connections.markStale(accountId, member);
  }

  /**
   * One connector's truthful status for this account. Direct entry()
   * works for every known connector — including one the catalog
   * hides (unconfigured OAuth, or legacyOnly and not connected),
   * which reports needs_setup with oauth.ready/legacy saying why —
   * because disconnect/test responses and internal callers need the
   * real state even when the connector is not offered. Catalog
   * visibility is catalog()'s filter, not entry()'s.
   */
  entry(accountId: string, id: ConnectorId): ConnectorCatalogEntry {
    const definition = connectorDefinition(id);
    if (!definition) {
      throw new ConnectorServiceError(404, "connector_unknown", "Unknown connector: " + id);
    }
    if (sharedFamily(id)) this.healSharedFamily(accountId);
    const connection = this.deps.connections.get(accountId, id);
    const oauth = this.oauthInfo(id);
    const status: ConnectorStatus = connection
      ? "connected"
      : oauth?.ready
        ? "available"
        : "needs_setup";
    return {
      id: definition.id,
      name: definition.name,
      description: definition.description,
      icon: definition.icon,
      auth: definition.auth,
      status,
      setupSteps: definition.setupSteps,
      legacy: definition.legacyOnly === true,
      ...(connection
        ? {
            accountLabel: connection.login,
            connectedAt: connection.connectedAt,
            ...(connection.lastVerifiedAt
              ? { lastVerifiedAt: connection.lastVerifiedAt }
              : {})
          }
        : {}),
      ...(connection && id === "huggingface" ? hfAccessFields(connection.scopes) : {}),
      tools: [...definition.tools],
      ...(sharedFamily(id)
        ? {
            sharedWith: GOOGLE_SHARED_FAMILY.filter((member) => member !== id).map(
              (member) => connectorDefinition(member)?.name ?? member
            )
          }
        : {}),
      connectMethod: oauth ? "oauth" : "legacy",
      oauth,
      stale: connection?.stale ?? false,
      needsReconnect: connection?.needsReconnect ?? false
    };
  }

  /**
   * The connectors offered to this account: OAuth connectors whose
   * operator app is configured, plus anything this account already
   * has stored (legacy wired connections stay manageable).
   * Unconfigured OAuth and unconnected legacyOnly connectors are hidden
   * entirely — no needs_setup entries, nothing to paste into.
   */
  catalog(accountId: string): ConnectorCatalogEntry[] {
    return CONNECTOR_CATALOG.map((definition) => this.entry(accountId, definition.id)).filter(
      (entry) => entry.status === "connected" || entry.oauth?.ready === true
    );
  }

  private requireDefinition(id: string): ConnectorId {
    const definition = connectorDefinition(id);
    if (!definition) {
      throw new ConnectorServiceError(404, "connector_unknown", "Unknown connector: " + id);
    }
    return definition.id;
  }

  /**
   * Pasted-credential connect is gone: OAuth only. This always
   * refuses (410 oauth_only) and stores nothing, whatever credential
   * was supplied. It stays as a method so the route can answer with
   * the classified error instead of a bare 404. New connections go
   * through startOAuth/handleOAuthCallback (or GitHub device
   * sign-in); an already-stored credential is untouched by this.
   */
  async connect(
    _accountId: string,
    id: string,
    _input?: ConnectorCredentialInput
  ): Promise<ConnectorCatalogEntry> {
    const connectorId = this.requireDefinition(id);
    const definition = connectorDefinition(connectorId);
    throw new ConnectorServiceError(
      410,
      "oauth_only",
      definition?.legacyOnly
        ? (definition?.name ?? connectorId) +
            " has no OAuth sign-in, so new connections are no longer available. " +
            "An existing connection keeps working until you disconnect it."
        : (definition?.name ?? connectorId) +
            " connects with OAuth sign-in only — pasted tokens and keys are no longer accepted. " +
            "Use Connect in Settings → Connectors.",
      { action: "connect_" + connectorId }
    );
  }

  /**
   * Re-verify the stored credential live. Auth rejection marks the
   * connection stale; success clears staleness and refreshes the
   * account label. Transient failures change nothing.
   */
  async test(accountId: string, id: string): Promise<ConnectorTestResult> {
    const connectorId = this.requireDefinition(id);
    return this.withLock(accountId, lockId(connectorId), () => this.testLocked(accountId, connectorId));
  }

  private async testLocked(
    accountId: string,
    connectorId: ConnectorId
  ): Promise<ConnectorTestResult> {
    if (sharedFamily(connectorId)) this.healSharedFamily(accountId);
    const connection = this.deps.connections.get(accountId, connectorId);
    if (!connection) {
      throw new ConnectorServiceError(
        409,
        "connector_not_connected",
        (connectorDefinition(connectorId)?.name ?? connectorId) +
          " is not connected for this account.",
        { action: "connect_" + connectorId }
      );
    }
    const name = connectorDefinition(connectorId)?.name ?? connectorId;
    let fresh: FreshTokenResult;
    try {
      // Refresh an expiring OAuth grant first, so a healthy connection
      // is never marked stale just for an aged access token.
      fresh = await this.freshTokenLocked(accountId, connectorId);
    } catch (error) {
      // Only an unreadable stored credential (corrupt row / rotated
      // encryption key) is a stale connection; any other fault is
      // ours, not the grant's, and must not flip state.
      const message = error instanceof Error ? error.message : String(error);
      if (!/cannot be decrypted|corrupt/.test(message)) throw error;
      this.markFamilyStale(accountId, connectorId);
      this.deps.log?.(
        "connector " + connectorId + " stored credential unreadable: " + message
      );
      return {
        id: connectorId,
        ok: false,
        status: "connected",
        accountLabel: connection.login,
        stale: true,
        needsReconnect: true,
        code: connectorId + "_reconnect",
        message: "Your " + name + " connection needs to be reconnected in Settings.",
        action: "reconnect_" + connectorId,
        retryable: false
      };
    }
    if (fresh.outcome === "refresh_dead") {
      // Definitive invalid_grant-class answer; freshTokenLocked has
      // already marked stale. Verifying the dead access token would
      // only add a misleading second failure.
      return {
        id: connectorId,
        ok: false,
        status: "connected",
        accountLabel: connection.login,
        stale: true,
        needsReconnect: true,
        code: connectorId + "_reconnect",
        message: "Your " + name + " connection needs to be reconnected in Settings.",
        action: "reconnect_" + connectorId,
        retryable: false
      };
    }
    if (
      (fresh.outcome === "refresh_transient" ||
        fresh.outcome === "refresh_unavailable") &&
      fresh.accessExpired
    ) {
      // Refresh could not run (provider blip / operator config) and
      // the access token is already expired: probing it would 401
      // and falsely mark a healthy grant stale. Report retryable,
      // change nothing. (When the access token is still valid, fall
      // through and verify with it.)
      return {
        id: connectorId,
        ok: false,
        status: "connected",
        accountLabel: connection.login,
        stale: connection.stale,
        needsReconnect: connection.needsReconnect,
        code: connectorId + "_unreachable",
        message: name + " could not be reached just now — try again in a moment.",
        retryable: true
      };
    }
    const stored = fresh.token;
    if (!stored) {
      // Row vanished between get and token (concurrent disconnect).
      throw new ConnectorServiceError(409, "connector_not_connected", "That connector was just disconnected.", {
        action: "connect_" + connectorId
      });
    }
    try {
      const verified = await this.verify(connectorId, stored);
      // CAS re-store (label/scopes/last-verified): if the user
      // disconnected or reconnected during the probe, never
      // resurrect or clobber the newer state.
      const current = this.deps.connections.get(accountId, connectorId);
      const testScopes = verified.scopes.length
        ? verified.scopes
        : (current?.scopes ?? connection.scopes);
      const family = sharedFamily(connectorId);
      const replaced = family
        ? this.deps.connections.replaceAll(
            accountId,
            family.map((member) => ({
              provider: member,
              login:
                member === connectorId
                  ? verified.accountLabel
                  : (this.deps.connections.get(accountId, member)?.login ??
                    verified.accountLabel)
            })),
            stored,
            stored,
            testScopes,
            "verified"
          )
        : this.deps.connections.replaceCredential(
            accountId,
            connectorId,
            stored,
            stored,
            verified.accountLabel,
            testScopes,
            "verified"
          );
      if (!replaced && !this.deps.connections.get(accountId, connectorId)) {
        throw new ConnectorServiceError(409, "connector_not_connected", "That connector was just disconnected.", {
          action: "connect_" + connectorId
        });
      }
      const entry = this.entry(accountId, connectorId);
      return {
        id: connectorId,
        ok: true,
        status: entry.status,
        ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
        ...(entry.accessLevel ? { accessLevel: entry.accessLevel } : {}),
        ...(entry.accessWarning ? { accessWarning: entry.accessWarning } : {}),
        stale: entry.stale,
        needsReconnect: entry.needsReconnect
      };
    } catch (error) {
      if (
        error instanceof ConnectorServiceError &&
        error.code === "connector_not_connected"
      ) {
        // Disconnected mid-probe: same 409 as disconnect-before-test,
        // not a probe failure result.
        throw error;
      }
      if (error instanceof ConnectorServiceError) {
        // Only a definitive, non-retryable auth rejection marks
        // stale. Transient (429/5xx/network) and missing-scope
        // failures leave the stored state exactly as it was.
        const stale =
          error.code === connectorId + "_reconnect" && !error.retryable;
        if (stale) this.markFamilyStale(accountId, connectorId);
        const current = this.deps.connections.get(accountId, connectorId);
        return {
          id: connectorId,
          ok: false,
          status: "connected",
          accountLabel: current?.login ?? connection.login,
          stale: current?.stale ?? stale,
          needsReconnect: current?.needsReconnect ?? stale,
          code: error.code,
          message: error.message,
          ...(error.action ? { action: error.action } : {}),
          retryable: error.retryable
        };
      }
      throw error;
    }
  }

  /** Disconnect deletes the stored credential row. Idempotent. */
  disconnect(accountId: string, id: string): { removed: boolean; connector: ConnectorCatalogEntry } {
    const connectorId = this.requireDefinition(id);
    const family = sharedFamily(connectorId);
    const removed = family
      ? this.deps.connections.removeAll(accountId, [...family]) > 0
      : this.deps.connections.remove(accountId, connectorId);
    return { removed, connector: this.entry(accountId, connectorId) };
  }

  /**
   * Disconnect with best-effort provider revocation: when the stored
   * credential is an OAuth grant and the operator app is configured,
   * the access token is revoked at the provider first. Revocation
   * failure never blocks the local delete — the encrypted row goes
   * away either way. The route layer uses this; disconnect() stays
   * synchronous for existing callers.
   */
  async disconnectAsync(
    accountId: string,
    id: string
  ): Promise<{ removed: boolean; revoked: boolean; connector: ConnectorCatalogEntry }> {
    const connectorId = this.requireDefinition(id);
    return this.withLock(accountId, lockId(connectorId), async () => {
      // Delete first so a reconnect during revocation is never
      // clobbered, and the credential stops working immediately.
      // Shared-grant family: every member row goes, and the one
      // grant is revoked once below.
      const family = sharedFamily(connectorId);
      const stored = this.deps.connections.token(accountId, connectorId);
      const removed = family
        ? this.deps.connections.removeAll(accountId, [...family]) > 0
        : this.deps.connections.remove(accountId, connectorId);
      let revoked = false;
      const provider = oauthProvider(connectorId);
      const parsed = stored ? parseOAuthCredential(stored) : null;
      // Grant-wide revocation must not kill connected siblings
      // sharing this OAuth client (see hasSharedClientSibling) —
      // except the Google shared-grant family, whose rows were
      // just removed together precisely so this revoke is correct.
      if (
        provider &&
        parsed &&
        (family !== null || !this.hasSharedClientSibling(accountId, connectorId))
      ) {
        const clientId = (this.deps.env[provider.clientIdEnv] ?? "").trim();
        const clientSecret = (this.deps.env[provider.clientSecretEnv] ?? "").trim();
        if (clientId && (clientSecret || provider.secretOptional)) {
          try {
            // Revoking the refresh token kills the whole grant
            // (RFC 7009); fall back to the access token.
            revoked = await revokeOAuthToken(connectorId, {
              token: parsed.refreshToken ?? parsed.accessToken,
              clientId,
              clientSecret,
              ...(parsed.extra?.stripe_user_id
                ? { accountId: parsed.extra.stripe_user_id }
                : {}),
              ...(parsed.fields.shop ? { shop: parsed.fields.shop } : {}),
              ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
            });
            if (!revoked) {
              this.deps.log?.(
                "connector " + connectorId + " token revocation was refused by the provider"
              );
            }
          } catch (error) {
            this.deps.log?.(
              "connector " + connectorId + " token revocation failed: " +
                (error instanceof Error ? error.message : String(error))
            );
          }
        }
      }
      return { removed, revoked, connector: this.entry(accountId, connectorId) };
    });
  }

  /**
   * Start an OAuth authorization: validate the provider + operator
   * env, mint a single-use state bound to this account (10-minute
   * expiry, PKCE S256 when the provider supports it) and return the
   * provider authorize URL for the client to open. Nothing is stored
   * until the callback exchanges and verifies the grant.
   */
  startOAuth(
    accountId: string,
    id: string,
    options: { shop?: string; redirectUri: string; browserBound?: boolean }
  ): { authorizeUrl: string; state: string } {
    const connectorId = this.requireDefinition(id);
    const { provider, clientId } = this.requireOAuth(connectorId);
    let shop: string | undefined;
    if (provider.needsShop) {
      shop = normalizeShop(options.shop);
      if (!shop) {
        throw new ConnectorServiceError(
          400,
          "oauth_shop_required",
          "Enter your shop domain (for example your-shop.myshopify.com) to connect " +
            (connectorDefinition(connectorId)?.name ?? connectorId) + "."
        );
      }
    }
    const now = this.now();
    for (const [state, pending] of this.pending) {
      // Expired states die; a fresh start supersedes the account's
      // earlier pending flow for the same connector.
      if (
        pending.expiresAt <= now ||
        (pending.accountId === accountId && pending.id === connectorId)
      ) {
        this.pending.delete(state);
      }
    }
    while (this.pending.size >= 1000) {
      const oldest = this.pending.keys().next().value as string;
      this.pending.delete(oldest);
    }
    const state = randomBytes(32).toString("base64url");
    const verifier = provider.pkce ? randomBytes(32).toString("base64url") : undefined;
    this.pending.set(state, {
      accountId,
      id: connectorId,
      ...(verifier ? { verifier } : {}),
      ...(shop ? { shop } : {}),
      redirectUri: options.redirectUri,
      ...(options.browserBound ? { browserBound: true } : {}),
      expiresAt: now + OAUTH_STATE_TTL_MS
    });
    const configId = provider.configIdEnv
      ? (this.deps.env[provider.configIdEnv] ?? "").trim()
      : "";
    const authorizeUrl = buildAuthorizeUrl(connectorId, {
      clientId,
      redirectUri: options.redirectUri,
      state,
      ...(verifier
        ? { codeChallenge: createHash("sha256").update(verifier).digest("base64url") }
        : {}),
      ...(shop ? { shop } : {}),
      ...(configId ? { configId } : {})
    });
    return { authorizeUrl, state };
  }

  /**
   * Finish an OAuth authorization from the provider callback. The
   * state is consumed on first sight (single-use) and must match this
   * connector and be unexpired; it alone binds the grant to the
   * account that started the flow, so the callback route needs no
   * auth header. The exchanged credential is verified live before it
   * is stored encrypted.
   */
  async handleOAuthCallback(
    id: string,
    options: {
      code?: string;
      state?: string;
      redirectUri: string;
      error?: string;
      /** State echoed by the initiating browser's cookie (web starts). */
      cookieState?: string;
      /** Extra callback params worth capturing (Vercel team/config). */
      callbackFields?: Record<string, string>;
    }
  ): Promise<ConnectorCatalogEntry> {
    const connectorId = this.requireDefinition(id);
    const pending = options.state ? this.pending.get(options.state) : undefined;
    if (options.state) this.pending.delete(options.state);
    if (
      !pending ||
      pending.id !== connectorId ||
      (pending.browserBound && options.cookieState !== options.state)
    ) {
      throw new ConnectorServiceError(
        400,
        "oauth_state_invalid",
        "This sign-in link is no longer valid. Start the connection again from Connectors."
      );
    }
    if (pending.expiresAt <= this.now()) {
      throw new ConnectorServiceError(
        400,
        "oauth_state_expired",
        "This sign-in link expired. Start the connection again from Connectors."
      );
    }
    if (options.error) {
      throw new ConnectorServiceError(
        400,
        "oauth_denied",
        (connectorDefinition(connectorId)?.name ?? connectorId) +
          " sign-in was not completed (" + options.error + "). You can try again from Connectors."
      );
    }
    if (!options.code) {
      throw new ConnectorServiceError(
        400,
        "oauth_code_missing",
        "The provider did not return an authorization code. Start the connection again from Connectors."
      );
    }
    const { clientId, clientSecret } = this.requireOAuth(connectorId);
    let tokens: Awaited<ReturnType<typeof exchangeOAuthCode>>;
    try {
      tokens = await exchangeOAuthCode(connectorId, {
        code: options.code,
        clientId,
        clientSecret,
        // The exact URI sent at authorize, not a recomputed one.
        redirectUri: pending.redirectUri,
        ...(pending.verifier ? { codeVerifier: pending.verifier } : {}),
        ...(pending.shop ? { shop: pending.shop } : {}),
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
      });
    } catch (error) {
      const provider = oauthProvider(connectorId);
      const detail =
        "OAuth code exchange failed for " + connectorId +
        " redirect_uri=" + pending.redirectUri +
        " client_id_env=" + (provider?.clientIdEnv ?? "?") +
        " client_secret_env=" + (provider?.clientSecretEnv ?? "?") +
        ": " +
        (error instanceof ConnectorProblem && error.detail
          ? error.detail
          : error instanceof Error
            ? error.message
            : String(error));
      const configFault = /invalid_client|redirect_uri_mismatch|unauthorized_client/.test(detail);
      throw new ConnectorServiceError(
        502,
        "oauth_exchange_failed",
        configFault
          ? (connectorDefinition(connectorId)?.name ?? connectorId) +
              " sign-in is misconfigured on the server (operator app credentials or redirect URI) — the operator needs to fix the app registration."
          : (connectorDefinition(connectorId)?.name ?? connectorId) +
              " could not complete sign-in just now — try again in a moment.",
        { retryable: !configFault, detail }
      );
    }
    // Make the grant usable by the tools before verify/store: Meta
    // long-lived + Page/WhatsApp capture, Jira cloudId, Twitch
    // client id, Discord operator bot token. A grant that cannot
    // be made usable fails here honestly and stores nothing.
    let enriched: Awaited<ReturnType<typeof enrichOAuthGrant>>;
    try {
      enriched = await enrichOAuthGrant(connectorId, tokens, {
        clientId,
        clientSecret,
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {}),
        discordBotToken: (this.deps.env.DISCORD_BOT_TOKEN ?? "").trim() || undefined,
        telegramBotToken: (this.deps.env.TELEGRAM_BOT_TOKEN ?? "").trim() || undefined
      });
    } catch (error) {
      await this.revokeOrphan(pending.accountId, connectorId, tokens, clientId, clientSecret);
      if (error instanceof ConnectorProblem) {
        throw new ConnectorServiceError(400, error.code, error.message, {
          ...(error.action ? { action: error.action } : {}),
          retryable: error.retryable,
          ...(error.detail ? { detail: error.detail } : {})
        });
      }
      throw error;
    }
    tokens = enriched.tokens;
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(tokens.extra ?? {})) {
      if (typeof value === "string" && value) fields[key] = value;
    }
    Object.assign(fields, enriched.fields);
    if (pending.shop) fields.shop = pending.shop;
    for (const [key, value] of Object.entries(options.callbackFields ?? {})) {
      if (value) fields[key] = value;
    }
    if (fields.team_id && !fields.teamId) fields.teamId = fields.team_id;
    const stored = encodeOAuthCredential(tokens, fields);
    let verified: Awaited<ReturnType<ConnectorService["verify"]>>;
    try {
      verified = await this.verify(connectorId, stored);
    } catch (error) {
      await this.revokeOrphan(pending.accountId, connectorId, tokens, clientId, clientSecret);
      throw error;
    }
    // Keep both the granted scopes and verify-derived scopes (HF
    // access:<level> must survive beside write-repos etc.).
    const scopes = [...new Set([...splitScopes(tokens.scope), ...verified.scopes])];
    const family = sharedFamily(connectorId);
    if (!family) {
      await this.withLock(pending.accountId, connectorId, async () => {
        this.deps.connections.set(
          pending.accountId,
          connectorId,
          stored,
          verified.accountLabel,
          scopes
        );
      });
      return this.entry(pending.accountId, connectorId);
    }
    // Shared Google grant: one consent connects the whole family.
    // Capture each member's own label best-effort (a sibling verify
    // blip must not fail a grant the initiator just proved; its
    // label heals on its first Test).
    const labels = new Map<string, string>([[connectorId, verified.accountLabel]]);
    for (const member of family) {
      if (member === connectorId) continue;
      try {
        labels.set(member, (await this.verify(member, stored)).accountLabel);
      } catch {
        labels.set(member, verified.accountLabel);
      }
    }
    await this.withLock(pending.accountId, lockId(connectorId), async () => {
      this.deps.connections.setAll(
        pending.accountId,
        family.map((member) => ({
          provider: member,
          login: labels.get(member) ?? verified.accountLabel
        })),
        stored,
        scopes
      );
    });
    return this.entry(pending.accountId, connectorId);
  }

  /**
   * True when another connected connector shares this one's OAuth
   * client (Google: Gmail/Calendar/Drive/YouTube; Meta:
   * Facebook/Instagram/Messenger/Threads/WhatsApp). Revocation at
   * those providers is grant-wide for the client+user, not
   * per-connector: revoking one connector's token kills every
   * sibling's access AND refresh tokens. That is exactly how a
   * failed YouTube connect (orphan revoke) flipped freshly
   * connected Gmail/Calendar/Drive to Needs reconnecting. While a
   * sibling is connected, never revoke; the last sibling's
   * disconnect revokes for real.
   */
  private hasSharedClientSibling(accountId: string, id: ConnectorId): boolean {
    const provider = oauthProvider(id);
    if (!provider) return false;
    return Object.entries(OAUTH_PROVIDERS).some(
      ([siblingId, sibling]) =>
        siblingId !== id &&
        sibling?.clientIdEnv === provider.clientIdEnv &&
        this.deps.connections.get(accountId, siblingId) !== undefined
    );
  }

  /** Best-effort revoke of a grant that failed enrich/verify. */
  private async revokeOrphan(
    accountId: string,
    id: ConnectorId,
    tokens: { accessToken: string; refreshToken?: string; extra?: Record<string, string> },
    clientId: string,
    clientSecret: string
  ): Promise<void> {
    // Grant-wide revocation would kill connected siblings sharing
    // this OAuth client (see hasSharedClientSibling); skip it.
    if (this.hasSharedClientSibling(accountId, id)) return;
    try {
      await revokeOAuthToken(id, {
        token: tokens.refreshToken ?? tokens.accessToken,
        clientId,
        clientSecret,
        ...(tokens.extra?.stripe_user_id ? { accountId: tokens.extra.stripe_user_id } : {}),
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
      });
    } catch {
      /* orphan cleanup is best-effort; the connect error stands */
    }
  }

  /**
   * The stored credential for tool use, refreshed first when it is an
   * OAuth grant inside the refresh window. Contract with tool
   * callers (core marks stale on a thrown resolver or an authFailure
   * tool error), so this never throws for a provider fault:
   * - refreshed/current credential: returned as-is;
   * - dead grant (invalid_grant-class): marked stale, old credential
   *   returned so the tool surfaces its classified reconnect error;
   * - transient/config refresh failure with the access token still
   *   valid: current credential returned, state untouched;
   * - transient/config refresh failure with the access token already
   *   expired: undefined, state untouched — handing out the dead
   *   access token would guarantee a 401 that falsely marks a
   *   healthy grant stale; the next call retries the refresh.
   * Non-OAuth credentials pass through untouched.
   */
  async freshToken(accountId: string, id: string): Promise<string | undefined> {
    const fresh = await this.withLock(accountId, lockId(id), () =>
      this.freshTokenLocked(accountId, id)
    );
    return fresh.token;
  }

  private async freshTokenLocked(
    accountId: string,
    id: string
  ): Promise<FreshTokenResult> {
    if (sharedFamily(id)) this.healSharedFamily(accountId);
    const stored = this.deps.connections.token(accountId, id);
    if (!stored) return { outcome: "none", accessExpired: false };
    const parsed = parseOAuthCredential(stored);
    if (!parsed) return { token: stored, outcome: "current", accessExpired: false };
    if (
      parsed.expiresAt === undefined ||
      parsed.expiresAt > this.now() + OAUTH_REFRESH_WINDOW_MS
    ) {
      return { token: stored, outcome: "current", accessExpired: false };
    }
    const accessExpired = parsed.expiresAt <= this.now();
    if (!parsed.refreshToken) {
      // Nothing to refresh with: the access token itself is the only
      // evidence left, so hand it out and let a definitive provider
      // 401 (not our expiry guess) decide staleness.
      return { token: stored, outcome: "expired_no_refresh", accessExpired };
    }
    const provider = oauthProvider(id);
    const clientId = provider ? (this.deps.env[provider.clientIdEnv] ?? "").trim() : "";
    const clientSecret = provider ? (this.deps.env[provider.clientSecretEnv] ?? "").trim() : "";
    if (!provider || !clientId || (!clientSecret && !provider.secretOptional)) {
      // Operator app env removed: not the user's grant fault. Never
      // mark stale; withhold only an already-expired access token.
      this.deps.log?.(
        "connector " + id + " OAuth refresh unavailable: operator app env missing"
      );
      return {
        ...(accessExpired ? {} : { token: stored }),
        outcome: "refresh_unavailable",
        accessExpired
      };
    }
    let refreshed: Awaited<ReturnType<typeof refreshOAuthToken>>;
    try {
      refreshed = await this.refreshWithRetry(id, {
        refreshToken: parsed.refreshToken,
        clientId,
        clientSecret,
        ...(parsed.fields.shop ? { shop: parsed.fields.shop } : {})
      });
    } catch (error) {
      const kind = classifyRefreshFailure(error);
      if (kind === "dead") {
        this.markFamilyStale(accountId, id);
      }
      this.deps.log?.(
        "connector " + id + " OAuth token refresh failed (" + kind + "): " +
          (error instanceof Error ? error.message : String(error))
      );
      if (kind === "dead") {
        return { token: stored, outcome: "refresh_dead", accessExpired };
      }
      return {
        ...(accessExpired ? {} : { token: stored }),
        outcome: kind === "transient" ? "refresh_transient" : "refresh_unavailable",
        accessExpired
      };
    }
    const extra = { ...(parsed.extra ?? {}), ...(refreshed.extra ?? {}) };
    const tokens = {
      accessToken: refreshed.accessToken,
      // Keep the stored refresh token when the provider does not
      // rotate (Google, Asana); adopt the rotated one when it does
      // (Airtable, Atlassian/Trello, Calendly, Linear).
      refreshToken: refreshed.refreshToken ?? parsed.refreshToken,
      // tokensFromPayload applies provider default TTLs. When the
      // refresh response carries no expiry at all, do NOT inherit
      // the old (past) expiry: that would refresh — and burn a
      // rotation — on every single call.
      ...(refreshed.expiresAt !== undefined
        ? { expiresAt: refreshed.expiresAt }
        : {}),
      ...((refreshed.scope ?? parsed.scope) ? { scope: refreshed.scope ?? parsed.scope } : {}),
      ...(Object.keys(extra).length ? { extra } : {})
    };
    const next = encodeOAuthCredential(tokens, parsed.fields ?? {});
    const connection = this.deps.connections.get(accountId, id);
    const scopes = [
      ...new Set([
        ...splitScopes(tokens.scope),
        ...(connection?.scopes ?? []).filter((scope) => scope.startsWith("access:"))
      ])
    ];
    // Persist the rotation BEFORE handing out the new access token,
    // and only over the exact credential we refreshed from: a
    // disconnect/reconnect during the provider call wins, never a
    // resurrection or a clobber of the newer grant.
    let replaced: boolean;
    try {
      const family = sharedFamily(id);
      const refreshScopes = scopes.length ? scopes : (connection?.scopes ?? []);
      replaced = family
        ? this.deps.connections.replaceAll(
            accountId,
            family.map((member) => ({
              provider: member,
              login:
                this.deps.connections.get(accountId, member)?.login ??
                connection?.login ??
                id
            })),
            stored,
            next,
            refreshScopes,
            "refreshed"
          )
        : this.deps.connections.replaceCredential(
            accountId,
            id,
            stored,
            next,
            connection?.login ?? id,
            refreshScopes,
            "refreshed"
          );
    } catch (error) {
      // The provider already rotated; the new access token works
      // now even though persistence failed. Log loudly (the stored
      // refresh token may be dead at the provider) instead of
      // throwing, which tool callers would turn into a stale mark.
      this.deps.log?.(
        "connector " + id + " refreshed credential could not be persisted: " +
          (error instanceof Error ? error.message : String(error))
      );
      return { token: next, outcome: "refreshed", accessExpired: false };
    }
    if (!replaced) {
      const current = this.deps.connections.token(accountId, id);
      return {
        ...(current ? { token: current } : {}),
        outcome: "superseded",
        accessExpired: false
      };
    }
    return { token: next, outcome: "refreshed", accessExpired: false };
  }

  /**
   * One refresh attempt, plus exactly one retry on a transient
   * failure (network/429/5xx) after a short delay. Dead-grant and
   * operator-config answers are never retried. Each attempt runs
   * under the global refresh cap; the retry delay does not hold a
   * slot.
   */
  private async refreshWithRetry(
    id: string,
    options: {
      refreshToken: string;
      clientId: string;
      clientSecret: string;
      shop?: string;
    }
  ): Promise<Awaited<ReturnType<typeof refreshOAuthToken>>> {
    const attempt = (): Promise<Awaited<ReturnType<typeof refreshOAuthToken>>> =>
      this.withRefreshSlot(() =>
        refreshOAuthToken(id, {
          ...options,
          ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
        })
      );
    try {
      return await attempt();
    } catch (error) {
      if (classifyRefreshFailure(error) !== "transient") throw error;
      const sleep =
        this.deps.sleep ??
        ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      await sleep(OAUTH_REFRESH_RETRY_DELAY_MS);
      return attempt();
    }
  }

  private async verify(
    id: ConnectorId,
    stored: string
  ): Promise<{ accountLabel: string; scopes: string[] }> {
    if (id === "github") {
      let user: { login: string; scopes: string[] } | null;
      try {
        // An OAuth grant stores an envelope; GitHub verifies the raw token.
        user = await this.deps.verifyGitHubToken(parseOAuthCredential(stored)?.accessToken ?? stored);
      } catch (error) {
        throw new ConnectorServiceError(
          502,
          "github_unreachable",
          "GitHub could not be reached just now — try again in a moment.",
          {
            retryable: true,
            detail: "GitHub verify failed: " + (error instanceof Error ? error.message : String(error))
          }
        );
      }
      if (!user) {
        throw new ConnectorServiceError(
          400,
          "github_reconnect",
          "GitHub rejected that connection — reconnect GitHub in Settings → Connectors.",
          { action: "reconnect_github", retryable: false }
        );
      }
      return { accountLabel: user.login, scopes: user.scopes };
    }
    try {
      return await verifyConnectorCredential(id, stored, {
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
      });
    } catch (error) {
      throw this.asServiceError(id, error);
    }
  }

  private asServiceError(id: ConnectorId, error: unknown): ConnectorServiceError {
    if (error instanceof ConnectorProblem) {
      // Auth rejection at connect time is a client error (bad token),
      // not a server fault; unreachable providers are 502; endpoint
      // policy refusals are 400 with the reason.
      const status = error.code.endsWith("_unreachable") ? 502 : 400;
      return new ConnectorServiceError(status, error.code, error.message, {
        ...(error.action ? { action: error.action } : {}),
        retryable: error.retryable,
        ...(error.detail ? { detail: error.detail } : {})
      });
    }
    return new ConnectorServiceError(
      502,
      id + "_unreachable",
      (connectorDefinition(id)?.name ?? id) + " could not be reached just now — try again in a moment.",
      {
        retryable: true,
        detail: error instanceof Error ? error.message : String(error)
      }
    );
  }
}
