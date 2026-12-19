import assert from "node:assert/strict";
import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  randomBytes,
  verify as cryptoVerify
} from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { FileStore } from "@blud/core";
import {
  PUSH_SUBSCRIPTIONS_TABLE,
  encryptPushPayload,
  ensureVapidKeys,
  generateVapidKeys,
  notifyAccount,
  subscriptionId,
  subscriptionProblem,
  vapidJwt,
  type PushSubscriptionRecord
} from "@blud/runtime/push.js";
import { heartbeatMinutes, runHeartbeat } from "@blud/runtime/heartbeat.js";

const b64url = (bytes: Buffer): string => bytes.toString("base64url");

function receiverKeys(): { p256dh: string; auth: string; ecdh: ReturnType<typeof createECDH> } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: b64url(ecdh.getPublicKey()),
    auth: b64url(randomBytes(16)),
    ecdh
  };
}

/** Independent RFC 8291 receiver: decrypt what encryptPushPayload made. */
function decryptPush(
  receiver: ReturnType<typeof receiverKeys>,
  body: Buffer
): string {
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  assert.equal(recordSize, 4096);
  const keyLength = body[20] as number;
  const senderPublic = body.subarray(21, 21 + keyLength);
  const ciphertext = body.subarray(21 + keyLength);

  const shared = receiver.ecdh.computeSecret(senderPublic);
  const prkKey = createHmac("sha256", Buffer.from(receiver.auth, "base64url"))
    .update(shared)
    .digest();
  const expand = (prk: Buffer, info: Buffer, length: number): Buffer =>
    createHmac("sha256", prk)
      .update(Buffer.concat([info, Buffer.from([0x01])]))
      .digest()
      .subarray(0, length);
  const ikm = expand(
    prkKey,
    Buffer.concat([
      Buffer.from("WebPush: info\0", "utf8"),
      receiver.ecdh.getPublicKey(),
      senderPublic
    ]),
    32
  );
  const prk = createHmac("sha256", salt).update(ikm).digest();
  const cek = expand(prk, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16);
  const nonce = expand(prk, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12);

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final()
  ]);
  assert.equal(padded[padded.length - 1], 0x02, "final-record delimiter");
  return padded.subarray(0, padded.length - 1).toString("utf8");
}

test("push: aes128gcm payload decrypts on the receiver side (RFC 8291)", () => {
  const receiver = receiverKeys();
  const plaintext = Buffer.from(JSON.stringify({ title: "blud", body: "hello" }), "utf8");
  const body = encryptPushPayload({ keys: receiver }, plaintext);
  assert.equal(decryptPush(receiver, body), plaintext.toString("utf8"));

  // Fixed salt/ephemeral key: reproducible, still decryptable.
  const ephemeral = createECDH("prime256v1");
  ephemeral.generateKeys();
  const fixed = encryptPushPayload({ keys: receiver }, plaintext, {
    salt: Buffer.alloc(16, 7),
    ephemeralPrivateKey: ephemeral.getPrivateKey()
  });
  assert.equal(decryptPush(receiver, fixed), plaintext.toString("utf8"));
  assert.throws(() => encryptPushPayload({ keys: { p256dh: "AAAA", auth: receiver.auth } }, plaintext));
});

test("push: VAPID JWT is a verifiable ES256 token with aud/exp/sub", () => {
  const keys = generateVapidKeys();
  const point = Buffer.from(keys.publicKey, "base64url");
  assert.equal(point.length, 65);
  assert.equal(point[0], 0x04);
  const jwt = vapidJwt(keys, "https://push.example.com", "mailto:me@example.com", 1_700_000_000_000);
  const [header, payload, signature] = jwt.split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString("utf8")), {
    typ: "JWT",
    alg: "ES256"
  });
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    aud: string;
    exp: number;
    sub: string;
  };
  assert.equal(claims.aud, "https://push.example.com");
  assert.equal(claims.sub, "mailto:me@example.com");
  assert.equal(claims.exp, 1_700_000_000 + 12 * 60 * 60);
  const publicKey = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64url(point.subarray(1, 33)),
      y: b64url(point.subarray(33, 65))
    },
    format: "jwk"
  });
  assert.equal(
    cryptoVerify(
      "sha256",
      Buffer.from(header + "." + payload, "utf8"),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url")
    ),
    true
  );
});

