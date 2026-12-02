import { randomUUID } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { db } from "@db";
import {
  integrationActionGrants,
  integrationConnectionScopes,
  integrationConnections,
  integrationCredentials,
  user,
} from "@db/schema";
import {
  decryptCredential,
  encryptCredential,
  integrationCredentialAad,
  type CredentialKeyring,
} from "../../../integrations/credential-encryption";
import {
  GoogleOAuthError,
  refreshGoogleToken,
  revokeGoogleToken,
  type GoogleAccount,
  type GoogleToken,
} from "../../../integrations/google-workspace/oauth";
import { googleWorkspaceScopes } from "@shared/google-workspace/connection";

const bundleSchema = z.object({
  accessToken: z.string().min(1),
  expiresAt: z.iso.datetime(),
  refreshToken: z.string().min(1),
});

export async function saveGoogleConnection(input: {
  ownerUserId: string;
  account: GoogleAccount;
  token: GoogleToken;
  keyring: CredentialKeyring;
}) {
  const scopes = new Set(input.token.scope.split(/\s+/u).filter(Boolean));
  if (
    !input.token.refresh_token ||
    googleWorkspaceScopes.some(
      (scope) => scope.startsWith("https://") && !scopes.has(scope)
    )
  ) {
    throw new GoogleOAuthError(
      "Google did not grant all required permissions and offline access.",
      true
    );
  }
  const now = new Date();
  const expiresAt = new Date(now.getTime() + input.token.expires_in * 1000);
  const bundle = JSON.stringify({
    accessToken: input.token.access_token,
    refreshToken: input.token.refresh_token,
    expiresAt: expiresAt.toISOString(),
  });
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, input.ownerUserId))
      .for("update");
    if (!owner) throw new Error("Google connection owner is unavailable.");
    const [connection] = await tx
      .insert(integrationConnections)
      .values({
        id: randomUUID(),
        ownerUserId: input.ownerUserId,
        providerKey: "google_workspace",
        providerAccountId: input.account.sub,
        displayName: input.account.email,
        status: "active",
        lastUsedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          integrationConnections.ownerUserId,
          integrationConnections.providerKey,
          integrationConnections.providerAccountId,
        ],
        set: {
          displayName: input.account.email,
          status: "active",
          revokedAt: null,
          updatedAt: now,
          lastUsedAt: now,
        },
      })
      .returning({ id: integrationConnections.id });
    if (!connection) throw new Error("Google connection could not be saved.");
    const oldConnections = await tx
      .update(integrationConnections)
      .set({ status: "revoked", revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(integrationConnections.ownerUserId, input.ownerUserId),
          eq(integrationConnections.providerKey, "google_workspace"),
          ne(integrationConnections.id, connection.id),
          ne(integrationConnections.status, "revoked")
        )
      )
      .returning({ id: integrationConnections.id });
    /* oxlint-disable eslint/no-await-in-loop -- Clear each old connection inside the owner-locked transaction. */
    for (const old of oldConnections) {
      await tx
        .delete(integrationCredentials)
        .where(
          and(
            eq(integrationCredentials.ownerUserId, input.ownerUserId),
            eq(integrationCredentials.connectionId, old.id)
          )
        );
      await tx
        .delete(integrationConnectionScopes)
        .where(
          and(
            eq(integrationConnectionScopes.ownerUserId, input.ownerUserId),
            eq(integrationConnectionScopes.connectionId, old.id)
          )
        );
      await tx
        .delete(integrationActionGrants)
        .where(
          and(
            eq(integrationActionGrants.ownerUserId, input.ownerUserId),
            eq(integrationActionGrants.connectionId, old.id)
          )
        );
    }
    /* oxlint-enable eslint/no-await-in-loop */
    const encrypted = encryptCredential(
      bundle,
      input.keyring,
      integrationCredentialAad(input.ownerUserId, connection.id, "oauth_tokens")
    );
    await tx
      .insert(integrationCredentials)
      .values({
        id: randomUUID(),
        ownerUserId: input.ownerUserId,
        connectionId: connection.id,
        credentialType: "oauth_tokens",
        ...encrypted,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [
          integrationCredentials.connectionId,
          integrationCredentials.credentialType,
        ],
        set: { ...encrypted, expiresAt, updatedAt: now },
      });
    await tx
      .delete(integrationActionGrants)
      .where(
        and(
          eq(integrationActionGrants.connectionId, connection.id),
          eq(integrationActionGrants.ownerUserId, input.ownerUserId)
        )
      );
    await tx
      .delete(integrationConnectionScopes)
      .where(
        and(
          eq(integrationConnectionScopes.connectionId, connection.id),
          eq(integrationConnectionScopes.ownerUserId, input.ownerUserId)
        )
      );
    if (scopes.size) {
      await tx.insert(integrationConnectionScopes).values(
        [...scopes].map((scope) => ({
          ownerUserId: input.ownerUserId,
          connectionId: connection.id,
          scope,
        }))
      );
    }
    return connection.id;
  });
}

