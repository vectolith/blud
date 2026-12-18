/**
 * Security/tenancy regression tests: pre-registration password
 * invalidation, code-guess burning, push SSRF validation, backup
 * manifest validation.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Accounts } from "@blud/runtime/accounts.js";
import { packBundle, unpackBundle } from "@blud/runtime/backup.js";
import { subscriptionProblem } from "@blud/runtime/push.js";

async function withAccounts(fn: (accounts: Accounts) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "blud-security-"));
  try {
    await fn(new Accounts(join(root, "accounts.db")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("email verification invalidates the pre-registered password; reset sets a real one", async () => {
  await withAccounts(async (accounts) => {
    // Attacker pre-registers the victim's email with their password;
    // the victim later verifies with the emailed code.
    await accounts.register("victim@example.com", "attacker password");
    const started = accounts.startVerification("victim@example.com");
    assert.ok(started.ok);
    const verified = accounts.verifyCode("victim@example.com", started.code);
    assert.ok(verified.ok);
    // Session works, attacker's password does not, account has no password.
    assert.ok(accounts.authenticate(verified.session.token));
    assert.equal((await accounts.login("victim@example.com", "attacker password")).ok, false);
    assert.equal(accounts.details(verified.session.account.id)?.hasPassword, false);
    // Forced reset: owner sets a password, which then works.
    const resetCode = accounts.startPasswordReset("victim@example.com");
    assert.ok(resetCode);
    assert.equal(await accounts.resetPassword("victim@example.com", resetCode, "owner password"), true);
    assert.equal((await accounts.login("victim@example.com", "owner password")).ok, true);
    assert.equal((await accounts.login("victim@example.com", "attacker password")).ok, false);
  });
});

test("verification and reset codes burn after 10 failed guesses (any IP)", async () => {
  await withAccounts(async (accounts) => {
    await accounts.register("burn@example.com", "correct horse battery");
    const started = accounts.startVerification("burn@example.com");
    assert.ok(started.ok);
    const wrong = started.code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 10; i += 1) {
      assert.equal(accounts.verifyCode("burn@example.com", wrong).ok, false);
    }
    // Even the real code is now dead.
    assert.equal(accounts.verifyCode("burn@example.com", started.code).ok, false);

    const resetCode = accounts.startPasswordReset("burn@example.com");
    assert.ok(resetCode);
    const wrongReset = resetCode === "000000" ? "000001" : "000000";
    for (let i = 0; i < 10; i += 1) {
      assert.equal(await accounts.resetPassword("burn@example.com", wrongReset, "new password here"), false);
    }
    assert.equal(await accounts.resetPassword("burn@example.com", resetCode, "new password here"), false);
  });
});

test("push subscription endpoints must be public https (SSRF)", () => {
  const keys = {
    p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 1)]).toString("base64url"),
    auth: Buffer.alloc(16, 2).toString("base64url")
  };
  assert.equal(subscriptionProblem("https://fcm.googleapis.com/fcm/send/abc", keys), null);
  for (const endpoint of [
    "https://localhost:8443/push",
    "https://127.0.0.1/push",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/push",
    "https://[::1]/push",
    "https://[fd00::1]/push",
    "https://push.internal/push",
    "https://user:pass@fcm.googleapis.com/push",
    "http://fcm.googleapis.com/push"
  ]) {
    assert.ok(subscriptionProblem(endpoint, keys), endpoint);
  }
});

test("backup bundle rejects duplicate/negative-size members; absentFiles round-trips", () => {
  const sqlite = Buffer.concat([Buffer.from("SQLite format 3\0", "latin1"), Buffer.alloc(64)]);
  const { manifest } = unpackBundle(
    packBundle([{ name: "blud.db", data: sqlite }], "t", [], ["connections.db"])
  );
  assert.deepEqual(manifest.absentFiles, ["connections.db"]);
  assert.throws(() =>
    unpackBundle(
      packBundle(
        [
          { name: "blud.db", data: sqlite },
          { name: "blud.db", data: sqlite }
        ],
        "t"
      )
    )
  );
  // Hand-crafted negative size in the manifest.
  const bundle = packBundle([{ name: "blud.db", data: sqlite }], "t");
  const manifestLength = bundle.readUInt32BE(8);
  const manifestJson = JSON.parse(bundle.subarray(12, 12 + manifestLength).toString("utf8")) as {
    files: { size: number }[];
  };
  (manifestJson.files[0] as { size: number }).size = -1;
  const forgedManifest = Buffer.from(JSON.stringify(manifestJson), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(forgedManifest.length);
  const forged = Buffer.concat([
    bundle.subarray(0, 8),
    length,
    forgedManifest,
    bundle.subarray(12 + manifestLength)
  ]);
  assert.throws(() => unpackBundle(forged));
});
