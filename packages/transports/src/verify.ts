import { createHmac, createPublicKey, createVerify, timingSafeEqual, type KeyObject } from "node:crypto";

export function hmacSha256Hex(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

export function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("base64");
}

export function hmacSha1Base64(secret: string, payload: string): string {
  return createHmac("sha1", secret).update(payload, "utf8").digest("base64");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

interface JwtPayload {
  exp?: number;
  nbf?: number;
  iat?: number;
  iss?: string;
  aud?: string | string[];
  email?: string;
}

interface JwksKey {
  kid?: string;
  kty?: string;
  x5c?: string[];
  n?: string;
  e?: string;
}

const keyCache = new Map<string, { fetchedAt: number; keys: Map<string, KeyObject> }>();
const KEY_TTL_MS = 10 * 60 * 1000;
const JWKS_MAX_BYTES = 256 * 1024;
const negativeKids = new Map<string, number>();
const jwksInFlight = new Map<string, Promise<Map<string, KeyObject>>>();

async function readJsonCapped(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > JWKS_MAX_BYTES) throw new Error("jwks body too large");
  if (!response.body) {
    const text = await response.text();
    if (text.length > JWKS_MAX_BYTES) throw new Error("jwks body too large");
    return JSON.parse(text) as unknown;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > JWKS_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("jwks body too large");
    }
  }
  return JSON.parse(text + decoder.decode()) as unknown;
}

function pemFromDer(der: Buffer): string {
  return "-----BEGIN CERTIFICATE-----\n" + der.toString("base64").match(/.{1,64}/g)!.join("\n") + "\n-----END CERTIFICATE-----";
}

/**
 * Turn one JWKS entry into a KeyObject. x5c entries are certificates;
 * bare RSA keys (n/e, what Bot Framework publishes) go through Node's JWK
 * import — hand-rolled DER length encoding breaks on 2048-bit moduli.
 */
function keyFromJwk(key: JwksKey): KeyObject {
  if (key.x5c && key.x5c.length > 0) {
    return createPublicKey(pemFromDer(Buffer.from(key.x5c[0] ?? "", "base64")));
  }
  if (key.n && key.e) {
    return createPublicKey({
      key: { kty: key.kty ?? "RSA", n: key.n, e: key.e },
      format: "jwk"
    });
  }
  throw new Error("unsupported jwks key");
}

async function loadKeys(
  jwksUrl: string,
  fetcher: typeof fetch,
  force = false
): Promise<Map<string, KeyObject>> {
  const cached = keyCache.get(jwksUrl);
  if (!force && cached && Date.now() - cached.fetchedAt < KEY_TTL_MS) return cached.keys;
  const inFlight = jwksInFlight.get(jwksUrl);
  if (inFlight) return inFlight;
  const load = (async (): Promise<Map<string, KeyObject>> => {
  const response = await fetcher(jwksUrl, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("jwks fetch failed: " + response.status);
  const payload = (await readJsonCapped(response)) as { keys?: JwksKey[] };
  if (payload.keys && payload.keys.length > 64) throw new Error("jwks has too many keys");
  const keys = new Map<string, KeyObject>();
  for (const key of payload.keys ?? []) {
    if (!key.kid) continue;
    try {
      keys.set(key.kid, keyFromJwk(key));
    } catch {
      /* one unusable key must not poison the rest of the set */
    }
  }
  keyCache.set(jwksUrl, { fetchedAt: Date.now(), keys });
  return keys;
  })();
  jwksInFlight.set(jwksUrl, load);
  try {
    return await load;
  } finally {
    jwksInFlight.delete(jwksUrl);
  }
}

export interface VerifyJwtChecks {
  audience?: string;
  issuer?: string;
  email?: string;
  skewSeconds?: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  nowSeconds?: number;
}

/**
 * Verify a RS256 JWT against a JWKS (or Google's plain certificate map).
 * `exp` is mandatory — a token without one never expires and is rejected —
 * and `nbf`, when present, must have passed. Audience/issuer/email are
 * checked when the caller supplies them; channel adapters that know their
 * audience must supply it (fail-closed registration ensures they can).
 */
export async function verifyJwt(
  token: string,
  jwksUrl: string,
  checks: VerifyJwtChecks = {}
): Promise<JwtPayload> {
  const fetcher = checks.fetch ?? fetch;
  if (token.length > 16384) throw new Error("jwt too large");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed jwt");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  let header: { alg?: string; kid?: string };
  try {
    header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as { alg?: string; kid?: string };
  } catch {
    throw new Error("malformed jwt header");
  }
  if (header.alg !== "RS256") throw new Error("unsupported jwt alg: " + String(header.alg));
  const kid = header.kid;
  if (!kid) throw new Error("jwt has no kid");

  const negativeKey = jwksUrl + "|" + kid;
  if ((negativeKids.get(negativeKey) ?? 0) > Date.now()) throw new Error("no key for jwt kid: " + kid);
  let key: KeyObject | undefined;
  try {
    key = (await loadKeys(jwksUrl, fetcher)).get(kid);
    if (!key) {
      // Unknown kid: keys may have rotated since the cache filled.
      key = (await loadKeys(jwksUrl, fetcher, true)).get(kid);
    }
  } catch {
    key = undefined;
  }

  if (!key) {
    // Google's oauth2/v1/certs has no "keys" wrapper: the body is a kid -> PEM map.
    const response = await fetcher(jwksUrl, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error("cert fetch failed: " + response.status);
    const map = (await readJsonCapped(response)) as Record<string, string>;
    const candidate = map[kid];
    if (typeof candidate === "string" && candidate.includes("BEGIN CERTIFICATE")) {
      key = createPublicKey(candidate);
    }
  }

  if (!key) {
    if (negativeKids.size > 512) negativeKids.clear();
    negativeKids.set(negativeKey, Date.now() + 60_000);
    throw new Error("no key for jwt kid: " + kid);
  }

  const verifier = createVerify("RSA-SHA256");
  verifier.update(headerPart + "." + payloadPart, "utf8");
  if (!verifier.verify(key, Buffer.from(signaturePart, "base64url"))) throw new Error("jwt signature mismatch");

  let payload: JwtPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as JwtPayload;
  } catch {
    throw new Error("malformed jwt payload");
  }
  const now = checks.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = checks.skewSeconds ?? 120;
  if (typeof payload.exp !== "number") throw new Error("jwt has no exp");
  if (payload.exp + skew < now) throw new Error("jwt expired");
  if (typeof payload.nbf === "number" && payload.nbf - skew > now) throw new Error("jwt not yet valid");

  if (checks.audience) {
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(checks.audience)) throw new Error("jwt audience mismatch");
  }
  if (checks.issuer && payload.iss !== checks.issuer) throw new Error("jwt issuer mismatch");
  if (checks.email && payload.email !== checks.email) throw new Error("jwt email mismatch");

  return payload;
}

/** Linear and Slack both sign raw bodies with HMAC-SHA256 hex/Base64. */
export function verifyHmacHex(secret: string, rawBody: string, provided: string | undefined): void {
  if (!provided) throw new Error("missing signature header");
  if (!safeEqual(hmacSha256Hex(secret, rawBody), provided)) throw new Error("signature mismatch");
}
