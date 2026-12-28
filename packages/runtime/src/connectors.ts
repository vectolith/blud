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
  connectedAt?: string;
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
const OAUTH_REFRESH_WINDOW_MS = 60 * 1000;

/** Split an OAuth scope string ("a b,c") into stored scope names. */
function splitScopes(scope: string | undefined): string[] {
  return (scope ?? "").split(/[\s,]+/).filter(Boolean);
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

  private withLock<T>(accountId: string, id: string, run: () => Promise<T>): Promise<T> {
    const key = accountId + "\u0000" + id;
    const prior = this.locks.get(key) ?? Promise.resolve();
    const next = prior.then(run, run);
    this.locks.set(key, next);
    return next.finally(() => {
      if (this.locks.get(key) === next) this.locks.delete(key);
    });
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
      ...(connection ? { accountLabel: connection.login, connectedAt: connection.connectedAt } : {}),
      ...(connection && id === "huggingface" ? hfAccessFields(connection.scopes) : {}),
      tools: [...definition.tools],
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
    return this.withLock(accountId, connectorId, () => this.testLocked(accountId, connectorId));
  }

  private async testLocked(
    accountId: string,
    connectorId: ConnectorId
  ): Promise<ConnectorTestResult> {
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
    let stored: string | undefined;
    try {
      // Refresh an expiring OAuth grant first, so a healthy connection
      // is never marked stale just for an aged access token.
      stored = await this.freshTokenLocked(accountId, connectorId);
    } catch (error) {
      // Unreadable stored credential = stale connection, friendly copy.
      this.deps.connections.markStale(accountId, connectorId);
      this.deps.log?.(
        "connector " + connectorId + " stored credential unreadable: " +
          (error instanceof Error ? error.message : String(error))
      );
      return {
        id: connectorId,
        ok: false,
        status: "connected",
        accountLabel: connection.login,
        stale: true,
        needsReconnect: true,
        code: connectorId + "_reconnect",
        message:
          "Your " + (connectorDefinition(connectorId)?.name ?? connectorId) +
          " connection needs to be reconnected in Settings.",
        action: "reconnect_" + connectorId,
        retryable: false
      };
    }
    if (!stored) {
      // Row vanished between get and token (concurrent disconnect).
      throw new ConnectorServiceError(409, "connector_not_connected", "That connector was just disconnected.", {
        action: "connect_" + connectorId
      });
    }
    try {
      const verified = await this.verify(connectorId, stored);
      this.deps.connections.clearStale(accountId, connectorId);
      this.deps.connections.set(
        accountId,
        connectorId,
        stored,
        verified.accountLabel,
        verified.scopes.length ? verified.scopes : connection.scopes
      );
      const entry = this.entry(accountId, connectorId);
      return {
        id: connectorId,
        ok: true,
        status: entry.status,
        ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
        ...(entry.accessLevel ? { accessLevel: entry.accessLevel } : {}),
        ...(entry.accessWarning ? { accessWarning: entry.accessWarning } : {}),
        stale: false,
        needsReconnect: false
      };
    } catch (error) {
      if (error instanceof ConnectorServiceError) {
        const stale = error.code === connectorId + "_reconnect";
        if (stale) this.deps.connections.markStale(accountId, connectorId);
        return {
          id: connectorId,
          ok: false,
          status: "connected",
          accountLabel: connection.login,
          stale,
          needsReconnect: stale,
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
    const removed = this.deps.connections.remove(accountId, connectorId);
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
    return this.withLock(accountId, connectorId, async () => {
      // Delete first so a reconnect during revocation is never
      // clobbered, and the credential stops working immediately.
      const stored = this.deps.connections.token(accountId, connectorId);
      const removed = this.deps.connections.remove(accountId, connectorId);
      let revoked = false;
      const provider = oauthProvider(connectorId);
      const parsed = stored ? parseOAuthCredential(stored) : null;
      if (provider && parsed) {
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
      const detail =
        "OAuth code exchange failed: " +
        (error instanceof ConnectorProblem && error.detail
          ? error.detail
          : error instanceof Error
            ? error.message
            : String(error));
      const configFault = /invalid_client|redirect_uri|unauthorized_client/.test(detail);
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
      await this.revokeOrphan(connectorId, tokens, clientId, clientSecret);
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
      await this.revokeOrphan(connectorId, tokens, clientId, clientSecret);
      throw error;
    }
    // Keep both the granted scopes and verify-derived scopes (HF
    // access:<level> must survive beside write-repos etc.).
    const scopes = [...new Set([...splitScopes(tokens.scope), ...verified.scopes])];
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

  /** Best-effort revoke of a grant that failed enrich/verify. */
  private async revokeOrphan(
    id: ConnectorId,
    tokens: { accessToken: string; refreshToken?: string; extra?: Record<string, string> },
    clientId: string,
    clientSecret: string
  ): Promise<void> {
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
   * OAuth grant expiring within a minute. A successful refresh
   * re-encodes and re-stores the rotated tokens (preserving fields
   * like the Shopify shop and any refresh token the provider did not
   * rotate). Refresh failure marks the connection stale and returns
   * the old credential, so the tool fails with its classified
   * reconnect error instead of a token-provider crash. Non-OAuth
   * credentials pass through untouched.
   */
  async freshToken(accountId: string, id: string): Promise<string | undefined> {
    return this.withLock(accountId, id, () => this.freshTokenLocked(accountId, id));
  }

  private async freshTokenLocked(
    accountId: string,
    id: string
  ): Promise<string | undefined> {
    const stored = this.deps.connections.token(accountId, id);
    if (!stored) return undefined;
    const parsed = parseOAuthCredential(stored);
    if (!parsed) return stored;
    if (parsed.expiresAt === undefined || parsed.expiresAt > this.now() + OAUTH_REFRESH_WINDOW_MS) {
      return stored;
    }
    if (!parsed.refreshToken) return stored;
    const provider = oauthProvider(id);
    const clientId = provider ? (this.deps.env[provider.clientIdEnv] ?? "").trim() : "";
    const clientSecret = provider ? (this.deps.env[provider.clientSecretEnv] ?? "").trim() : "";
    if (!provider || !clientId || (!clientSecret && !provider.secretOptional)) return stored;
    try {
      const refreshed = await refreshOAuthToken(id, {
        refreshToken: parsed.refreshToken,
        clientId,
        clientSecret,
        ...(parsed.fields.shop ? { shop: parsed.fields.shop } : {}),
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
      });
      const extra = { ...(parsed.extra ?? {}), ...(refreshed.extra ?? {}) };
      // tokensFromPayload already applies provider default TTLs.
      const expiresAt = refreshed.expiresAt ?? parsed.expiresAt;
      const tokens = {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? parsed.refreshToken,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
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
      this.deps.connections.set(
        accountId,
        id,
        next,
        connection?.login ?? id,
        scopes.length ? scopes : (connection?.scopes ?? [])
      );
      return next;
    } catch (error) {
      // Only a dead grant marks stale; a network/5xx blip must not
      // flag a healthy connection as needing reconnect.
      const detail =
        error instanceof ConnectorProblem && error.detail ? error.detail : "";
      if (/invalid_grant|invalid_token|revoked/.test(detail)) {
        this.deps.connections.markStale(accountId, id);
      }
      this.deps.log?.(
        "connector " + id + " OAuth token refresh failed: " +
          (error instanceof Error ? error.message : String(error))
      );
      return stored;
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
