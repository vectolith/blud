/**
 * Verifies Supabase access tokens so the app can offer "Sign in with Google".
 * Tokens are checked against the project's published JWKS (ES256) using
 * node:crypto only. Nothing secret lives in this file.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature } from "node:crypto";

export interface SupabaseIdentity {
  sub: string;
  email: string;
}

/** The Blud Supabase project (public URL; override with BLUD_SUPABASE_URL). */
export const SUPABASE_URL_DEFAULT = "https://ayckgdgzmpdxeyygirzc.supabase.co";

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface JwtPayload {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  sub?: unknown;
  email?: unknown;
  app_metadata?: { provider?: unknown };
  user_metadata?: { email_verified?: unknown };
  email_confirmed_at?: unknown;
  nbf?: unknown;
}

interface Jwk {
  kty?: string;
  alg?: string;
  use?: string;
  kid?: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
  ext?: boolean;
  key_ops?: string[];
  [key: string]: unknown;
}

const JWKS_TTL_MS = 60 * 60 * 1000;
/** Minimum gap between unknown-kid forced refetches (rotation vs DoS). */
const JWKS_REFETCH_MIN_MS = 60 * 1000;

let jwksCache: { url: string; fetchedAt: number; keys: Jwk[] } | null = null;
let lastForcedRefetchAt = 0;
let jwksInFlight: Promise<Jwk[] | null> | null = null;
const JWKS_MAX_BYTES = 256 * 1024;
const negativeKids = new Map<string, number>();

function decodeJsonPart<T>(part: string): T | null {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

async function fetchJwks(jwksUrl: string, force = false): Promise<Jwk[] | null> {
  if (
    !force &&
    jwksCache &&
    jwksCache.url === jwksUrl &&
    Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS
  ) {
    return jwksCache.keys;
  }
  if (jwksInFlight) return jwksInFlight;
  jwksInFlight = (async (): Promise<Jwk[] | null> => {
    try {
      const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > JWKS_MAX_BYTES) return null;
      let raw = "";
      if (res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > JWKS_MAX_BYTES) { await reader.cancel().catch(() => undefined); return null; }
          raw += decoder.decode(value, { stream: true });
        }
        raw += decoder.decode();
      } else {
        raw = await res.text();
        if (raw.length > JWKS_MAX_BYTES) return null;
      }
      const body = JSON.parse(raw) as { keys?: unknown };
      if (!Array.isArray(body.keys) || body.keys.length > 32) return null;
      const keys = body.keys as Jwk[];
      jwksCache = { url: jwksUrl, fetchedAt: Date.now(), keys };
      return keys;
    } catch {
      return null;
    } finally {
      jwksInFlight = null;
    }
  })();
  return jwksInFlight;
}

/** Returns the verified Google identity for a Supabase access token, or null. */
export async function verifySupabaseToken(
  token: string,
  supabaseUrl: string,
  jwtSecret?: string
): Promise<SupabaseIdentity | null> {
  if (token.length > 8192) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const headerPart = parts[0] ?? "";
  const payloadPart = parts[1] ?? "";
  const signaturePart = parts[2] ?? "";
  const header = decodeJsonPart<JwtHeader>(headerPart);
  const payload = decodeJsonPart<JwtPayload>(payloadPart);
  if (!header || !payload) return null;
  const signedData = headerPart + "." + payloadPart;
  const signature = Buffer.from(signaturePart, "base64url");
  const base = supabaseUrl.trim().replace(/\/+$/, "");
  const alg = typeof header.alg === "string" ? header.alg : "";
  let valid = false;
  if (alg === "HS256" && jwtSecret) {
    const expected = createHmac("sha256", jwtSecret).update(signedData).digest();
    valid = expected.length === signature.length && timingSafeEqual(expected, signature);
  } else if (alg === "ES256") {
    const jwksUrl = base + "/auth/v1/.well-known/jwks.json";
    const findKey = (keys: Jwk[] | null) =>
      keys?.find((candidate) => typeof header.kid === "string" && candidate.kid === header.kid);
    const kid = typeof header.kid === "string" ? header.kid : "";
    if (kid && (negativeKids.get(kid) ?? 0) > Date.now()) return null;
    let key = findKey(await fetchJwks(jwksUrl));
    if (!key && Date.now() - lastForcedRefetchAt >= JWKS_REFETCH_MIN_MS) {
      // Unknown kid may be a just-rotated signing key: refetch once
      // (rate-limited) instead of rejecting valid tokens for the TTL.
      lastForcedRefetchAt = Date.now();
      key = findKey(await fetchJwks(jwksUrl, true));
    }
    if (!key) {
      if (kid) {
        if (negativeKids.size > 256) negativeKids.clear();
        negativeKids.set(kid, Date.now() + JWKS_REFETCH_MIN_MS);
      }
      return null;
    }
    try {
      const publicKey = createPublicKey({ key, format: "jwk" });
      valid = verifySignature("sha256", Buffer.from(signedData), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature);
    } catch {
      valid = false;
    }
  }
  if (!valid) return null;
  if (payload.iss !== base + "/auth/v1") return null;
  if (payload.aud !== "authenticated") return null;
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) return null;
  if (typeof payload.nbf === "number" && payload.nbf * 1000 > Date.now() + 60_000) return null;
  // Require positive proof the email is verified/confirmed: an absent
  // or false claim must never link/sign in an account by address.
  const emailVerified =
    payload.user_metadata?.email_verified === true ||
    (typeof payload.email_confirmed_at === "string" && payload.email_confirmed_at.length > 0);
  if (!emailVerified) return null;
  const provider = payload.app_metadata && typeof payload.app_metadata.provider === "string" ? payload.app_metadata.provider : "";
  if (provider !== "google") return null;
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email || typeof payload.sub !== "string" || payload.sub.length === 0) return null;
  return { sub: payload.sub, email };
}