test("push: VAPID keys persist in the store; subscription validation", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-push-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  try {
    const first = await ensureVapidKeys(store);
    const second = await ensureVapidKeys(store);
    assert.equal(first.publicKey, second.publicKey);

    const receiver = receiverKeys();
    assert.equal(subscriptionProblem("https://push.example.com/x", receiver), null);
    assert.match(subscriptionProblem("http://push.example.com/x", receiver) ?? "", /https/);
    assert.match(subscriptionProblem("not a url", receiver) ?? "", /URL/);
    assert.match(
      subscriptionProblem("https://push.example.com/x", { p256dh: "AAAA", auth: receiver.auth }) ?? "",
      /p256dh/
    );
    assert.match(
      subscriptionProblem("https://push.example.com/x", { p256dh: receiver.p256dh, auth: "AA" }) ?? "",
      /auth/
    );
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("push: notifyAccount sends scoped, prunes 410, never throws", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-push-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  try {
    const mine = receiverKeys();
    const dead = receiverKeys();
    const theirs = receiverKeys();
    const put = async (accountId: string, endpoint: string, keys: typeof mine) => {
      const record: PushSubscriptionRecord = {
        id: subscriptionId(accountId, endpoint),
        accountId,
        endpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        createdAt: new Date().toISOString()
      };
      await store.put(PUSH_SUBSCRIPTIONS_TABLE, record);
      return record;
    };
    await put("acct_a", "https://push.example.com/ok", mine);
    const deadRecord = await put("acct_a", "https://push.example.com/dead", dead);
    await put("acct_b", "https://push.example.com/theirs", theirs);

    const seen: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
    const counts = await notifyAccount(
      {
        store,
        subject: "mailto:me@example.com",
        fetchImpl: async (url, init) => {
          seen.push({ url, headers: init.headers, body: init.body });
          return { status: url.endsWith("/dead") ? 410 : 201 };
        }
      },
      "acct_a",
      { title: "blud: job", body: "done", tag: "job_1" }
    );
    assert.deepEqual(counts, { sent: 1, pruned: 1, failed: 0 });
    assert.equal(seen.length, 2, "other account's subscription untouched");
    const ok = seen.find((entry) => entry.url.endsWith("/ok")) as (typeof seen)[number];
    assert.match(ok.headers.authorization ?? "", /^vapid t=.+, k=.+$/);
    assert.equal(ok.headers["content-encoding"], "aes128gcm");
    assert.deepEqual(JSON.parse(decryptPush(mine, ok.body)), {
      title: "blud: job",
      body: "done",
      url: "/",
      tag: "job_1"
    });
    assert.equal(await store.get(PUSH_SUBSCRIPTIONS_TABLE, deadRecord.id), undefined);

    // A throwing push service is a counted failure, not an exception.
    const failed = await notifyAccount(
      {
        store,
        subject: "mailto:me@example.com",
        fetchImpl: async () => {
          throw new Error("network down");
        }
      },
      "acct_a",
      { title: "t", body: "b" }
    );
    assert.deepEqual(failed, { sent: 0, pruned: 0, failed: 1 });
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("heartbeat: due items notify once per scope, dedupe, re-arm on reschedule", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-heartbeat-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  try {
    const now = Date.parse("2026-12-17T12:00:00Z");
    await store.put("todos", {
      id: "todo_1",
      accountId: "acct_a",
      title: "pay rent",
      status: "open",
      priority: "high",
      due: "2026-12-17",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z"
    });
    await store.put("todos", {
      id: "todo_2",
      accountId: "acct_a",
      title: "far future",
      status: "open",
      priority: "low",
      due: "2027-06-01",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z"
    });
    await store.put("tracking", {
      id: "trk_1",
      accountId: "acct_b",
      kind: "delivery",
      title: "parcel",
      status: "open",
      when: "2026-12-16T09:00:00Z",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z"
    });

    // Due-soon (not overdue) items notify on the proactive dial.
    await store.put("account_settings", {
      id: "acct_a", accountId: "acct_a", customInstructions: "",
      proactivity: "proactive", updatedAt: "2026-12-01T00:00:00Z"
    });
    const sent: { accountId?: string; title: string; body: string }[] = [];
    const deps = {
      store,
      log: () => undefined,
      now: () => now,
      notify: async (accountId: string | undefined, title: string, body: string) => {
        sent.push({ ...(accountId ? { accountId } : {}), title, body });
      }
    };
    assert.equal(await runHeartbeat(deps), 2);
    assert.equal(sent.length, 2);
    assert.match(sent.find((entry) => entry.accountId === "acct_a")?.body ?? "", /pay rent/);
    assert.doesNotMatch(sent.map((entry) => entry.body).join("\n"), /far future/);
    assert.match(sent.find((entry) => entry.accountId === "acct_b")?.body ?? "", /parcel/);

    // Second pass: deduped, silence.
    assert.equal(await runHeartbeat(deps), 0);
    assert.equal(sent.length, 2);

    // Rescheduling re-arms (new dedupe key), still one grouped note.
    const todo = (await store.get("todos", "todo_1")) as { id: string; due?: string };
    await store.put("todos", { ...todo, due: "2026-12-18" });
    assert.equal(await runHeartbeat(deps), 1);
    assert.equal(sent.length, 3);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("heartbeat: env parsing defaults off with a 5-minute floor", () => {
  assert.equal(heartbeatMinutes({}), 0);
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: "0" }), 0);
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: "nope" }), 0);
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: "1" }), 5);
  assert.equal(heartbeatMinutes({ BLUD_HEARTBEAT_MINUTES: "360" }), 360);
});
