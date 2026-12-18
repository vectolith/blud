/**
 * Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload
 * encryption (RFC 8291), hand-rolled on node:crypto — zero deps.
 *
 * The VAPID keypair is generated once and persisted in the store
 * ("push_vapid", single row id "vapid"), so it rides the encrypted
 * SQLite snapshot backup with everything else and subscriptions stay
 * valid across redeploys. Subscriptions live in "push_subscriptions",
 * scoped by accountId exactly like memories/personal records: absent
 * accountId is the operator scope, and a caller only ever sees (or
 * deletes) rows in its own scope.
 *
 * Delivery is best-effort by design: notifyAccount never throws, dead
 * subscriptions (404/410 from the push service) are pruned, and other
 * failures are logged. Push complements email, never replaces it.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import {
  createCipheriv,
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign
} from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP } from "node:net";
import { isBlockedAddress } from "@blud/computer/http.js";
import type { Store } from "@blud/core/store.js";
import { nowIso } from "@blud/core/ids.js";

export const PUSH_VAPID_TABLE = "push_vapid";
export const PUSH_SUBSCRIPTIONS_TABLE = "push_subscriptions";

export interface PushSubscriptionRecord {
  id: string;
  /** Owning account. Absent on operator-scope subscriptions. */
  accountId?: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
}

interface VapidRecord {
  id: string;
  /** base64url uncompressed P-256 point (65 bytes) — the applicationServerKey. */
  publicKey: string;
  /** base64url private scalar (32 bytes). Store-only; never served. */
  privateKey: string;
  createdAt: string;
}

export interface PushPayload {
  title: string;
  body: string;
  /** Same-origin path the notification opens. Defaults to "/". */
  url?: string;
  tag?: string;
}

const b64url = (bytes: Buffer): string => bytes.toString("base64url");
const fromB64url = (value: string): Buffer => Buffer.from(value, "base64url");

/** Fresh P-256 VAPID keypair: public point + private scalar, base64url. */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" }) as { x: string; y: string; d: string };
  const point = Buffer.concat([Buffer.from([0x04]), fromB64url(jwk.x), fromB64url(jwk.y)]);
  return { publicKey: b64url(point), privateKey: jwk.d };
}

// One in-flight ensure per store, so concurrent first requests cannot
// mint two keypairs and orphan the subscriptions made against the loser.
const vapidInFlight = new WeakMap<Store, Promise<VapidRecord>>();

/** Load the persisted VAPID keypair, generating + persisting it on first use. */
export function ensureVapidKeys(store: Store): Promise<VapidRecord> {
  const existing = vapidInFlight.get(store);
  if (existing) return existing;
  const work = (async (): Promise<VapidRecord> => {
    const stored = await store.get<VapidRecord>(PUSH_VAPID_TABLE, "vapid");
    if (stored?.publicKey && stored?.privateKey) return stored;
    const record: VapidRecord = {
      id: "vapid",
      ...generateVapidKeys(),
      createdAt: nowIso()
    };
    await store.put(PUSH_VAPID_TABLE, record);
    return record;
  })();
  vapidInFlight.set(store, work);
  // A failed ensure must not wedge every later call on the same rejection.
  work.catch(() => vapidInFlight.delete(store));
  return work;
}

/**
 * VAPID JWT (ES256): aud is the push endpoint's origin, exp ≤ 24h out,
 * sub identifies the sender (mailto: or https: URL, per RFC 8292).
 */
export function vapidJwt(
  keys: { publicKey: string; privateKey: string },
  audience: string,
  subject: string,
  nowMs: number = Date.now()
): string {
  const point = fromB64url(keys.publicKey);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64url(point.subarray(1, 33)),
    y: b64url(point.subarray(33, 65)),
    d: keys.privateKey
  };
  const header = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const payload = b64url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(nowMs / 1000) + 12 * 60 * 60,
        sub: subject
      }),
      "utf8"
    )
  );
  const signingInput = header + "." + payload;
  const signature = cryptoSign("sha256", Buffer.from(signingInput, "utf8"), {
    key: createPrivateKey({ key: jwk, format: "jwk" }),
    dsaEncoding: "ieee-p1363"
  });
  return signingInput + "." + b64url(signature);
}

function hkdfExtract(salt: Buffer, ikm: Buffer): Buffer {
  return createHmac("sha256", salt).update(ikm).digest();
}

/** HKDF-Expand for outputs ≤ 32 bytes (one block is all RFC 8291 needs). */
function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
  return createHmac("sha256", prk)
    .update(Buffer.concat([info, Buffer.from([0x01])]))
    .digest()
    .subarray(0, length);
}

export interface EncryptOptions {
  /** Test seams: fixed salt / ephemeral key make the output reproducible. */
  salt?: Buffer;
  ephemeralPrivateKey?: Buffer;
}

