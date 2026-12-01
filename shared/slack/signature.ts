import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Slack signs every request with v0 HMAC-SHA256 over "v0:<timestamp>:<raw body>".
 * Reject anything that fails the digest or arrived outside the replay window.
 */
export const SLACK_SIGNATURE_VERSION = "v0";
export const DEFAULT_TOLERANCE_SECONDS = 60 * 5;

export interface SlackSignatureInput {
  signingSecret: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  body: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}

export type SlackSignatureDecision =
  | { ok: true }
  | { ok: false; status: number; error: string };

function reject(status: number, error: string): SlackSignatureDecision {
  return { ok: false, status, error };
}

export function signSlackRequest(
  signingSecret: string,
  timestamp: string,
  body: string
): string {
  const digest = createHmac("sha256", signingSecret)
    .update(SLACK_SIGNATURE_VERSION + ":" + timestamp + ":" + body)
    .digest("hex");
  return SLACK_SIGNATURE_VERSION + "=" + digest;
}

export function verifySlackSignature(
  input: SlackSignatureInput
): SlackSignatureDecision {
  const { signingSecret, timestamp, signature, body } = input;
  if (signingSecret.length === 0) {
    return reject(500, "Signing secret is not configured");
  }
  if (!timestamp || !signature) return reject(401, "Missing signature headers");
  if (!/^\d{1,12}$/u.test(timestamp)) return reject(401, "Malformed timestamp");

  const toleranceSeconds = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > toleranceSeconds) {
    return reject(401, "Stale request timestamp");
  }

  const expected = signSlackRequest(signingSecret, timestamp, body);
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return reject(401, "Signature mismatch");
  }
  if (!timingSafeEqual(expectedBuf, providedBuf)) {
    return reject(401, "Signature mismatch");
  }
  return { ok: true };
}
