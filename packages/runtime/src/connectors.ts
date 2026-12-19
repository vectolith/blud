/**
 * Connectors service: the catalog/API logic behind /v1/connectors.
 *
 * Status is derived, never stored as a claim: an entry is "connected"
 * only when an encrypted credential row exists for THIS account (it
 * got there only after a live verification), "needs_setup" when a
 * durable OAuth sign-in needs operator env that is not set, else
 * "available". A stale row (provider rejected the credential) stays
 * "connected" in the enum but carries stale/needsReconnect so clients
 * prompt a reconnect instead of presenting a healthy link.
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
  encodeConnectorCredential,
  verifyConnectorCredential,
  type ConnectorAuth,
  type ConnectorCredentialField,
  type ConnectorCredentialInput,
  type ConnectorFetch,
  type ConnectorId
} from "@blud/core/tools/connectors.js";
import {
  buildAuthorizeUrl,
  encodeOAuthCredential,
  exchangeOAuthCode,
  oauthProvider,
  parseOAuthCredential,
  refreshOAuthToken,
  revokeOAuthToken
} from "@blud/core/tools/oauth.js";
import type { Connections } from "./connections.js";

export type ConnectorStatus = "connected" | "available" | "needs_setup";

/** How a client should present the primary connect action. */
export type ConnectorConnectMethod = "oauth" | "key" | "bot";

/** Operator OAuth app state for one connector (never any secret value). */
export interface ConnectorOAuthInfo {
  /** Both operator env vars are set, so the OAuth flow can start. */
  ready: boolean;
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
  /** Multi-field credential form (present when connect needs more than one value). */
  credentialFields?: ConnectorCredentialField[];
  /** Present only when connected: who the credential belongs to. */
  accountLabel?: string;
  /** Hugging Face only: the token's detected access level. */
  accessLevel?: "read" | "write" | "admin";
  /** Plain warning when access is below what the connector needs. */
  accessWarning?: string;
  /** Agent tools available once connected (real registered tools). */
  tools: string[];
  /** A pasted token/key can connect this today (verified live). */
  tokenPaste: boolean;
  /** Primary connect action: OAuth sign-in, pasted key, or bot token. */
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
  /** Operator env (config.env): decides needs_setup for OAuth apps. */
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
            "This token is read-only: search and inspection work, but creating repos, uploading and changing settings need a write/admin token. Reconnect with one to enable writes."
        }
      : {})
  };
}

export class ConnectorService {
  private readonly deps: ConnectorServiceDeps;
  /** In-flight OAuth states (single-use, 10-minute expiry, in-memory). */
  private readonly pending = new Map<string, OAuthPending>();

  constructor(deps: ConnectorServiceDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private operatorConfigured(id: ConnectorId): boolean {
    const definition = connectorDefinition(id);
    if (!definition?.operatorEnv) return true;
    return definition.operatorEnv.every((name) => (this.deps.env[name] ?? "").trim().length > 0);
  }

  /** OAuth app info for the catalog, or null without an OAuth provider. */
  private oauthInfo(id: ConnectorId): ConnectorOAuthInfo | null {
    const provider = oauthProvider(id);
    if (!provider) return null;
    const env = [provider.clientIdEnv, provider.clientSecretEnv];
    return {
      ready: env.every((name) => (this.deps.env[name] ?? "").trim().length > 0),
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
   * names (never values) so the UI can show exact setup steps while
   * still offering the pasted-key fallback.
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
        (connectorDefinition(id)?.name ?? id) + " does not offer OAuth sign-in; connect it with a token instead."
      );
    }
    const clientId = (this.deps.env[provider.clientIdEnv] ?? "").trim();
    const clientSecret = (this.deps.env[provider.clientSecretEnv] ?? "").trim();
    if (!clientId || !clientSecret) {
      throw new ConnectorServiceError(
        409,
        "oauth_not_configured",
        "OAuth sign-in for " + (connectorDefinition(id)?.name ?? id) +
          " needs an operator-registered app: set " + provider.clientIdEnv + " and " +
          provider.clientSecretEnv + " on the server, then try again. " +
          "You can still connect with a pasted token in the meantime.",
        { appUrl: provider.appUrl, env: [provider.clientIdEnv, provider.clientSecretEnv] }
      );
    }
    return { provider, clientId, clientSecret };
  }