/**
 * RFC 8291 aes128gcm encryption of one payload for one subscription.
 * Body layout: salt(16) || record size uint32BE || key id length(1) ||
 * ephemeral public key(65) || AES-128-GCM(plaintext || 0x02) || tag(16).
 * The 0x02 is the final-record padding delimiter; no extra padding.
 */
export function encryptPushPayload(
  subscription: { keys: { p256dh: string; auth: string } },
  plaintext: Buffer,
  options: EncryptOptions = {}
): Buffer {
  const receiverPublic = fromB64url(subscription.keys.p256dh);
  const authSecret = fromB64url(subscription.keys.auth);
  if (receiverPublic.length !== 65 || receiverPublic[0] !== 0x04) {
    throw new Error("invalid p256dh key");
  }
  if (authSecret.length < 16) throw new Error("invalid auth secret");

  const ecdh = createECDH("prime256v1");
  if (options.ephemeralPrivateKey) ecdh.setPrivateKey(options.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const senderPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(receiverPublic);

  // RFC 8291 §3.3: combine the ECDH secret with the auth secret.
  const prkKey = hkdfExtract(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    receiverPublic,
    senderPublic
  ]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);

  // RFC 8188 aes128gcm key/nonce derivation from the salt.
  const salt = options.salt ?? randomBytes(16);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16);
  const nonce = hkdfExpand(prk, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12);

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag()
  ]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = senderPublic.length;
  return Buffer.concat([header, senderPublic, ciphertext]);
}

/** Deterministic row id: one subscription per (scope, endpoint). */
export function subscriptionId(accountId: string | undefined, endpoint: string): string {
  return (
    "push_" +
    createHash("sha256")
      .update((accountId ?? "") + "\n" + endpoint, "utf8")
      .digest("base64url")
      .slice(0, 32)
  );
}

/** Validate a client-supplied subscription; returns an error string or null. */
export function subscriptionProblem(endpoint: unknown, keys: unknown): string | null {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > 2048) {
    return "endpoint is required";
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "endpoint must be a URL";
  }
  if (url.protocol !== "https:") return "endpoint must be https";
  if (url.username || url.password) return "endpoint must not contain credentials";
  // SSRF guard (first layer; delivery re-checks DNS and pins):
  // a subscription must never point at loopback/private/metadata.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    (isIP(host) !== 0 && isBlockedAddress(host))
  ) {
    return "endpoint host must be public";
  }
  if (!keys || typeof keys !== "object") return "keys are required";
  const { p256dh, auth } = keys as { p256dh?: unknown; auth?: unknown };
  if (typeof p256dh !== "string" || typeof auth !== "string") {
    return "keys.p256dh and keys.auth are required";
  }
  const point = fromB64url(p256dh);
  if (point.length !== 65 || point[0] !== 0x04) return "keys.p256dh is not a P-256 public key";
  if (fromB64url(auth).length < 16) return "keys.auth is too short";
  return null;
}

export type PushFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: Buffer; signal: AbortSignal }
) => Promise<{ status: number }>;

export interface PinnedPushFetchDeps {
  /** DNS seam for tests; defaults to the system resolver (all addresses). */
  lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
  /** HTTPS request seam for tests; defaults to node:https request. */
  request?: typeof httpsRequest;
}

/**
 * Delivery with SSRF pinning, mirroring @blud/computer/http: resolve
 * once, refuse if ANY address is non-public, dial only a validated
 * address (SNI/cert identity still the hostname), and never follow
 * redirects (a 3xx from a push service is just a failure). Plain
 * fetch() would follow a redirect to an internal address and would
 * re-resolve DNS between any check and the connect (rebinding).
 * The seams exist so the pinning itself is testable hermetically —
 * a real dial can only ever go to a public push endpoint.
 */
export function createPinnedPushFetch(deps: PinnedPushFetchDeps = {}): PushFetch {
  const lookup = deps.lookup ?? ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
  const request = deps.request ?? httpsRequest;
  return async (url, init) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new Error("push endpoint must be a public https URL");
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost")) {
      throw new Error("push endpoint host must be public");
    }
    const addresses = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await lookup(host);
    if (addresses.length === 0 || addresses.some(({ address }) => isBlockedAddress(address))) {
      throw new Error("push endpoint host must be public");
    }
    const pinned = addresses[0] as { address: string; family: number };
    return new Promise<{ status: number }>((resolvePromise, reject) => {
      const req = request(
        {
          protocol: "https:",
          hostname: host,
          port: parsed.port ? Number(parsed.port) : 443,
          path: parsed.pathname + parsed.search,
          method: init.method,
          headers: { ...init.headers, "content-length": String(init.body.length) },
          signal: init.signal,
          agent: false,
          lookup: ((_host: string, options: unknown, callback?: unknown) => {
            const cb = (typeof options === "function" ? options : callback) as (
              err: Error | null,
              address?: string | { address: string; family: number }[],
              family?: number
            ) => void;
            const opts = (typeof options === "object" && options !== null ? options : {}) as { all?: boolean };
            if (opts.all) cb(null, [pinned]);
            else cb(null, pinned.address, pinned.family);
          }) as never,
          autoSelectFamily: false,
          ...(isIP(host) ? {} : { servername: host }),
          rejectUnauthorized: true
        } as unknown as HttpsRequestOptions,
        (res) => {
          res.resume();
          res.on("end", () => resolvePromise({ status: res.statusCode ?? 0 }));
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      req.end(init.body);
    });
  };
}

