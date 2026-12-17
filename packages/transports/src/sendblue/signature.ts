import { timingSafeEqual } from "node:crypto";

export const SENDBLUE_WEBHOOK_SECRET_HEADER = "x-sendblue-secret";

export function verifySendblueWebhook(headers: Headers, secret: string): void {
  if (!secret) throw new Error("sendblue: webhook secret not configured");
  const provided = headers.get(SENDBLUE_WEBHOOK_SECRET_HEADER);
  if (!provided) throw new Error("sendblue: missing webhook secret");

  const expectedBytes = Buffer.from(secret, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  if (expectedBytes.length !== providedBytes.length || !timingSafeEqual(expectedBytes, providedBytes)) {
    throw new Error("sendblue: webhook secret mismatch");
  }
}