  entry(accountId: string, id: ConnectorId): ConnectorCatalogEntry {
    const definition = connectorDefinition(id);
    if (!definition) {
      throw new ConnectorServiceError(404, "connector_unknown", "Unknown connector: " + id);
    }
    const connection = this.deps.connections.get(accountId, id);
    const oauth = this.oauthInfo(id);
    const operatorReady = this.operatorConfigured(id);
    // An OAuth connector whose operator app is not configured reports
    // needs_setup (the UI shows operator guidance) even though the
    // pasted-key fallback still works; tokenPaste says so.
    const status: ConnectorStatus = connection
      ? "connected"
      : oauth
        ? oauth.ready
          ? "available"
          : "needs_setup"
        : operatorReady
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
      ...(definition.credentialFields ? { credentialFields: definition.credentialFields } : {}),
      ...(connection ? { accountLabel: connection.login, connectedAt: connection.connectedAt } : {}),
      ...(connection && id === "huggingface" ? hfAccessFields(connection.scopes) : {}),
      tools: [...definition.tools],
      tokenPaste: definition.tokenPaste,
      connectMethod: oauth ? "oauth" : definition.auth === "bot_token" ? "bot" : "key",
      oauth,
      stale: connection?.stale ?? false,
      needsReconnect: connection?.needsReconnect ?? false
    };
  }

  catalog(accountId: string): ConnectorCatalogEntry[] {
    return CONNECTOR_CATALOG.map((definition) => this.entry(accountId, definition.id));
  }

  private requireDefinition(id: string): ConnectorId {
    const definition = connectorDefinition(id);
    if (!definition) {
      throw new ConnectorServiceError(404, "connector_unknown", "Unknown connector: " + id);
    }
    return definition.id;
  }

  /**
   * Verify-then-store. Nothing is persisted unless the provider
   * accepts the credential live, so a typo'd or revoked token can
   * never produce a "connected" entry.
   */
  async connect(
    accountId: string,
    id: string,
    input: ConnectorCredentialInput
  ): Promise<ConnectorCatalogEntry> {
    const connectorId = this.requireDefinition(id);
    let stored: string;
    try {
      stored = encodeConnectorCredential(connectorId, input);
    } catch (error) {
      throw this.asServiceError(connectorId, error);
    }
    const verified = await this.verify(connectorId, stored);
    this.deps.connections.set(accountId, connectorId, stored, verified.accountLabel, verified.scopes);
    return this.entry(accountId, connectorId);
  }

  /**
   * Re-verify the stored credential live. Auth rejection marks the
   * connection stale; success clears staleness and refreshes the
   * account label. Transient failures change nothing.
   */
  async test(accountId: string, id: string): Promise<ConnectorTestResult> {
    const connectorId = this.requireDefinition(id);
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
      stored = await this.freshToken(accountId, connectorId);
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
  ): Promise<{ removed: boolean; connector: ConnectorCatalogEntry }> {
    const connectorId = this.requireDefinition(id);
    const provider = oauthProvider(connectorId);
    if (provider) {
      const clientId = (this.deps.env[provider.clientIdEnv] ?? "").trim();
      const clientSecret = (this.deps.env[provider.clientSecretEnv] ?? "").trim();
      if (clientId && clientSecret) {
        try {
          const stored = this.deps.connections.token(accountId, connectorId);
          const parsed = stored ? parseOAuthCredential(stored) : null;
          if (parsed) {
            const revoked = await revokeOAuthToken(connectorId, {
              token: parsed.accessToken,
              clientId,
              clientSecret,
              ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
            });
            if (!revoked) {
              this.deps.log?.("connector " + connectorId + " token revocation was refused by the provider");
            }
          }
        } catch (error) {
          this.deps.log?.(
            "connector " + connectorId + " token revocation failed: " +
              (error instanceof Error ? error.message : String(error))
          );
        }
      }
    }
    return this.disconnect(accountId, connectorId);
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
    options: { shop?: string; redirectUri: string }
  ): { authorizeUrl: string } {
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
      if (pending.expiresAt <= now) this.pending.delete(state);
    }
    const state = randomBytes(32).toString("base64url");
    const verifier = provider.pkce ? randomBytes(32).toString("base64url") : undefined;
    this.pending.set(state, {
      accountId,
      id: connectorId,
      ...(verifier ? { verifier } : {}),
      ...(shop ? { shop } : {}),
      expiresAt: now + OAUTH_STATE_TTL_MS
    });
    const authorizeUrl = buildAuthorizeUrl(connectorId, {
      clientId,
      redirectUri: options.redirectUri,
      state,
      ...(verifier
        ? { codeChallenge: createHash("sha256").update(verifier).digest("base64url") }
        : {}),
      ...(shop ? { shop } : {})
    });
    return { authorizeUrl };
  }

  /**
   * Finish an OAuth authorization from the provider callback. The
   * state is consumed on first sight (single-use) and must match this
   * connector and be unexpired; it alone binds the grant to the
   * account that started the flow, so the callback route needs no
   * auth header. The exchanged credential is verified live before it
   * is stored encrypted, exactly like a pasted token.
   */
  async handleOAuthCallback(
    id: string,
    options: { code?: string; state?: string; redirectUri: string; error?: string }
  ): Promise<ConnectorCatalogEntry> {
    const connectorId = this.requireDefinition(id);
    const pending = options.state ? this.pending.get(options.state) : undefined;
    if (options.state) this.pending.delete(options.state);
    if (!pending || pending.id !== connectorId) {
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
        redirectUri: options.redirectUri,
        ...(pending.verifier ? { codeVerifier: pending.verifier } : {}),
        ...(pending.shop ? { shop: pending.shop } : {}),
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
      });
    } catch (error) {
      throw new ConnectorServiceError(
        502,
        "oauth_exchange_failed",
        (connectorDefinition(connectorId)?.name ?? connectorId) +
          " could not complete sign-in just now — try again in a moment.",
        {
          retryable: true,
          detail: "OAuth code exchange failed: " + (error instanceof Error ? error.message : String(error))
        }
      );
    }
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(tokens.extra ?? {})) {
      if (typeof value === "string" && value) fields[key] = value;
    }
    if (pending.shop) fields.shop = pending.shop;
    const stored = encodeOAuthCredential(tokens, fields);
    const verified = await this.verify(connectorId, stored);
    const scopes = splitScopes(tokens.scope);
    this.deps.connections.set(
      pending.accountId,
      connectorId,
      stored,
      verified.accountLabel,
      scopes.length ? scopes : verified.scopes
    );
    return this.entry(pending.accountId, connectorId);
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
    if (!provider || !clientId || !clientSecret) return stored;
    try {
      const refreshed = await refreshOAuthToken(id, {
        refreshToken: parsed.refreshToken,
        clientId,
        clientSecret,
        ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {})
      });
      const tokens = {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? parsed.refreshToken,
        ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
        ...((refreshed.scope ?? parsed.scope) ? { scope: refreshed.scope ?? parsed.scope } : {}),
        ...((refreshed.extra ?? parsed.extra) ? { extra: refreshed.extra ?? parsed.extra } : {})
      };
      const next = encodeOAuthCredential(tokens, parsed.fields ?? {});
      const connection = this.deps.connections.get(accountId, id);
      const scopes = splitScopes(tokens.scope);
      this.deps.connections.set(
        accountId,
        id,
        next,
        connection?.login ?? id,
        scopes.length ? scopes : (connection?.scopes ?? [])
      );
      return next;
    } catch (error) {
      this.deps.connections.markStale(accountId, id);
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
          "GitHub rejected that token — check it and try again, or reconnect in Settings.",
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