const defaultFetch: PushFetch = createPinnedPushFetch();

export interface NotifyDeps {
  store: Store;
  /** VAPID sub claim, e.g. "mailto:you@example.com". */
  subject: string;
  log?: (message: string) => void;
  fetchImpl?: PushFetch;
}

/**
 * Push one notification to every subscription in a scope (accountId, or
 * undefined for operator). Dead subscriptions (404/410) are pruned;
 * other failures log and move on. Never throws. Returns counts.
 */
export async function notifyAccount(
  deps: NotifyDeps,
  accountId: string | undefined,
  payload: PushPayload
): Promise<{ sent: number; pruned: number; failed: number }> {
  const counts = { sent: 0, pruned: 0, failed: 0 };
  try {
    const subscriptions = (await deps.store.list<PushSubscriptionRecord>(PUSH_SUBSCRIPTIONS_TABLE)).filter(
      (sub) => (sub.accountId ?? undefined) === (accountId ?? undefined)
    );
    if (subscriptions.length === 0) return counts;
    subscriptions.splice(200); // hard cap per notify
    const vapid = await ensureVapidKeys(deps.store);
    // Push services cap payloads (~4KB encrypted); truncate fields so
    // an oversized title/body never makes every delivery fail.
    const capped = {
      title: String(payload.title ?? "").slice(0, 200),
      body: String(payload.body ?? "").slice(0, 1000),
      url: String(payload.url ?? "/").slice(0, 500),
      ...(payload.tag ? { tag: String(payload.tag).slice(0, 100) } : {})
    };
    const body = Buffer.from(JSON.stringify(capped), "utf8");
    if (body.length > 3500) return counts;
    const fetchImpl = deps.fetchImpl ?? defaultFetch;
    // Bounded parallelism: sequential delivery to many subscriptions
    // could stall a cron turn for 10s x N.
    const CONCURRENCY = 8;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const sub = subscriptions[cursor++];
        if (!sub) return;
        try {
          const audience = new URL(sub.endpoint).origin;
          const jwt = vapidJwt(vapid, audience, deps.subject);
          const response = await fetchImpl(sub.endpoint, {
            method: "POST",
            headers: {
              authorization: "vapid t=" + jwt + ", k=" + vapid.publicKey,
              "content-encoding": "aes128gcm",
              "content-type": "application/octet-stream",
              ttl: "86400",
              urgency: "normal"
            },
            body: encryptPushPayload(sub, body),
            signal: AbortSignal.timeout(10_000)
          });
          if (response.status === 404 || response.status === 410) {
            await deps.store.remove(PUSH_SUBSCRIPTIONS_TABLE, sub.id);
            counts.pruned += 1;
          } else if (response.status >= 200 && response.status < 300) {
            counts.sent += 1;
          } else {
            counts.failed += 1;
            deps.log?.("push delivery answered " + response.status + " for subscription " + sub.id);
          }
        } catch (error) {
          counts.failed += 1;
          deps.log?.(
            "push delivery failed for subscription " + sub.id + ": " +
              (error instanceof Error ? error.message : String(error))
          );
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, subscriptions.length) }, () => worker())
    );
  } catch (error) {
    deps.log?.("push notify failed: " + (error instanceof Error ? error.message : String(error)));
  }
  return counts;
}

/**
 * VAPID subject from config: explicit BLUD_PUSH_SUBJECT wins, else the
 * mail-from address as mailto:, else a placeholder (some push services
 * reject placeholder subjects — set BLUD_PUSH_SUBJECT in production).
 */
export function pushSubject(env: Record<string, string | undefined>, mailFrom: string): string {
  const explicit = (env.BLUD_PUSH_SUBJECT ?? "").trim();
  if (explicit) return explicit;
  const match = /[^\s<>]+@[^\s<>]+/.exec(mailFrom);
  if (match) return "mailto:" + match[0];
  return "mailto:blud@localhost";
}