export async function getGoogleAccessToken(input: {
  ownerUserId: string;
  clientId: string;
  clientSecret: string;
  keyring: CredentialKeyring;
  signal?: AbortSignal;
}) {
  input.signal?.throwIfAborted();
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, input.ownerUserId))
      .for("update");
    if (!owner) return null;
    const [record] = await tx
      .select({
        connectionId: integrationConnections.id,
        credential: {
          algorithm: integrationCredentials.algorithm,
          ciphertext: integrationCredentials.ciphertext,
          iv: integrationCredentials.iv,
          authTag: integrationCredentials.authTag,
          keyVersion: integrationCredentials.keyVersion,
        },
      })
      .from(integrationConnections)
      .innerJoin(
        integrationCredentials,
        and(
          eq(integrationCredentials.connectionId, integrationConnections.id),
          eq(
            integrationCredentials.ownerUserId,
            integrationConnections.ownerUserId
          ),
          eq(integrationCredentials.credentialType, "oauth_tokens")
        )
      )
      .where(
        and(
          eq(integrationConnections.ownerUserId, input.ownerUserId),
          eq(integrationConnections.providerKey, "google_workspace"),
          eq(integrationConnections.status, "active")
        )
      )
      .for("update")
      .limit(1);
    if (!record) return null;
    input.signal?.throwIfAborted();
    if (record.credential.algorithm !== "aes-256-gcm") {
      throw new Error("Unsupported Google credential algorithm.");
    }
    const aad = integrationCredentialAad(
      input.ownerUserId,
      record.connectionId,
      "oauth_tokens"
    );
    const plaintext = decryptCredential(
      { ...record.credential, algorithm: "aes-256-gcm" },
      input.keyring,
      aad
    );
    const bundle = bundleSchema.parse(JSON.parse(plaintext));
    if (Date.parse(bundle.expiresAt) > Date.now() + 60_000) {
      return bundle.accessToken;
    }
    let token: GoogleToken;
    try {
      token = await refreshGoogleToken({
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        refreshToken: bundle.refreshToken,
        signal: input.signal,
      });
    } catch (error) {
      if (
        !(error instanceof GoogleOAuthError) ||
        !error.reauthorizationRequired
      )
        throw error;
      await tx
        .update(integrationConnections)
        .set({
          status: "reauthorization_required",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(integrationConnections.id, record.connectionId),
            eq(integrationConnections.ownerUserId, input.ownerUserId)
          )
        );
      return null;
    }
    const granted = new Set(token.scope.split(/\s+/u));
    if (
      googleWorkspaceScopes.some(
        (scope) => scope.startsWith("https://") && !granted.has(scope)
      )
    ) {
      await tx
        .update(integrationConnections)
        .set({
          status: "reauthorization_required",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(integrationConnections.id, record.connectionId),
            eq(integrationConnections.ownerUserId, input.ownerUserId)
          )
        );
      return null;
    }
    const expiresAt = new Date(Date.now() + token.expires_in * 1000);
    const encrypted = encryptCredential(
      JSON.stringify({
        accessToken: token.access_token,
        refreshToken: token.refresh_token ?? bundle.refreshToken,
        expiresAt: expiresAt.toISOString(),
      }),
      input.keyring,
      aad
    );
    await tx
      .update(integrationCredentials)
      .set({
        ...encrypted,
        expiresAt,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(integrationCredentials.connectionId, record.connectionId),
          eq(integrationCredentials.ownerUserId, input.ownerUserId),
          eq(integrationCredentials.credentialType, "oauth_tokens")
        )
      );
    return token.access_token;
  });
}

export async function disconnectGoogle(input: {
  ownerUserId: string;
  keyring: CredentialKeyring;
}) {
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, input.ownerUserId))
      .for("update");
    if (!owner) return { found: false, remoteRevoked: false };
    const [record] = await tx
      .select({
        connectionId: integrationConnections.id,
        credential: {
          algorithm: integrationCredentials.algorithm,
          ciphertext: integrationCredentials.ciphertext,
          iv: integrationCredentials.iv,
          authTag: integrationCredentials.authTag,
          keyVersion: integrationCredentials.keyVersion,
        },
      })
      .from(integrationConnections)
      .leftJoin(
        integrationCredentials,
        and(
          eq(integrationCredentials.connectionId, integrationConnections.id),
          eq(
            integrationCredentials.ownerUserId,
            integrationConnections.ownerUserId
          ),
          eq(integrationCredentials.credentialType, "oauth_tokens")
        )
      )
      .where(
        and(
          eq(integrationConnections.ownerUserId, input.ownerUserId),
          eq(integrationConnections.providerKey, "google_workspace"),
          ne(integrationConnections.status, "revoked")
        )
      )
      .for("update", { of: integrationConnections })
      .limit(1);
    if (!record) return { found: false, remoteRevoked: false };
    let remoteRevoked = false;
    if (record.credential) {
      if (record.credential.algorithm !== "aes-256-gcm")
        throw new Error("Unsupported Google credential algorithm.");
      const plaintext = decryptCredential(
        { ...record.credential, algorithm: "aes-256-gcm" },
        input.keyring,
        integrationCredentialAad(
          input.ownerUserId,
          record.connectionId,
          "oauth_tokens"
        )
      );
      const bundle = bundleSchema.parse(JSON.parse(plaintext));
      try {
        await revokeGoogleToken(bundle.refreshToken);
        remoteRevoked = true;
      } catch {
        // Local credentials must still be removed; the caller receives the remote result.
      }
    }
    await tx
      .update(integrationConnections)
      .set({
        status: "revoked",
        revokedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(integrationConnections.id, record.connectionId),
          eq(integrationConnections.ownerUserId, input.ownerUserId)
        )
      );
    await tx
      .delete(integrationCredentials)
      .where(
        and(
          eq(integrationCredentials.connectionId, record.connectionId),
          eq(integrationCredentials.ownerUserId, input.ownerUserId)
        )
      );
    await tx
      .delete(integrationConnectionScopes)
      .where(
        and(
          eq(integrationConnectionScopes.connectionId, record.connectionId),
          eq(integrationConnectionScopes.ownerUserId, input.ownerUserId)
        )
      );
    await tx
      .delete(integrationActionGrants)
      .where(
        and(
          eq(integrationActionGrants.connectionId, record.connectionId),
          eq(integrationActionGrants.ownerUserId, input.ownerUserId)
        )
      );
    return { found: true, remoteRevoked };
  });
}
