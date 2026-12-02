import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import { db } from "@db";
import { integrationAuthorizationAttempts } from "@db/schema";
import {
  authorizationAttemptAad,
  decryptCredential,
  encryptCredential,
  type CredentialKeyring,
} from "../../../integrations/credential-encryption";
import type { IntegrationProviderKey } from "../../../integrations/registry";

const attemptLifetimeMs = 10 * 60 * 1000;

export function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export async function createAuthorizationAttempt(input: {
  ownerUserId: string;
  providerKey: IntegrationProviderKey;
  redirectUri: string;
  keyring: CredentialKeyring;
}) {
  const id = randomUUID();
  const state = randomBytes(32).toString("base64url");
  const { verifier, challenge } = createPkcePair();
  const encrypted = encryptCredential(
    verifier,
    input.keyring,
    authorizationAttemptAad(input.ownerUserId, id)
  );
  await db.insert(integrationAuthorizationAttempts).values({
    id,
    ownerUserId: input.ownerUserId,
    providerKey: input.providerKey,
    stateHash: createHash("sha256").update(state).digest("hex"),
    pkceVerifierCiphertext: encrypted.ciphertext,
    pkceVerifierIv: encrypted.iv,
    pkceVerifierAuthTag: encrypted.authTag,
    keyVersion: encrypted.keyVersion,
    redirectUri: input.redirectUri,
    status: "pending",
    expiresAt: new Date(Date.now() + attemptLifetimeMs),
  });
  return { state, codeChallenge: challenge };
}

export async function consumeAuthorizationAttempt(input: {
  ownerUserId: string;
  providerKey: IntegrationProviderKey;
  state: string;
  keyring: CredentialKeyring;
}) {
  if (input.state.length < 32 || input.state.length > 128) return null;
  const stateHash = createHash("sha256").update(input.state).digest("hex");
  const now = new Date();
  const [attempt] = await db
    .update(integrationAuthorizationAttempts)
    .set({ status: "completed", consumedAt: now })
    .where(
      and(
        eq(integrationAuthorizationAttempts.ownerUserId, input.ownerUserId),
        eq(integrationAuthorizationAttempts.providerKey, input.providerKey),
        eq(integrationAuthorizationAttempts.stateHash, stateHash),
        eq(integrationAuthorizationAttempts.status, "pending"),
        gt(integrationAuthorizationAttempts.expiresAt, now)
      )
    )
    .returning({
      id: integrationAuthorizationAttempts.id,
      redirectUri: integrationAuthorizationAttempts.redirectUri,
      ciphertext: integrationAuthorizationAttempts.pkceVerifierCiphertext,
      iv: integrationAuthorizationAttempts.pkceVerifierIv,
      authTag: integrationAuthorizationAttempts.pkceVerifierAuthTag,
      keyVersion: integrationAuthorizationAttempts.keyVersion,
    });
  if (!attempt) return null;
  try {
    const codeVerifier = decryptCredential(
      {
        algorithm: "aes-256-gcm",
        ciphertext: attempt.ciphertext,
        iv: attempt.iv,
        authTag: attempt.authTag,
        keyVersion: attempt.keyVersion,
      },
      input.keyring,
      authorizationAttemptAad(input.ownerUserId, attempt.id)
    );
    return { id: attempt.id, redirectUri: attempt.redirectUri, codeVerifier };
  } catch (error) {
    await failAuthorizationAttempt({
      ownerUserId: input.ownerUserId,
      providerKey: input.providerKey,
      attemptId: attempt.id,
    });
    const provider = input.providerKey === "github" ? "GitHub" : "Google";
    throw new Error(
      `${provider} authorization attempt could not be decrypted.`,
      { cause: error }
    );
  }
}

export async function failAuthorizationAttempt(input: {
  ownerUserId: string;
  providerKey: IntegrationProviderKey;
  attemptId: string;
}) {
  await db
    .update(integrationAuthorizationAttempts)
    .set({ status: "failed" })
    .where(
      and(
        eq(integrationAuthorizationAttempts.id, input.attemptId),
        eq(integrationAuthorizationAttempts.ownerUserId, input.ownerUserId),
        eq(integrationAuthorizationAttempts.providerKey, input.providerKey),
        eq(integrationAuthorizationAttempts.status, "completed")
      )
    );
}
