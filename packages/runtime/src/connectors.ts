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
import type { Connections } from "./connections.js";

export type ConnectorStatus = "connected" | "available" | "needs_setup";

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

  constructor(
    status: number,
    code: string,
    message: string,
    options: { action?: string; retryable?: boolean; detail?: string } = {}
  ) {
    super(message);
    this.name = "ConnectorServiceError";
    this.status = status;
    this.code = code;
    if (options.action) this.action = options.action;
    this.retryable = options.retryable ?? false;
    if (options.detail) this.detail = options.detail;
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

  constructor(deps: ConnectorServiceDeps) {
    this.deps = deps;
  }

  private operatorConfigured(id: ConnectorId): boolean {
    const definition = connectorDefinition(id);
    if (!definition?.operatorEnv) return true;
    return definition.operatorEnv.every((name) => (this.deps.env[name] ?? "").trim().length > 0);
  }

  entry(accountId: string, id: ConnectorId): ConnectorCatalogEntry {
    const definition = connectorDefinition(id);
    if (!definition) {
      throw new ConnectorServiceError(404, "connector_unknown", "Unknown connector: " + id);
    }
    const connection = this.deps.connections.get(accountId, id);
    const status: ConnectorStatus = connection
      ? "connected"
      : this.operatorConfigured(id)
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
      stored = this.deps.connections.token(accountId, connectorId);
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

  private async verify(
    id: ConnectorId,
    stored: string
  ): Promise<{ accountLabel: string; scopes: string[] }> {
    if (id === "github") {
      let user: { login: string; scopes: string[] } | null;
      try {
        user = await this.deps.verifyGitHubToken(stored);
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
