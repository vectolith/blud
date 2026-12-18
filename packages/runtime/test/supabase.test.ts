import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { verifySupabaseToken } from "@blud/runtime/supabase.js";

const URL_BASE = "https://example.supabase.co";
const SECRET = "test-supabase-jwt-secret";

function sign(payload: Record<string, unknown>, secret = SECRET): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", secret).update(header + "." + body).digest("base64url");
  return header + "." + body + "." + signature;
}

function googlePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: URL_BASE + "/auth/v1",
    aud: "authenticated",
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: "user-1",
    email: "Someone@Gmail.com",
    app_metadata: { provider: "google" },
    user_metadata: { email_verified: true },
    ...overrides
  };
}

test("a valid Supabase Google token verifies and normalises the email", async () => {
  const identity = await verifySupabaseToken(sign(googlePayload()), URL_BASE, SECRET);
  assert.deepEqual(identity, { sub: "user-1", email: "someone@gmail.com" });
});

test("a token signed with another secret is rejected", async () => {
  assert.equal(await verifySupabaseToken(sign(googlePayload(), "other-secret"), URL_BASE, SECRET), null);
});

test("a token from a non-Google provider is rejected", async () => {
  const token = sign(googlePayload({ app_metadata: { provider: "email" } }));
  assert.equal(await verifySupabaseToken(token, URL_BASE, SECRET), null);
});

test("an explicitly unverified email or empty sub is rejected", async () => {
  const unverified = sign(googlePayload({ user_metadata: { email_verified: false } }));
  assert.equal(await verifySupabaseToken(unverified, URL_BASE, SECRET), null);
  const emptySub = sign(googlePayload({ sub: "" }));
  assert.equal(await verifySupabaseToken(emptySub, URL_BASE, SECRET), null);
});

test("an expired token is rejected", async () => {
  const token = sign(googlePayload({ exp: Math.floor(Date.now() / 1000) - 60 }));
  assert.equal(await verifySupabaseToken(token, URL_BASE, SECRET), null);
});
