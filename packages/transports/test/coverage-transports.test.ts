import test from "node:test";
import assert from "node:assert/strict";
import {
  createHmac,
  createPrivateKey,
  createSign,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject
} from "node:crypto";

import { buildAdapters, verifyLinearSignature } from "@blud/transports/adapters.js";
import {
  BlueBubblesTransport,
  createBlueBubblesTransport,
  hasBlueBubblesConfiguration,
  readBlueBubblesEnvironment
} from "@blud/transports/imessage.js";
import { TelegramTransport } from "@blud/transports/telegram.js";
import {
  hmacSha1Base64,
  hmacSha256Base64,
  hmacSha256Hex,
  safeEqual,
  verifyHmacHex,
  verifyJwt
} from "@blud/transports/verify.js";
import { SlackDelivery, escapeSlackBroadcasts, splitMessage } from "@blud/transports/slack-delivery.js";
import { SlackEventsTransport } from "@blud/transports/slack-events.js";
import { normaliseSlackEvent } from "@blud/transports/slack-shared.js";
import { SlackSocketTransport } from "@blud/transports/slack-socket.js";
import { SendblueTransport, verifySendblueWebhook } from "@blud/transports/sendblue.js";
import { hasSendblueConfiguration, readSendblueEnvironment } from "@blud/transports/sendblue/env.js";
import { DevHttpTransport } from "@blud/transports/dev-http.js";

/**
 * Behaviour coverage for the transport paths the shape tests do not reach:
 * iMessage/Telegram parse+send edges, signature verification variants
 * (valid / invalid / stale), adapter send failures, Slack socket frames,
 * Sendblue and dev-http. Hermetic: injected fetch and fake sockets only.
 */

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function recordingFetch(
  handler: (call: Call, index: number) => Response | Promise<Response>
): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : ""
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetch: fetchFn, calls };
}

const okJson = (body: unknown = { ok: true }, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/* --------------------------------------------------------------- iMessage */

test("imessage env: values are trimmed, blanks are absent, both vars are required", () => {
  assert.deepEqual(
    readBlueBubblesEnvironment({
      BLUEBUBBLES_SERVER_URL: "  http://mac:1234 ",
      BLUEBUBBLES_PASSWORD: " pw ",
      BLUEBUBBLES_WEBHOOK_PASSWORD: " hook "
    }),
    { serverUrl: "http://mac:1234", password: "pw", webhookPassword: "hook" }
  );
  assert.deepEqual(readBlueBubblesEnvironment({ BLUEBUBBLES_SERVER_URL: "  ", BLUEBUBBLES_PASSWORD: "" }), {
    serverUrl: undefined,
    password: undefined,
    webhookPassword: undefined
  });
  assert.equal(hasBlueBubblesConfiguration({ BLUEBUBBLES_SERVER_URL: "http://mac:1234" }), false);
  assert.equal(hasBlueBubblesConfiguration({ BLUEBUBBLES_PASSWORD: "pw" }), false);
  assert.equal(
    hasBlueBubblesConfiguration({ BLUEBUBBLES_SERVER_URL: "http://mac:1234", BLUEBUBBLES_PASSWORD: "pw" }),
    true
  );
  assert.equal(createBlueBubblesTransport({}), undefined);
  const made = createBlueBubblesTransport({
    BLUEBUBBLES_SERVER_URL: "http://mac:1234/",
    BLUEBUBBLES_PASSWORD: "pw",
    BLUEBUBBLES_WEBHOOK_PASSWORD: "hook"
  });
  assert.ok(made instanceof BlueBubblesTransport);
  assert.equal(made.id, "imessage");
});

test("imessage constructor requires server url and password", () => {
  assert.throws(() => new BlueBubblesTransport({ serverUrl: "", password: "pw" }), /BLUEBUBBLES_SERVER_URL/);
  assert.throws(() => new BlueBubblesTransport({ serverUrl: "http://mac:1234", password: "" }), /BLUEBUBBLES_PASSWORD/);
});

test("imessage verify: URL password, header fallback, distinct webhook password", async () => {
  const t = new BlueBubblesTransport({ serverUrl: "http://mac:1234", password: "server-pw", webhookPassword: "hook-pw" });
  await t.verify(new Headers(), "{}", "http://blud.test/v1/webhooks/imessage?password=hook-pw");
  await t.verify(new Headers({ "x-bluebubbles-password": "hook-pw" }), "{}", "http://blud.test/v1/webhooks/imessage");
  // The server password is not the webhook password when one is configured.
  await assert.rejects(
    t.verify(new Headers(), "{}", "http://blud.test/v1/webhooks/imessage?password=server-pw"),
    /bad webhook password/
  );
  await assert.rejects(t.verify(new Headers(), "{}", "http://blud.test/v1/webhooks/imessage"), /bad webhook password/);
  await assert.rejects(
    t.verify(new Headers({ "x-bluebubbles-password": "hook-pX" }), "{}", ""),
    /bad webhook password/
  );
  await assert.rejects(
    t.verify(new Headers({ "x-bluebubbles-password": "short" }), "{}", ""),
    /bad webhook password/
  );
  // Default: webhook password falls back to the server password.
  const dflt = new BlueBubblesTransport({ serverUrl: "http://mac:1234", password: "only-pw" });
  await dflt.verify(new Headers(), "{}", "http://blud.test/hook?password=only-pw");
  await assert.rejects(dflt.verify(new Headers(), "{}", "http://blud.test/hook?password=other"), /bad webhook/);
});

test("imessage parse: only real inbound text messages become turns", async () => {
  const t = new BlueBubblesTransport({ serverUrl: "http://mac:1234", password: "pw" });
  const parse = (body: unknown) => t.parse(new Headers(), typeof body === "string" ? body : JSON.stringify(body));
  const base = {
    type: "new-message",
    data: { guid: "m1", text: "hello", isFromMe: false, handle: { address: "+1555" }, chats: [{ guid: "c1" }] }
  };

  assert.deepEqual(await parse("not json"), []);
  assert.deepEqual(await parse({ type: "typing-indicator", data: base.data }), []);
  assert.deepEqual(await parse({ type: "new-message" }), []);
  assert.deepEqual(await parse({ ...base, data: { ...base.data, isFromMe: true } }), []);
  // Tapbacks / edits / unsends carry an association and are not turns.
  assert.deepEqual(await parse({ ...base, data: { ...base.data, associatedMessageType: "like" } }), []);
  assert.deepEqual(await parse({ ...base, data: { ...base.data, associatedMessageGuid: "m0" } }), []);
  assert.deepEqual(await parse({ ...base, data: { ...base.data, text: "   " } }), []);
  assert.deepEqual(await parse({ ...base, data: { ...base.data, text: null } }), []);
  assert.deepEqual(await parse({ ...base, data: { ...base.data, text: undefined } }), []);
  // No chat guid and no message guid: nowhere to reply, so no turn.
  assert.deepEqual(
    await parse({ type: "new-message", data: { text: "hi", chats: [], handle: { address: "+1" } } }),
    []
  );

  const [trimmed] = await parse({ ...base, data: { ...base.data, text: "  spaced  " } });
  assert.equal(trimmed?.text, "spaced");
  assert.equal(trimmed?.externalId, "imessage:c1");
  assert.equal(trimmed?.roomId, "c1");
  assert.equal(trimmed?.userId, "+1555");

  // Type omitted defaults to new-message; "message" is also accepted.
  const { type: _omitted, ...noType } = base;
  assert.equal((await parse(noType)).length, 1);
  assert.equal((await parse({ ...base, type: "message" })).length, 1);

  // First chat with a guid wins; guid-less chat entries are skipped.
  const [picked] = await parse({ ...base, data: { ...base.data, chats: [{}, { guid: "c2" }, { guid: "c3" }] } });
  assert.equal(picked?.replyTo, "c2");

  // No chats: the message guid is the reply target fallback.
  const [fallback] = await parse({ ...base, data: { ...base.data, chats: null } });
  assert.equal(fallback?.replyTo, "m1");
  assert.equal(fallback?.dedupeId, "m1");

  // Handle service is the sender fallback; no handle means no userId,
  // and no message guid means no dedupeId.
  const [service] = await parse({
    type: "new-message",
    data: { text: "hi", handle: { service: "iMessage" }, chats: [{ guid: "c9" }] }
  });
  assert.equal(service?.userId, "iMessage");
  assert.equal(service?.dedupeId, undefined);
  const [anon] = await parse({ type: "new-message", data: { text: "hi", handle: null, chats: [{ guid: "c9" }] } });
  assert.equal(anon?.userId, undefined);
});

test("imessage send: request shape, unique tempGuid, password encoding", async () => {
  const { fetch: fetchFn, calls } = recordingFetch(() => okJson({ status: 200, message: "ok" }));
  const t = new BlueBubblesTransport({
    serverUrl: "http://mac:1234///",
    password: "p@ss word&",
    fetch: fetchFn
  });
  await t.send("iMessage;-;+1555", "hello there");
  await t.send("iMessage;-;+1555", "again");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.url, "http://mac:1234/api/v1/message/text?password=p%40ss%20word%26");
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.headers.get("content-type"), "application/json");
  const first = JSON.parse(calls[0]?.body ?? "{}") as Record<string, string>;
  const second = JSON.parse(calls[1]?.body ?? "{}") as Record<string, string>;
  assert.equal(first.chatGuid, "iMessage;-;+1555");
  assert.equal(first.message, "hello there");
  assert.equal(first.method, "apple-script");
  assert.match(first.tempGuid ?? "", /^blud-[0-9a-f-]{36}$/);
  assert.notEqual(first.tempGuid, second.tempGuid);
});

test("imessage send: empty target, HTTP error, in-body rejection, empty body ok", async () => {
  const { fetch: fetchFn, calls } = recordingFetch((_call, index) => {
    if (index === 0) return new Response("server says no", { status: 500 });
    if (index === 1) return okJson({ status: 400, message: "chat not found" });
    if (index === 2) return new Response("", { status: 200 });
    return okJson({ status: 201 });
  });
  const t = new BlueBubblesTransport({ serverUrl: "http://mac:1234", password: "pw", fetch: fetchFn });
  await assert.rejects(t.send("", "hi"), /needs a chat GUID/);
  assert.equal(calls.length, 0, "no request is made without a target");
  await assert.rejects(t.send("c1", "hi"), /imessage send failed: 500 server says no/);
  await assert.rejects(t.send("c1", "hi"), /imessage send rejected: 400 chat not found/);
  await t.send("c1", "hi"); // empty 200 body is success
  await t.send("c1", "hi"); // in-body status below 400 is success
});

test("imessage send: a stalled server is aborted by the timeout", async () => {
  const fetchFn: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
    });
  const t = new BlueBubblesTransport({ serverUrl: "http://mac:1234", password: "pw", timeoutMs: 25, fetch: fetchFn });
  await assert.rejects(t.send("c1", "hi"), /aborted by signal/);
});

/* --------------------------------------------------------------- Telegram */

test("telegram constructor and verify fail closed", async () => {
  assert.throws(() => new TelegramTransport({ token: "" }), /needs a bot token/);
  const noSecret = new TelegramTransport({ token: "tok" });
  await assert.rejects(noSecret.verify(new Headers(), "{}", "http://x"), /webhook secret not configured/);

  const t = new TelegramTransport({ token: "tok", webhookSecret: "s3cret" });
  await t.verify(new Headers({ "x-telegram-bot-api-secret-token": "s3cret" }), "{}", "http://x");
  await assert.rejects(t.verify(new Headers(), "{}", "http://x"), /bad secret token/);
  await assert.rejects(
    t.verify(new Headers({ "x-telegram-bot-api-secret-token": "s3creX" }), "{}", "http://x"),
    /bad secret token/
  );
  await assert.rejects(
    t.verify(new Headers({ "x-telegram-bot-api-secret-token": "longer-than-the-secret" }), "{}", "http://x"),
    /bad secret token/
  );
});

test("telegram parse: edited messages, precedence, and non-text updates", async () => {
  const t = new TelegramTransport({ token: "tok", webhookSecret: "s" });
  const parse = (body: unknown) => t.parse(new Headers(), JSON.stringify(body));

  assert.deepEqual(await parse({ update_id: 1 }), []);
  assert.deepEqual(await parse({ update_id: 2, message: { message_id: 1, chat: { id: 5 } } }), []);
  assert.deepEqual(await parse({ update_id: 3, message: { message_id: 1, text: "", chat: { id: 5 } } }), []);

  const [edited] = await parse({
    update_id: 4,
    edited_message: { message_id: 9, text: "edited text", chat: { id: -100123 }, from: { id: 7, username: "u" } }
  });
  assert.equal(edited?.text, "edited text");
  assert.equal(edited?.replyTo, "-100123");
  assert.equal(edited?.externalId, "telegram:-100123");
  assert.equal(edited?.userId, "7");
  assert.equal(edited?.dedupeId, "4");

  // A fresh message wins over an edited one in the same update.
  const [fresh] = await parse({
    message: { message_id: 1, text: "fresh", chat: { id: 5 } },
    edited_message: { message_id: 2, text: "stale edit", chat: { id: 5 } }
  });
  assert.equal(fresh?.text, "fresh");
  assert.equal(fresh?.dedupeId, undefined, "no update_id means no dedupe id");
  assert.equal(fresh?.userId, undefined, "no from means no user id");
});

test("telegram send and setWebhook shapes, failures stop chunking", async () => {
  const { fetch: fetchFn, calls } = recordingFetch((call, index) => {
    if (call.url.endsWith("/setWebhook") && index >= 3) return new Response("bad url", { status: 400 });
    if (index === 1) return new Response("chat not found", { status: 400 });
    return okJson({ ok: true });
  });
  const t = new TelegramTransport({
    token: "bot:token",
    webhookSecret: "hook-secret",
    apiBase: "https://tg.example.test///",
    fetch: fetchFn
  });

  await t.send("99", "hello");
  assert.equal(calls[0]?.url, "https://tg.example.test/botbot:token/sendMessage");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { chat_id: "99", text: "hello" });

  // First chunk fails: later chunks are not attempted.
  await assert.rejects(t.send("99", "z".repeat(9000)), /telegram send failed: 400 chat not found/);
  assert.equal(calls.length, 2);

  await t.send("99", "   ");
  assert.equal(calls.length, 2, "empty text sends nothing");

  await t.setWebhook("https://blud.example.test/v1/webhooks/telegram");
  assert.equal(calls[2]?.url, "https://tg.example.test/botbot:token/setWebhook");
  assert.deepEqual(JSON.parse(calls[2]?.body ?? "{}"), {
    url: "https://blud.example.test/v1/webhooks/telegram",
    secret_token: "hook-secret"
  });
  await assert.rejects(t.setWebhook("https://bad.example.test"), /setWebhook failed: 400/);

  // Without a webhook secret the field is omitted entirely.
  const bare = recordingFetch(() => okJson());
  await new TelegramTransport({ token: "tok", fetch: bare.fetch }).setWebhook("https://x.example.test/hook");
  assert.deepEqual(JSON.parse(bare.calls[0]?.body ?? "{}"), { url: "https://x.example.test/hook" });
});

/* ----------------------------------------------------------------- verify */

test("hmac helpers match known vectors; safeEqual and verifyHmacHex edges", () => {
  // RFC-style known answers for key "key" over the quick-brown-fox pangram.
  const pangram = "The quick brown fox jumps over the lazy dog";
  assert.equal(hmacSha256Hex("key", pangram), "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  assert.equal(
    hmacSha256Base64("key", pangram),
    Buffer.from("f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8", "hex").toString("base64")
  );
  assert.equal(hmacSha1Base64("key", pangram), "3nybhbi3iqa8ino29wqQcBydtNk=");

  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
  assert.equal(safeEqual("héllo", "héllo"), true);
  assert.equal(safeEqual("héllo", "hello"), false);

  const body = '{"action":"create"}';
  const good = hmacSha256Hex("secret", body);
  assert.doesNotThrow(() => verifyHmacHex("secret", body, good));
  assert.throws(() => verifyHmacHex("secret", body, undefined), /missing signature header/);
  assert.throws(() => verifyHmacHex("secret", body, ""), /missing signature header/);
  assert.throws(() => verifyHmacHex("secret", body + " ", good), /signature mismatch/);
  assert.throws(() => verifyHmacHex("other-secret", body, good), /signature mismatch/);
});

/* JWT verification. Every test uses its own JWKS URL: the key cache is
   module-level and keyed by URL, so sharing one would leak state. */
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaJwk = rsa.publicKey.export({ format: "jwk" }) as { n: string; e: string };
const otherRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const NOW = 1_800_000_000;

function signJwt(
  privateKey: KeyObject,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", kid: "key-1", typ: "JWT" }
): string {
  const head = Buffer.from(JSON.stringify(header)).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(head + "." + payload);
  return head + "." + payload + "." + signer.sign(privateKey).toString("base64url");
}

function jwksFetch(keys: unknown[] = [{ kid: "key-1", kty: "RSA", n: rsaJwk.n, e: rsaJwk.e }]) {
  let fetches = 0;
  const fetchFn: typeof fetch = async () => {
    fetches += 1;
    return okJson({ keys });
  };
  return { fetch: fetchFn, count: () => fetches };
}

test("verifyJwt rejects malformed tokens before any key fetch", async () => {
  const { fetch: fetchFn, count } = jwksFetch();
  const url = "https://jwks.example.test/malformed";
  await assert.rejects(verifyJwt("only.two", url, { fetch: fetchFn }), /malformed jwt/);
  await assert.rejects(verifyJwt("a.b.c.d", url, { fetch: fetchFn }), /malformed jwt/);
  await assert.rejects(verifyJwt("!!!.e30.sig", url, { fetch: fetchFn }), /malformed jwt header/);
  const noneAlg = signJwt(rsa.privateKey, { exp: NOW + 60 }, { alg: "none", kid: "key-1" });
  await assert.rejects(verifyJwt(noneAlg, url, { fetch: fetchFn, nowSeconds: NOW }), /unsupported jwt alg: none/);
  const hsAlg = signJwt(rsa.privateKey, { exp: NOW + 60 }, { alg: "HS256", kid: "key-1" });
  await assert.rejects(verifyJwt(hsAlg, url, { fetch: fetchFn, nowSeconds: NOW }), /unsupported jwt alg: HS256/);
  const noKid = signJwt(rsa.privateKey, { exp: NOW + 60 }, { alg: "RS256", typ: "JWT" });
  await assert.rejects(verifyJwt(noKid, url, { fetch: fetchFn, nowSeconds: NOW }), /jwt has no kid/);
  assert.equal(count(), 0, "structural rejection must not hit the network");
});

test("verifyJwt expiry, skew, issuer, email and audience-array checks", async () => {
  const url = "https://jwks.example.test/claims";
  const { fetch: fetchFn } = jwksFetch();
  const opts = { fetch: fetchFn, nowSeconds: NOW };

  const good = signJwt(rsa.privateKey, {
    iss: "https://issuer.example.test",
    aud: ["other", "my-app"],
    email: "bot@example.test",
    exp: NOW + 600,
    iat: NOW - 10
  });
  const payload = await verifyJwt(good, url, {
    ...opts,
    issuer: "https://issuer.example.test",
    audience: "my-app",
    email: "bot@example.test"
  });
  assert.equal(payload.email, "bot@example.test");

  const expired = signJwt(rsa.privateKey, { exp: NOW - 1000 });
  await assert.rejects(verifyJwt(expired, url, opts), /jwt expired/);
  // Inside the default 120s skew an just-expired token still verifies...
  const justExpired = signJwt(rsa.privateKey, { exp: NOW - 60 });
  await verifyJwt(justExpired, url, opts);
  // ...but not with zero skew.
  await assert.rejects(verifyJwt(justExpired, url, { ...opts, skewSeconds: 0 }), /jwt expired/);
  // nbf slightly in the future is inside skew; far future is not.
  await verifyJwt(signJwt(rsa.privateKey, { exp: NOW + 600, nbf: NOW + 60 }), url, opts);
  await assert.rejects(
    verifyJwt(signJwt(rsa.privateKey, { exp: NOW + 600, nbf: NOW + 3600 }), url, opts),
    /jwt not yet valid/
  );

  await assert.rejects(
    verifyJwt(signJwt(rsa.privateKey, { iss: "https://evil.example.test", exp: NOW + 60 }), url, {
      ...opts,
      issuer: "https://issuer.example.test"
    }),
    /issuer mismatch/
  );
  await assert.rejects(
    verifyJwt(signJwt(rsa.privateKey, { email: "someone@example.test", exp: NOW + 60 }), url, {
      ...opts,
      email: "bot@example.test"
    }),
    /email mismatch/
  );
  // Audience required but absent from the token: mismatch, not a pass.
  await assert.rejects(
    verifyJwt(signJwt(rsa.privateKey, { exp: NOW + 60 }), url, { ...opts, audience: "my-app" }),
    /audience mismatch/
  );
});

test("verifyJwt signature failures: wrong key, tampered payload, garbage payload", async () => {
  const url = "https://jwks.example.test/signature";
  const { fetch: fetchFn } = jwksFetch();
  const opts = { fetch: fetchFn, nowSeconds: NOW };

  const wrongKey = signJwt(otherRsa.privateKey, { exp: NOW + 600 });
  await assert.rejects(verifyJwt(wrongKey, url, opts), /signature mismatch/);

  const good = signJwt(rsa.privateKey, { exp: NOW + 600, aud: "my-app" });
  const [head, , sig] = good.split(".") as [string, string, string];
  const tamperedPayload = Buffer.from(JSON.stringify({ exp: NOW + 99999, aud: "my-app" })).toString("base64url");
  await assert.rejects(verifyJwt(head + "." + tamperedPayload + "." + sig, url, opts), /signature mismatch/);

  // Correctly signed but the payload is not JSON.
  const garbagePayload = Buffer.from("not json at all").toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(head + "." + garbagePayload);
  const garbage = head + "." + garbagePayload + "." + signer.sign(rsa.privateKey).toString("base64url");
  await assert.rejects(verifyJwt(garbage, url, opts), /malformed jwt payload/);
});

test("verifyJwt caches keys per URL and force-reloads on unknown kid (rotation)", async () => {
  const url = "https://jwks.example.test/rotation";
  let fetches = 0;
  const fetchFn: typeof fetch = async () => {
    fetches += 1;
    // First load has only the old key; the forced reload sees the rotated set.
    const keys =
      fetches === 1
        ? [{ kid: "old-key", kty: "RSA", n: rsaJwk.n, e: rsaJwk.e }]
        : [
            { kid: "old-key", kty: "RSA", n: rsaJwk.n, e: rsaJwk.e },
            { kid: "key-1", kty: "RSA", n: rsaJwk.n, e: rsaJwk.e }
          ];
    return okJson({ keys });
  };
  const token = signJwt(rsa.privateKey, { exp: NOW + 600 });
  await verifyJwt(token, url, { fetch: fetchFn, nowSeconds: NOW });
  assert.equal(fetches, 2, "unknown kid triggers exactly one forced reload");
  await verifyJwt(token, url, { fetch: fetchFn, nowSeconds: NOW });
  assert.equal(fetches, 2, "second verify is served from cache");
});

test("verifyJwt skips unusable JWKS entries instead of poisoning the set", async () => {
  const url = "https://jwks.example.test/mixed";
  const { fetch: fetchFn } = jwksFetch([
    { kty: "RSA", n: rsaJwk.n, e: rsaJwk.e },
    { kid: "broken", kty: "RSA", n: "!!!not-base64url!!!", e: "AQAB" },
    { kid: "empty" },
    { kid: "key-1", kty: "RSA", n: rsaJwk.n, e: rsaJwk.e }
  ]);
  const payload = await verifyJwt(signJwt(rsa.privateKey, { exp: NOW + 600 }), url, {
    fetch: fetchFn,
    nowSeconds: NOW
  });
  assert.equal(payload.exp, NOW + 600);
});

test("verifyJwt unknown kid everywhere and JWKS fetch failure both fail closed", async () => {
  const token = signJwt(rsa.privateKey, { exp: NOW + 600 }, { alg: "RS256", kid: "ghost", typ: "JWT" });
  const { fetch: fetchFn, count } = jwksFetch();
  await assert.rejects(
    verifyJwt(token, "https://jwks.example.test/ghost", { fetch: fetchFn, nowSeconds: NOW }),
    /no key for jwt kid: ghost/
  );
  assert.equal(count(), 3, "initial load, forced reload, then cert-map fallback");

  const failing: typeof fetch = async () => new Response("down", { status: 503 });
  await assert.rejects(
    verifyJwt(signJwt(rsa.privateKey, { exp: NOW + 600 }), "https://jwks.example.test/down", {
      fetch: failing,
      nowSeconds: NOW
    }),
    /cert fetch failed: 503/
  );
});

/* Throwaway self-signed cert + key, generated for these tests only, so the
   x5c and Google cert-map paths can be exercised hermetically. */
const TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDETCCAfmgAwIBAgIUSU7aUBI8bpbyrUb8BBjMRewkbeYwDQYJKoZIhvcNAQEL
BQAwGDEWMBQGA1UEAwwNY292ZXJhZ2UtdGVzdDAeFw0yNjEyMTcyMjAwNDlaFw0z
NjEyMTQyMjAwNDlaMBgxFjAUBgNVBAMMDWNvdmVyYWdlLXRlc3QwggEiMA0GCSqG
SIb3DQEBAQUAA4IBDwAwggEKAoIBAQDgpBUSSXoA3YnR+mRg/yX7/z+8eKCBVLF4
OsyvEH55cRw3qQdzEr/lIUOXLeE/V96ay2jC2rRZnyzvlD2gGO+9GzM7snloL81v
GnX1HOIQ+2g9+AEDy5qTmT6zRG6WZpXwcSxi9eM4M48JbIjJYO3XYsc+A0ZNV3hN
/akxBrSQno4t2Jp3APt8CXAhYtLgllw0eOCq1xP3Rg/j10MNlfQEo8Dhmz+tAysD
7BXI3Hek5U9Rjm7xewhHgtJX2ADC0OnLJHpSjoaOeSZaoFFP1fpTraZTshiw9DoV
jRoEfwpXQd0LvuQfszHWF40jUahuoHjqFe5rZsFEWYEo4zkRcWGvAgMBAAGjUzBR
MB0GA1UdDgQWBBSlDwxy8TUPtYvMI/nguZDXMKW1bzAfBgNVHSMEGDAWgBSlDwxy
8TUPtYvMI/nguZDXMKW1bzAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUA
A4IBAQC/cupdR/MCLYaDT0Eh4sigRrlSR1j1neL+QSDnv8tFoozb1N1kn/AJdt7l
Qm1H8QQvnyHQizxxk1jAVIe6OHPeJPyMvCkEZA7lDwOyaAGwzdhexB9WuDezQ6Kj
lhgZmFVCKpBFw5g1k+elegMwsMc99unXJsYsc9LUCnACYBgfa/iFYei15GkkS12F
2oggD9cvwgWSAbqXYhhLc4KeMISkRx9FC0QLukLtZae2QbRWGD/BEuV8ggQcLl8N
GFhrN/+4Eq6WSwqRSS9Le9OO2GlMZ85anJIFMtMEdgSY0T+fd38L8vKlz4f+60qi
BC9GpHCCQwScqUAHoZkts22QsMBT
-----END CERTIFICATE-----`;
const TEST_CERT_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDgpBUSSXoA3YnR
+mRg/yX7/z+8eKCBVLF4OsyvEH55cRw3qQdzEr/lIUOXLeE/V96ay2jC2rRZnyzv
lD2gGO+9GzM7snloL81vGnX1HOIQ+2g9+AEDy5qTmT6zRG6WZpXwcSxi9eM4M48J
bIjJYO3XYsc+A0ZNV3hN/akxBrSQno4t2Jp3APt8CXAhYtLgllw0eOCq1xP3Rg/j
10MNlfQEo8Dhmz+tAysD7BXI3Hek5U9Rjm7xewhHgtJX2ADC0OnLJHpSjoaOeSZa
oFFP1fpTraZTshiw9DoVjRoEfwpXQd0LvuQfszHWF40jUahuoHjqFe5rZsFEWYEo
4zkRcWGvAgMBAAECggEADU2KNegGApEb/URPt3LEpBSsiJO4JZCHZfBNeLyIUNbC
7gTjfQwKMx5yKzy7Tw38D7yl+owLDBeiCJoFwDpZ0CARO6LJD8Ns7fxqKdbJCGpq
9Oh/3uKqx7zWerU9u0hd7rw0/bND/msHOG6l9w73Zr7hv6lf+2qHpE62O0IDZWDx
8QDnpFAV58jcfxleABEM1plqOr8oN90wtPLd9s/pBmCU/iJajVh6TLkbR7KK7DcF
ZaW8QnczsuY+pBzb7TZStJz6Z4TjrvybQRkyNqmvnj+K3IAgrxIMBq6JWe5QHvAf
W0WqsFcTxY2FXsGcM0Zv7Dop7Ul2m6rij3uy7g44QQKBgQDyd6fvRIMA+movqqSP
+3iRzfa021laOmqXfDGbjP0EPGo+f+xjMmGxJHXE4fGb/XM3NKtjLsj5jsmcs/T9
N8OtjhTHNMH8f/aw93WcfINl1v8f+Cajhixeax4LBSRfj7u5qmsLDJLXajK2TJ9f
QSnsBTMXqva1InmAZ+le4JP7jwKBgQDtLbldvjfpfyGCTAIyLYosT8z72F7bglJc
4685f4zgU/V6SXO2s9F0QLrZyXGk69o1WyWKynLazXB7vA/dnC95p1j7k4W/j3Jp
7ewFgbvWY0aPlulgPnSKjMeT8mG4vzJYt7yZSeP9gT8UsW3R2/UefsVHDlBCrLF8
A2ILrcmn4QKBgQCxOC4BnyTVaTKFpobjSh1FDLJ+XDjBzyKrmDW2COXB29qX1e5U
TrXCwPBnN/HdXvGAbzm5o693YBsSMyIklkaqqsebFn+W63zGugg3mXZ80BjnJ/wt
11rEpCxwR5DfW/IM8XeNuuH1GwT346c0+y8F+ILwkKADorAF321eUG05FwKBgQC3
bPE6qm2bSxKjLh1UqRt/AYhKDR/vK25/ICbXlOliZAwosr2mwpJuEdFvtPcK0MxF
D2SNXdxNkyw2xU6P2MZukxmiFokNiOa3PaWW7KpUNxrO2atLH4IJ1K5UoNMqidNq
AU7+TcLgvyAF5OJFtpJvLyNqvIsdxWjNu+ALoC+ggQKBgDj7K0DaA+dn4uUphPU+
3RYzhdS1GFTWH6sQM4sKqj2r90Vak+0dQtfhzXsyOHSoTkUXOzJ6lqIgcQJldMUr
LwoW0bnEaDVegPwKvYeUeEtE460s8REPefD3KWUoUu0tJw9gQ4lxwqgTacW123eg
KWP/0VKW+PZ65GjJHNyIAxgi
-----END PRIVATE KEY-----`;

test("verifyJwt accepts x5c certificate keys from a JWKS", async () => {
  const der = Buffer.from(
    TEST_CERT_PEM.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""),
    "base64"
  ).toString("base64");
  const { fetch: fetchFn, count } = jwksFetch([{ kid: "cert-key", kty: "RSA", x5c: [der] }]);
  const token = signJwt(createPrivateKey(TEST_CERT_KEY_PEM), { exp: NOW + 600, aud: "cert-app" }, {
    alg: "RS256",
    kid: "cert-key",
    typ: "JWT"
  });
  const payload = await verifyJwt(token, "https://jwks.example.test/x5c", {
    fetch: fetchFn,
    nowSeconds: NOW,
    audience: "cert-app"
  });
  assert.equal(payload.aud, "cert-app");
  assert.equal(count(), 1);
});

test("verifyJwt falls back to Google's kid-to-PEM cert map", async () => {
  let fetches = 0;
  const fetchFn: typeof fetch = async () => {
    fetches += 1;
    // No "keys" wrapper: the body is the cert map itself.
    return okJson({ "cert-key": TEST_CERT_PEM });
  };
  const token = signJwt(createPrivateKey(TEST_CERT_KEY_PEM), { exp: NOW + 600 }, {
    alg: "RS256",
    kid: "cert-key",
    typ: "JWT"
  });
  const payload = await verifyJwt(token, "https://jwks.example.test/google-certs", {
    fetch: fetchFn,
    nowSeconds: NOW
  });
  assert.equal(payload.exp, NOW + 600);
  assert.equal(fetches, 3, "JWKS load, forced reload, then the cert map");
});

/* --------------------------------------------------------------- adapters */

test("discord verify/handshake/ack/parse edges", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublic = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const discord = buildAdapters(
    { DISCORD_PUBLIC_KEY: rawPublic, DISCORD_BOT_TOKEN: "bot-token" },
    { fetch: async () => okJson() }
  ).get("discord");
  assert.ok(discord);
  const url = "https://example.test/v1/webhooks/discord";
  const body = JSON.stringify({ type: 2, channel_id: "c1", data: { options: [{ name: "prompt", value: "hi" }] } });

  await assert.rejects(discord.verify(new Headers(), body, url), /missing discord signature headers/);
  const now = String(Math.floor(Date.now() / 1000));
  await assert.rejects(
    discord.verify(new Headers({ "x-signature-ed25519": "00".repeat(64), "x-signature-timestamp": now }), body, url),
    /signature mismatch/
  );
  await assert.rejects(
    discord.verify(new Headers({ "x-signature-ed25519": "00".repeat(64), "x-signature-timestamp": "banana" }), body, url),
    /timestamp out of range/
  );
  // Future timestamps are replays too (absolute age).
  const future = String(Math.floor(Date.now() / 1000) + 3600);
  const futureSig = cryptoSign(null, Buffer.from(future + body, "utf8"), privateKey).toString("hex");
  await assert.rejects(
    discord.verify(new Headers({ "x-signature-ed25519": futureSig, "x-signature-timestamp": future }), body, url),
    /timestamp out of range/
  );

  assert.equal(discord.handshake?.(JSON.stringify({ type: 2 })), undefined);
  assert.equal(discord.ack?.(JSON.stringify({ type: 1 })), undefined);
  assert.equal(discord.ack?.(JSON.stringify({ type: 3 })), undefined);

  assert.deepEqual(await discord.parse(new Headers(), JSON.stringify({ type: 1 })), []);
  assert.deepEqual(
    await discord.parse(new Headers(), JSON.stringify({ type: 2, channel_id: "c1", data: { options: [] } })),
    []
  );
  assert.deepEqual(
    await discord.parse(
      new Headers(),
      JSON.stringify({ type: 2, channel_id: "c1", data: { options: [{ name: "other", value: "x" }] } })
    ),
    []
  );
});

test("discord send: plain-channel fallback, empty text, edit/followup/channel failures", async () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const rawPublic = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  let mode: "ok" | "fail" = "ok";
  const { fetch: fetchFn, calls } = recordingFetch(() =>
    mode === "ok" ? okJson() : new Response("no", { status: 403 })
  );
  const discord = buildAdapters(
    { DISCORD_PUBLIC_KEY: rawPublic, DISCORD_BOT_TOKEN: "bot-token" },
    { fetch: fetchFn }
  ).get("discord");
  assert.ok(discord);

  // Plain channel id (no interaction handle): bot-token channel messages.
  await discord.send("chan-9", "hello channel");
  assert.equal(calls[0]?.url, "https://discord.com/api/v10/channels/chan-9/messages");
  assert.equal(calls[0]?.headers.get("authorization"), "Bot bot-token");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { content: "hello channel", allowed_mentions: { parse: [] } });

  // JSON target without a channelId falls back to treating replyTo as the id.
  await discord.send('{"applicationId":"app"}', "hi");
  assert.match(calls[1]?.url ?? "", /\/channels\/%7B%22applicationId%22%3A%22app%22%7D\/messages|\/channels\/\{"applicationId":"app"\}\/messages/);

  await discord.send("chan-9", "   ");
  assert.equal(calls.length, 2, "empty text sends nothing");

  mode = "fail";
  const target = JSON.stringify({ applicationId: "app-1", token: "tok-1", channelId: "chan-1" });
  await assert.rejects(discord.send(target, "hi"), /discord edit original response failed: 403/);
  await assert.rejects(discord.send("chan-9", "hi"), /discord send failed: 403/);

  // Edit succeeds, followup fails: the error names the followup.
  let n = 0;
  const flaky = recordingFetch(() => {
    n += 1;
    return n === 1 ? okJson() : new Response("no", { status: 500 });
  });
  const discord2 = buildAdapters(
    { DISCORD_PUBLIC_KEY: rawPublic, DISCORD_BOT_TOKEN: "bot-token" },
    { fetch: flaky.fetch }
  ).get("discord");
  assert.ok(discord2);
  await assert.rejects(discord2.send(target, "x".repeat(2500)), /discord followup failed: 500/);
  assert.equal(flaky.calls.length, 2);
});

test("google chat: verify needs a token; parse fallbacks", async () => {
  const google = buildAdapters({
    GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: "{}",
    GOOGLE_CHAT_AUDIENCE: "123456789"
  }).get("google-chat");
  assert.ok(google);
  await assert.rejects(google.verify(new Headers(), "{}", "http://x"), /missing google chat bearer token/);
  // A bare "Bearer" with no token still fails closed (as a malformed JWT).
  await assert.rejects(google.verify(new Headers({ authorization: "Bearer" }), "{}", "http://x"), /malformed jwt/);

  assert.deepEqual(await google.parse(new Headers(), JSON.stringify({ space: { name: "spaces/A" } })), []);
  assert.deepEqual(
    await google.parse(new Headers(), JSON.stringify({ message: { text: "hi" } })),
    []
  );
  // No thread: the space is the thread; eventId is the dedupe fallback.
  const [msg] = await google.parse(
    new Headers(),
    JSON.stringify({ eventId: "evt-1", message: { text: "hi" }, space: { name: "spaces/A" } })
  );
  assert.equal(msg?.threadId, "spaces/A");
  assert.equal(msg?.externalId, "google-chat:spaces/A");
  assert.equal(msg?.dedupeId, "evt-1");
  assert.equal(msg?.userId, undefined);
  assert.deepEqual(JSON.parse(msg?.replyTo ?? "{}"), { space: "spaces/A", thread: "spaces/A" });
});

test("google chat send: service-account JWT exchange, threaded post, failures", async () => {
  const serviceAccount = {
    client_email: "bot@project.iam.gserviceaccount.com",
    private_key: TEST_CERT_KEY_PEM,
    token_uri: "https://oauth.example.test/token"
  };
  const { fetch: fetchFn, calls } = recordingFetch((call) =>
    call.url === "https://oauth.example.test/token" ? okJson({ access_token: "ya29.test" }) : okJson({ name: "m1" })
  );
  const google = buildAdapters(
    { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount), GOOGLE_CHAT_AUDIENCE: "123" },
    { fetch: fetchFn }
  ).get("google-chat");
  assert.ok(google);

  await google.send(JSON.stringify({ space: "spaces/AAA", thread: "spaces/AAA/threads/T" }), "hello chat");
  assert.equal(calls.length, 2);
  // Token exchange: form body carrying a signed JWT for the chat scope.
  assert.equal(calls[0]?.headers.get("content-type"), "application/x-www-form-urlencoded");
  const form = new URLSearchParams(calls[0]?.body);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const assertion = form.get("assertion") ?? "";
  const claims = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(claims.iss, "bot@project.iam.gserviceaccount.com");
  assert.equal(claims.scope, "https://www.googleapis.com/auth/chat.bot");
  assert.equal(claims.aud, "https://oauth.example.test/token");
  assert.equal(Number(claims.exp) - Number(claims.iat), 3600);

  assert.equal(
    calls[1]?.url,
    "https://chat.googleapis.com/v1/spaces/AAA/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD"
  );
  assert.equal(calls[1]?.headers.get("authorization"), "Bearer ya29.test");
  assert.deepEqual(JSON.parse(calls[1]?.body ?? "{}"), {
    text: "hello chat",
    thread: { name: "spaces/AAA/threads/T" }
  });

  // No thread in the target: no thread field in the body.
  await google.send(JSON.stringify({ space: "spaces/BBB" }), "top level");
  assert.deepEqual(JSON.parse(calls[3]?.body ?? "{}"), { text: "top level" });

  // Token exchange without an access_token fails before any chat call.
  const noToken = recordingFetch(() => okJson({ error: "invalid_grant" }));
  const google2 = buildAdapters(
    { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount), GOOGLE_CHAT_AUDIENCE: "123" },
    { fetch: noToken.fetch }
  ).get("google-chat");
  assert.ok(google2);
  await assert.rejects(google2.send(JSON.stringify({ space: "spaces/A" }), "hi"), /google token exchange failed/);
  assert.equal(noToken.calls.length, 1);

  // Chat API failure surfaces its status.
  const chatFails = recordingFetch((call) =>
    call.url.includes("oauth") ? okJson({ access_token: "t" }) : new Response("no", { status: 404 })
  );
  const google3 = buildAdapters(
    { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount), GOOGLE_CHAT_AUDIENCE: "123" },
    { fetch: chatFails.fetch }
  ).get("google-chat");
  assert.ok(google3);
  await assert.rejects(google3.send(JSON.stringify({ space: "spaces/A" }), "hi"), /google chat send failed: 404/);

  // Service-account JSON missing its key material fails closed.
  const google4 = buildAdapters(
    { GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "a@b" }), GOOGLE_CHAT_AUDIENCE: "123" },
    { fetch: async () => okJson() }
  ).get("google-chat");
  assert.ok(google4);
  await assert.rejects(google4.send(JSON.stringify({ space: "spaces/A" }), "hi"), /missing client_email\/private_key/);
});

test("teams: verify needs a token; parse and send paths", async () => {
  const { fetch: fetchFn, calls } = recordingFetch((call) =>
    call.url.includes("login.microsoftonline.com") ? okJson({ access_token: "bf-token" }) : okJson({ id: "a1" }, 201)
  );
  const teams = buildAdapters(
    { TEAMS_APP_ID: "app-1", TEAMS_APP_PASSWORD: "pw" },
    { fetch: fetchFn }
  ).get("ms-teams");
  assert.ok(teams);
  await assert.rejects(teams.verify(new Headers(), "{}", "http://x"), /missing teams bearer token/);

  assert.deepEqual(
    await teams.parse(new Headers(), JSON.stringify({ type: "conversationUpdate", conversation: { id: "c" } })),
    []
  );
  assert.deepEqual(
    await teams.parse(new Headers(), JSON.stringify({ type: "message", conversation: { id: "c" } })),
    []
  );
  assert.deepEqual(await teams.parse(new Headers(), JSON.stringify({ type: "message", text: "hi" })), []);

  const [msg] = await teams.parse(
    new Headers(),
    JSON.stringify({ type: "message", text: "hi", serviceUrl: "https://smba.trafficmanager.net/teams/", conversation: { id: "conv/1" } })
  );
  assert.equal(msg?.userId, undefined);
  assert.equal(msg?.dedupeId, undefined);
  await teams.send(msg?.replyTo ?? "", "reply text");
  assert.equal(calls.length, 2);
  const tokenForm = new URLSearchParams(calls[0]?.body);
  assert.equal(tokenForm.get("grant_type"), "client_credentials");
  assert.equal(tokenForm.get("client_id"), "app-1");
  assert.equal(tokenForm.get("scope"), "https://api.botframework.com/.default");
  assert.equal(calls[1]?.url, "https://smba.trafficmanager.net/teams/v3/conversations/conv%2F1/activities");
  assert.equal(calls[1]?.headers.get("authorization"), "Bearer bf-token");
  assert.deepEqual(JSON.parse(calls[1]?.body ?? "{}"), { type: "message", text: "reply text" });

  // Missing serviceUrl: refuse before spending a token exchange.
  await assert.rejects(
    teams.send(JSON.stringify({ serviceUrl: "", conversationId: "c" }), "hi"),
    /missing serviceUrl/
  );
  assert.equal(calls.length, 2);

  const noToken = buildAdapters(
    { TEAMS_APP_ID: "app-1", TEAMS_APP_PASSWORD: "pw" },
    { fetch: async () => okJson({ error: "invalid_client" }) }
  ).get("ms-teams");
  assert.ok(noToken);
  await assert.rejects(
    noToken.send(JSON.stringify({ serviceUrl: "https://smba.trafficmanager.net/teams", conversationId: "c" }), "hi"),
    /bot framework token exchange failed/
  );

  const sendFails = recordingFetch((call) =>
    call.url.includes("login.microsoftonline.com") ? okJson({ access_token: "t" }) : new Response("no", { status: 403 })
  );
  const teams2 = buildAdapters(
    { TEAMS_APP_ID: "app-1", TEAMS_APP_PASSWORD: "pw" },
    { fetch: sendFails.fetch }
  ).get("ms-teams");
  assert.ok(teams2);
  await assert.rejects(
    teams2.send(JSON.stringify({ serviceUrl: "https://smba.trafficmanager.net/teams", conversationId: "c" }), "hi"),
    /teams send failed: 403/
  );
});

test("whatsapp verify: valid, invalid and missing signatures; parse fan-out; send shape", async () => {
  const { fetch: fetchFn, calls } = recordingFetch((_call, index) =>
    index === 0 ? okJson({ messages: [{ id: "wamid.out" }] }) : new Response("no", { status: 401 })
  );
  const whatsapp = buildAdapters(
    { WHATSAPP_APP_SECRET: "app-secret", WHATSAPP_TOKEN: "wa-token", WHATSAPP_PHONE_ID: "phone-1" },
    { fetch: fetchFn }
  ).get("whatsapp");
  assert.ok(whatsapp);
  const body = JSON.stringify({ entry: [] });
  const signature = "sha256=" + createHmac("sha256", "app-secret").update(body).digest("hex");
  await whatsapp.verify(new Headers({ "x-hub-signature-256": signature }), body, "http://x");
  await assert.rejects(whatsapp.verify(new Headers(), body, "http://x"), /signature mismatch/);
  await assert.rejects(
    whatsapp.verify(new Headers({ "x-hub-signature-256": signature }), body + " ", "http://x"),
    /signature mismatch/
  );
  // Hex without the sha256= prefix is not the Meta format and must not pass.
  await assert.rejects(
    whatsapp.verify(new Headers({ "x-hub-signature-256": signature.slice("sha256=".length) }), body, "http://x"),
    /signature mismatch/
  );

  const messages = await whatsapp.parse(
    new Headers(),
    JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  { from: "+1", id: "w1", text: { body: "one" } },
                  { from: "+2", id: "w2", type: "image" },
                  { id: "w3", text: { body: "no sender" } },
                  { from: "+3", text: { body: "no id" } }
                ],
                statuses: [{ id: "w0", status: "delivered" }]
              }
            },
            { value: {} }
          ]
        },
        { changes: [{ value: { messages: [{ from: "+4", id: "w4", text: { body: "two" } }] } }] },
        {}
      ]
    })
  );
  assert.deepEqual(
    messages.map((m) => [m.replyTo, m.text, m.dedupeId]),
    [
      ["+1", "one", "w1"],
      ["+3", "no id", undefined],
      ["+4", "two", "w4"]
    ]
  );
  assert.deepEqual(await whatsapp.parse(new Headers(), JSON.stringify({})), []);

  await whatsapp.send("+1555", "hello wa");
  assert.equal(calls[0]?.url, "https://graph.facebook.com/v20.0/phone-1/messages");
  assert.equal(calls[0]?.headers.get("authorization"), "Bearer wa-token");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
    messaging_product: "whatsapp",
    to: "+1555",
    type: "text",
    text: { body: "hello wa" }
  });
  await assert.rejects(whatsapp.send("+1555", "again"), /whatsapp send failed: 401/);
});

test("twilio verify/parse/send edges", async () => {
  const { fetch: fetchFn, calls } = recordingFetch((_call, index) =>
    index === 0 ? okJson({ sid: "SM-out" }, 201) : new Response("no", { status: 400 })
  );
  const twilio = buildAdapters(
    { TWILIO_AUTH_TOKEN: "auth-token", TWILIO_ACCOUNT_SID: "AC123", TWILIO_FROM: "+15125550100" },
    { fetch: fetchFn }
  ).get("twilio");
  assert.ok(twilio);
  const url = "https://blud.example.test/v1/webhooks/twilio";

  await assert.rejects(twilio.verify(new Headers(), "Body=hi&From=%2B1", url), /signature mismatch/);
  // Duplicate form keys: every pair participates, sorted by key.
  const params = new URLSearchParams();
  params.append("Body", "hi");
  params.append("From", "+1555");
  params.append("MediaUrl0", "https://x/1");
  params.append("MediaUrl0", "https://x/2");
  const raw = params.toString();
  const sorted = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const signature = createHmac("sha1", "auth-token")
    .update(url + sorted.map(([k, v]) => k + v).join(""))
    .digest("base64");
  await twilio.verify(new Headers({ "x-twilio-signature": signature }), raw, url);

  assert.deepEqual(await twilio.parse(new Headers(), "From=%2B1555"), []);
  assert.deepEqual(await twilio.parse(new Headers(), "Body=hi"), []);
  const [smsFallback] = await twilio.parse(
    new Headers(),
    new URLSearchParams({ Body: "hi", From: "+1555", SmsMessageSid: "SM-legacy" }).toString()
  );
  assert.equal(smsFallback?.dedupeId, "SM-legacy");
  const [noSid] = await twilio.parse(new Headers(), new URLSearchParams({ Body: "hi", From: "+1555" }).toString());
  assert.equal(noSid?.dedupeId, undefined);
  assert.equal(noSid?.externalId, "twilio:+1555");

  await twilio.send("+15551234567", "reply sms");
  assert.equal(calls[0]?.url, "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
  assert.equal(
    calls[0]?.headers.get("authorization"),
    "Basic " + Buffer.from("AC123:auth-token", "utf8").toString("base64")
  );
  const sent = new URLSearchParams(calls[0]?.body);
  assert.equal(sent.get("To"), "+15551234567");
  assert.equal(sent.get("From"), "+15125550100");
  assert.equal(sent.get("Body"), "reply sms");
  await assert.rejects(twilio.send("+1555", "again"), /twilio send failed: 400/);
});

test("linear parse variants and send failures", async () => {
  let mode: "ok" | "http" | "raw" = "ok";
  const { fetch: fetchFn, calls } = recordingFetch(() => {
    if (mode === "http") return okJson({ errors: [{ message: "nope" }] }, 400);
    if (mode === "raw") return new Response("<html>gateway</html>", { status: 502 });
    return okJson({ data: { commentCreate: { success: true } } });
  });
  const linear = buildAdapters(
    { LINEAR_WEBHOOK_SECRET: "lin-secret", LINEAR_API_KEY: "lin-key" },
    { fetch: fetchFn }
  ).get("linear");
  assert.ok(linear);
  const parse = (body: unknown, headers = new Headers()) => linear.parse(headers, JSON.stringify(body));

  assert.deepEqual(await parse({ action: "create", type: "Issue" }), []);
  assert.deepEqual(await parse({ action: "create", type: "Issue", data: { id: "i1" } }), [], "no summary, no turn");
  assert.deepEqual(await parse({ action: "create", type: "Comment", data: { id: "c1" } }), [], "comment without body");
  assert.deepEqual(await parse({ action: "delete", type: "Issue", data: { id: "i1", title: "x" } }), []);

  const [issue] = await parse({
    action: "update",
    type: "Issue",
    createdAt: "2026-01-01T00:00:00Z",
    data: { id: "i1", identifier: "ENG-1", title: "Broken", description: "It broke", creatorId: "creator-1" }
  });
  assert.equal(issue?.text, "Linear update: ENG-1 — Broken — It broke");
  assert.equal(issue?.userId, "creator-1", "creator is the sender fallback without an actor");
  assert.equal(issue?.dedupeId, "linear:Issue:i1:update:2026-01-01T00:00:00Z");

  // No delivery header and no createdAt: dedupe falls back to a body hash,
  // stable for the same body and different for a different one.
  const bodyA = { action: "create", type: "Issue", data: { id: "i2", title: "A", userId: "user-9" } };
  const [a1] = await parse(bodyA);
  const [a2] = await parse(bodyA);
  const [b] = await parse({ ...bodyA, data: { ...bodyA.data, title: "B" } });
  assert.equal(a1?.userId, "user-9");
  assert.equal(a1?.dedupeId, a2?.dedupeId);
  assert.notEqual(a1?.dedupeId, b?.dedupeId);
  assert.match(a1?.dedupeId ?? "", /^linear:Issue:i2:create:[0-9a-f]{16}$/);

  // Comment without issueId replies to the comment's own id.
  const [comment] = await parse({ action: "create", type: "Comment", data: { id: "c7", body: "note" } });
  assert.equal(comment?.replyTo, "c7");
  assert.equal(comment?.text, "Linear comment create: note");
  assert.equal(comment?.userId, undefined);

  // Type omitted is treated as an issue event.
  const [untyped] = await parse({ action: "create", data: { id: "i3", title: "Untyped" } });
  assert.equal(untyped?.text, "Linear create: Untyped");

  await linear.send("i1", "on it");
  assert.equal(calls[0]?.url, "https://api.linear.app/graphql");
  assert.equal(calls[0]?.headers.get("authorization"), "lin-key");
  const gql = JSON.parse(calls[0]?.body ?? "{}") as { query: string; variables: unknown };
  assert.match(gql.query, /commentCreate/);
  assert.deepEqual(gql.variables, { issueId: "i1", body: "on it" });

  mode = "http";
  await assert.rejects(linear.send("i1", "on it"), /linear send failed/);
  mode = "raw";
  await assert.rejects(linear.send("i1", "on it"), /linear send failed: \{"raw":"<html>gateway<\/html>"\}/);

  // verifyLinearSignature: blank-ish secrets fail closed too.
  assert.throws(() => verifyLinearSignature("   ", "body", "sig"), /not configured/);
});

test("buildAdapters registers imessage/sendblue and trims the slack bot id", async () => {
  const adapters = buildAdapters({
    BLUEBUBBLES_SERVER_URL: "http://mac:1234",
    BLUEBUBBLES_PASSWORD: "pw",
    SENDBLUE_API_KEY: "k",
    SENDBLUE_API_SECRET: "s",
    SENDBLUE_FROM_NUMBER: "+15125550100",
    SENDBLUE_WEBHOOK_SECRET: "hook",
    SLACK_SIGNING_SECRET: "sign",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_BOT_USER_ID: "  U0BOT  "
  });
  assert.deepEqual([...adapters.keys()].sort(), ["imessage", "sendblue", "slack"]);
  const slack = adapters.get("slack");
  assert.ok(slack);
  const [mention] = await slack.parse(
    new Headers(),
    JSON.stringify({
      type: "event_callback",
      event_id: "Ev1",
      event: { type: "app_mention", user: "U1", text: "<@U0BOT> hi", channel: "C1", ts: "1.1" }
    })
  );
  assert.equal(mention?.text, "hi", "trimmed bot id still strips the summoning mention");

  // Whitespace-only credentials register nothing.
  assert.equal(buildAdapters({ TELEGRAM_BOT_TOKEN: "  ", TELEGRAM_WEBHOOK_SECRET: "s" }).size, 0);
  assert.equal(buildAdapters({ BLUEBUBBLES_SERVER_URL: "http://mac:1234", BLUEBUBBLES_PASSWORD: " " }).size, 0);
});

/* ------------------------------------------------------------------ Slack */

test("slack events constructor, verify edges, handshake and send seams", async () => {
  assert.throws(() => new SlackEventsTransport({ botToken: "", signingSecret: "s" }), /SLACK_BOT_TOKEN/);
  assert.throws(() => new SlackEventsTransport({ botToken: "xoxb", signingSecret: "" }), /SLACK_SIGNING_SECRET/);

  const now = 1_800_000_000;
  const t = new SlackEventsTransport({ botToken: "xoxb-test", signingSecret: "sign", now: () => now });
  const body = JSON.stringify({ type: "event_callback", event_id: "Ev", event: {} });
  const sign = (ts: number, payload = body) =>
    new Headers({
      "x-slack-request-timestamp": String(ts),
      "x-slack-signature": "v0=" + createHmac("sha256", "sign").update("v0:" + ts + ":" + payload).digest("hex")
    });

  await t.verify(sign(now), body, "http://x");
  await t.verify(sign(now - 300), body, "http://x"); // edge of the replay window still passes
  await assert.rejects(t.verify(sign(now - 301), body, "http://x"), /replay window/);
  await assert.rejects(t.verify(sign(now + 301), body, "http://x"), /replay window/);
  await assert.rejects(t.verify(new Headers(), body, "http://x"), /missing signature headers/);
  await assert.rejects(
    t.verify(new Headers({ "x-slack-request-timestamp": "banana", "x-slack-signature": "v0=x" }), body, "http://x"),
    /replay window/
  );
  await assert.rejects(t.verify(sign(now, body + " "), body, "http://x"), /bad signature/);

  assert.equal(t.handshake(JSON.stringify({ type: "event_callback" })), undefined);
  assert.deepEqual(await t.parse(new Headers(), JSON.stringify({ type: "app_rate_limited" })), []);
  assert.deepEqual(t.accept({ type: "event_callback" }), []);

  // post seam receives (channel, text, thread) verbatim.
  const posted: unknown[] = [];
  const withPost = new SlackEventsTransport({
    botToken: "xoxb-test",
    signingSecret: "sign",
    post: async (replyTo, text, threadId) => {
      posted.push([replyTo, text, threadId]);
    }
  });
  await withPost.send("C1", "hello", "111.222");
  assert.deepEqual(posted, [["C1", "hello", "111.222"]]);

  // Without the seam, send goes through a lazily-built, reused delivery.
  const { fetch: fetchFn, calls } = recordingFetch(() => okJson({ ok: true }));
  const withFetch = new SlackEventsTransport({
    botToken: "xoxb-test",
    signingSecret: "sign",
    apiBase: "https://slack.example.test/api/",
    fetch: fetchFn
  });
  assert.equal(withFetch.delivery(), withFetch.delivery(), "delivery client is built once");
  await withFetch.send("C2", "via delivery", "333.444");
  assert.equal(calls[0]?.url, "https://slack.example.test/api/chat.postMessage");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { channel: "C2", text: "via delivery", thread_ts: "333.444" });
});

test("normaliseSlackEvent edges: unknown types, missing channel, mention-only, DM threads", () => {
  assert.deepEqual(normaliseSlackEvent({}), []);
  assert.deepEqual(normaliseSlackEvent({ event: { type: "reaction_added", channel: "C1", text: "x" } }), []);
  assert.deepEqual(normaliseSlackEvent({ event: { type: "app_mention", text: "hi" } }), []);
  assert.deepEqual(
    normaliseSlackEvent(
      { event_id: "E1", event: { type: "app_mention", user: "U1", text: "<@U0BOT>", channel: "C1", ts: "1.1" } },
      { botUserId: "U0BOT" }
    ),
    [],
    "a bare mention with no content is not a turn"
  );
  assert.deepEqual(
    normaliseSlackEvent({ event: { type: "message", channel_type: "im", channel: "D1", text: "   " } }),
    []
  );

  // DM inside a thread: session stays on the DM channel, reply threads.
  const [dmThread] = normaliseSlackEvent({
    event_id: "E2",
    event: { type: "message", channel_type: "im", channel: "D1", user: "U1", text: "in thread", ts: "2.2", thread_ts: "1.1" }
  });
  assert.equal(dmThread?.externalId, "D1");
  assert.equal(dmThread?.threadId, "1.1");

  // Mention without ts/thread: no thread, external id still channel-scoped.
  const [bare] = normaliseSlackEvent({
    event: { type: "app_mention", channel: "C1", user: "U1", text: "hello   there" }
  });
  assert.equal(bare?.threadId, undefined);
  assert.equal(bare?.externalId, "C1:");
  assert.equal(bare?.text, "hello there", "runs of spaces collapse");
  assert.equal(bare?.dedupeId, undefined);
});

test("slack delivery react/update, empty send, and API failure modes", async () => {
  const { fetch: fetchFn, calls } = recordingFetch(() => okJson({ ok: true, ts: "1.2" }));
  const delivery = new SlackDelivery({ botToken: "xoxb-test", apiBase: "https://slack.example.test/", fetch: fetchFn });

  await delivery.react("C1", "111.222", "eyes");
  assert.equal(calls[0]?.url, "https://slack.example.test/reactions.add");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { channel: "C1", timestamp: "111.222", name: "eyes" });
  assert.equal(calls[0]?.headers.get("authorization"), "Bearer xoxb-test");

  // Update posts only the first chunk, with broadcasts escaped.
  await delivery.update("C1", "111.222", "hey <!channel> " + "x".repeat(5000));
  assert.equal(calls[1]?.url, "https://slack.example.test/chat.update");
  const update = JSON.parse(calls[1]?.body ?? "{}") as { channel: string; ts: string; text: string };
  assert.equal(update.ts, "111.222");
  assert.ok(update.text.length <= 3800);
  assert.ok(update.text.startsWith("hey &lt;!channel&gt;"));

  await delivery.send("C1", undefined, "   ");
  assert.equal(calls.length, 2, "empty reply posts nothing");

  // ok:false on a 200 is a failure naming Slack's error, not retried.
  const failing = recordingFetch(() => okJson({ ok: false, error: "channel_not_found" }));
  const d2 = new SlackDelivery({ botToken: "xoxb", fetch: failing.fetch });
  await assert.rejects(d2.send("C-nope", undefined, "hi"), /slack chat\.postMessage failed: channel_not_found/);
  assert.equal(failing.calls.length, 1);

  // A 4xx without an error field names the status.
  const d3 = new SlackDelivery({
    botToken: "xoxb",
    fetch: async () => new Response("nope", { status: 403 })
  });
  await assert.rejects(d3.react("C1", "1.1", "eyes"), /slack reactions\.add failed: 403/);

  // Non-JSON 200 body is tolerated (payload parses to {}).
  const d4 = new SlackDelivery({ botToken: "xoxb", fetch: async () => new Response("ok", { status: 200 }) });
  await d4.send("C1", undefined, "hi");
});

test("slack delivery waits out rate limits and retries 5xx, then gives up", async () => {
  // 429 with retry-after 0, then success.
  let n = 0;
  const rateLimited = new SlackDelivery({
    botToken: "xoxb",
    fetch: async () => {
      n += 1;
      return n === 1
        ? new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
            status: 429,
            headers: { "retry-after": "0" }
          })
        : okJson({ ok: true });
    }
  });
  await rateLimited.send("C1", undefined, "hi");
  assert.equal(n, 2);

  // error:"ratelimited" in a 200 body is also waited out.
  n = 0;
  const bodyLimited = new SlackDelivery({
    botToken: "xoxb",
    fetch: async () => {
      n += 1;
      return n === 1
        ? new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
            status: 200,
            headers: { "retry-after": "0" }
          })
        : okJson({ ok: true });
    }
  });
  await bodyLimited.send("C1", undefined, "hi");
  assert.equal(n, 2);

  // Persistent 429 exhausts retries and throws.
  n = 0;
  const alwaysLimited = new SlackDelivery({
    botToken: "xoxb",
    retries: 1,
    fetch: async () => {
      n += 1;
      return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
        status: 429,
        headers: { "retry-after": "0" }
      });
    }
  });
  await assert.rejects(alwaysLimited.send("C1", undefined, "hi"), /failed after retries: ratelimited/);
  assert.equal(n, 2, "initial attempt plus one retry");

  // 5xx is retried with backoff, then succeeds.
  n = 0;
  const flaky = new SlackDelivery({
    botToken: "xoxb",
    fetch: async () => {
      n += 1;
      return n === 1 ? new Response("boom", { status: 502 }) : okJson({ ok: true });
    }
  });
  await flaky.send("C1", undefined, "hi");
  assert.equal(n, 2);

  // A failed send does not poison the channel queue for the next reply.
  n = 0;
  const recovering = new SlackDelivery({
    botToken: "xoxb",
    retries: 0,
    fetch: async () => {
      n += 1;
      return n === 1 ? okJson({ ok: false, error: "internal_error" }, 500) : okJson({ ok: true });
    }
  });
  await assert.rejects(recovering.send("C1", undefined, "first"), /internal_error/);
  await recovering.send("C1", undefined, "second");
  assert.equal(n, 2);
});

test("splitMessage and escapeSlackBroadcasts remaining edges", () => {
  assert.deepEqual(splitMessage(""), []);
  assert.deepEqual(splitMessage("   \n  "), []);
  assert.deepEqual(splitMessage("hello", 0), ["hello"], "a nonsensical limit returns the text whole");
  assert.deepEqual(splitMessage("hello", -5), ["hello"]);
  assert.deepEqual(splitMessage("  padded  ", 100), ["padded"]);

  // Paragraph breaks are preferred over line breaks and spaces.
  const paragraphs = "a".repeat(60) + "\n\n" + "b".repeat(60) + "\n" + "c".repeat(60);
  const chunks = splitMessage(paragraphs, 100);
  assert.equal(chunks[0], "a".repeat(60));
  for (const chunk of chunks) assert.ok(chunk.length <= 100);

  // One word longer than the limit is hard-cut, losing nothing.
  const word = "x".repeat(250);
  const cut = splitMessage(word, 100);
  assert.deepEqual(cut.map((c) => c.length), [100, 100, 50]);
  assert.equal(cut.join(""), word);

  assert.equal(escapeSlackBroadcasts("no pings here <@U1>"), "no pings here <@U1>");
  assert.equal(escapeSlackBroadcasts("<!subteam^S1>"), "&lt;!subteam^S1&gt;");
});

/* ------------------------------------------------------------ Slack socket */

class FakeSocket {
  static instances: FakeSocket[] = [];
  listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
  sent: string[] = [];
  closed = false;
  failSend = false;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
    queueMicrotask(() => this.emit("open", {}));
  }
  send(data: string): void {
    if (this.failSend) throw new Error("socket dying");
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.emit("close", {});
  }
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function socketTransport(overrides: Record<string, unknown> = {}): SlackSocketTransport {
  FakeSocket.instances = [];
  return new SlackSocketTransport({
    botToken: "xoxb-test",
    signingSecret: "sign",
    appToken: "xapp-test",
    botUserId: "U0BOT",
    fetch: async () => okJson({ ok: true, url: "wss://example.test/socket" }),
    webSocketCtor: FakeSocket as never,
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    random: () => 0,
    ...overrides
  } as never);
}

const mentionFrame = (envelopeId: string, eventId: string): string =>
  JSON.stringify({
    envelope_id: envelopeId,
    type: "events_api",
    payload: {
      type: "event_callback",
      event_id: eventId,
      event: { type: "app_mention", user: "U1", text: "<@U0BOT> ping", channel: "C1", ts: "1.1" }
    }
  });

test("slack socket: frame acking, queueing, and junk frames", async () => {
  const socket = socketTransport();
  assert.deepEqual(socket.health(), { state: "closed", connected: false });
  assert.deepEqual(socket.drain(), []);
  await socket.verify(); // socket mode has no HTTP request to verify
  try {
    await socket.open();
    await socket.open(); // already open: resolves immediately
    socket.start(); // already running: no second connection
    assert.equal(FakeSocket.instances.length, 1);
    const fake = FakeSocket.instances[0] as FakeSocket;
    assert.equal(fake.url, "wss://example.test/socket");
    assert.deepEqual(socket.health(), { state: "open", connected: true });

    fake.emit("message", { data: mentionFrame("env-1", "Ev1") });
    fake.emit("message", { data: JSON.stringify({ envelope_id: "env-2", type: "hello" }) });
    fake.emit("message", { data: "not json at all" });
    fake.emit("message", { data: JSON.stringify({ envelope_id: "env-3", type: "disconnect", reason: "warning" }) });
    fake.emit("message", {
      data: JSON.stringify({ envelope_id: "env-4", type: "events_api", payload: { type: "url_verification" } })
    });
    fake.emit("message", { data: undefined });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Every envelope with an id is acked, even ones that queue nothing;
    // junk without an envelope id is not.
    assert.deepEqual(
      fake.sent.map((s) => JSON.parse(s).envelope_id),
      ["env-1", "env-2", "env-3", "env-4"]
    );
    const drained = socket.drain();
    assert.equal(drained.length, 1);
    assert.equal(drained[0]?.text, "ping");
    assert.equal(drained[0]?.dedupeId, "Ev1");
    assert.deepEqual(socket.drain(), [], "drain empties the queue");

    // An ack that throws (dying socket) does not break frame handling.
    fake.failSend = true;
    fake.emit("message", { data: mentionFrame("env-5", "Ev2") });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(socket.drain().length, 1);
  } finally {
    socket.close();
  }
  assert.equal(socket.health().state, "closed");
});

test("slack socket: parse/send delegate to the events transport", async () => {
  const posted: unknown[] = [];
  const socket = socketTransport({
    post: async (replyTo: string, text: string, threadId?: string) => {
      posted.push([replyTo, text, threadId]);
    }
  });
  const [msg] = await socket.parse(
    new Headers(),
    JSON.stringify({
      type: "event_callback",
      event_id: "Ev9",
      event: { type: "message", channel_type: "im", channel: "D1", user: "U1", text: "dm hi", ts: "1.1" }
    })
  );
  assert.equal(msg?.text, "dm hi");
  await socket.send("C1", "reply", "1.1");
  assert.deepEqual(posted, [["C1", "reply", "1.1"]]);
  socket.close();
});

test("slack socket: constructor needs an app token; close before open rejects open()", async () => {
  assert.throws(
    () => new SlackSocketTransport({ botToken: "xoxb", signingSecret: "s", appToken: "" }),
    /SLACK_APP_TOKEN/
  );

  let releaseFetch: ((response: Response) => void) | undefined;
  const socket = socketTransport({
    fetch: () =>
      new Promise<Response>((resolve) => {
        releaseFetch = resolve;
      })
  });
  const opening = socket.open();
  const rejection = assert.rejects(opening, /closed before first open/);
  socket.close();
  await rejection;
  // The in-flight connections.open resolving after close must not connect.
  releaseFetch?.(okJson({ ok: true, url: "wss://example.test/late" }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(FakeSocket.instances.length, 0);
  assert.equal(socket.health().state, "closed");
});

test("slack socket: socket error and constructor failure schedule reconnects", async () => {
  const logs: string[] = [];
  const socket = socketTransport({ log: (line: string) => logs.push(line) });
  try {
    await socket.open();
    assert.ok(logs.some((line) => line.includes("slack socket open")));
    (FakeSocket.instances[0] as FakeSocket).emit("error", {});
    assert.equal(socket.health().state, "waiting");
    assert.match(socket.health().lastError ?? "", /slack socket error/);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(FakeSocket.instances.length, 2, "error event reconnects");
    assert.equal(socket.health().connected, true);
    assert.equal(socket.health().lastError, undefined, "recovery clears the error");
  } finally {
    socket.close();
  }

  // A WebSocket constructor that throws is a retryable failure, not a crash.
  class ExplodingSocket {
    constructor() {
      throw new Error("cannot connect");
    }
  }
  const exploding = socketTransport({ webSocketCtor: ExplodingSocket as never });
  exploding.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(exploding.health().state, "waiting");
  assert.match(exploding.health().lastError ?? "", /cannot connect/);
  exploding.close();

  // Non-JSON connections.open body reports the HTTP status.
  const badBody = socketTransport({
    fetch: async () => new Response("<html>no</html>", { status: 502 })
  });
  badBody.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(badBody.health().lastError ?? "", /apps\.connections\.open failed: 502/);
  badBody.close();
});

/* ---------------------------------------------------------------- Sendblue */

const sendblueEnv = {
  SENDBLUE_API_KEY: "key-id",
  SENDBLUE_API_SECRET: "api-secret",
  SENDBLUE_FROM_NUMBER: "+15125550100",
  SENDBLUE_WEBHOOK_SECRET: "hook-secret"
};

test("sendblue env, constructor requirements and webhook secret checks", async () => {
  assert.deepEqual(readSendblueEnvironment({ ...sendblueEnv, SENDBLUE_API_KEY: "  key-id " }), {
    apiKey: "key-id",
    apiSecret: "api-secret",
    fromNumber: "+15125550100",
    webhookSecret: "hook-secret"
  });
  assert.equal(hasSendblueConfiguration(sendblueEnv), true);
  assert.equal(hasSendblueConfiguration({ ...sendblueEnv, SENDBLUE_API_SECRET: " " }), false);
  assert.equal(hasSendblueConfiguration({}), false);

  for (const missing of Object.keys(sendblueEnv)) {
    const env = { ...sendblueEnv, [missing]: undefined };
    assert.throws(() => new SendblueTransport({ env }), new RegExp(missing), missing);
  }

  const t = new SendblueTransport({ env: sendblueEnv });
  await t.verify(new Headers({ "x-sendblue-secret": "hook-secret" }), "{}", "http://x");
  await assert.rejects(t.verify(new Headers(), "{}", "http://x"), /missing webhook secret/);
  await assert.rejects(
    t.verify(new Headers({ "x-sendblue-secret": "hook-secreX" }), "{}", "http://x"),
    /webhook secret mismatch/
  );
  assert.throws(() => verifySendblueWebhook(new Headers(), ""), /not configured/);
});

test("sendblue parse: only received inbound messages become turns", async () => {
  const t = new SendblueTransport({ env: sendblueEnv });
  const parse = (body: Record<string, unknown>) => t.parse(new Headers(), JSON.stringify(body));
  const base = {
    event_type: "receive",
    is_outbound: false,
    status: "RECEIVED",
    message_type: "message",
    message_handle: "mh-1",
    content: "hello",
    from_number: "+15551234567"
  };
  const [msg] = await parse(base);
  assert.equal(msg?.channel, "sendblue");
  assert.equal(msg?.externalId, "sendblue:+15551234567");
  assert.equal(msg?.dedupeId, "mh-1");
  assert.equal(msg?.userId, "+15551234567");

  assert.deepEqual(await parse({ ...base, event_type: "status_callback" }), []);
  assert.deepEqual(await parse({ ...base, is_outbound: true }), []);
  assert.deepEqual(await parse({ ...base, status: "SENT" }), []);
  assert.deepEqual(await parse({ ...base, message_type: "reaction" }), []);
  assert.deepEqual(await parse({ ...base, from_number: undefined }), []);
  assert.deepEqual(await parse({ ...base, content: "" }), []);
  assert.deepEqual(await parse({ ...base, message_handle: undefined }), [], "no message id, no turn");

  // id is the dedupe fallback; a missing event_type still parses.
  const { event_type: _et, message_handle: _mh, ...rest } = base;
  const [byId] = await parse({ ...rest, id: "id-9" });
  assert.equal(byId?.dedupeId, "id-9");

  // Attachments are noted once and the text still becomes a turn.
  const debugs: unknown[][] = [];
  const originalDebug = console.debug;
  console.debug = (...args: unknown[]) => {
    debugs.push(args);
  };
  try {
    const fresh = new SendblueTransport({ env: sendblueEnv });
    const withMedia = { ...base, media_url: "https://x/img.png" };
    assert.equal((await fresh.parse(new Headers(), JSON.stringify(withMedia))).length, 1);
    assert.equal((await fresh.parse(new Headers(), JSON.stringify({ ...base, attachments: [{}] }))).length, 1);
  } finally {
    console.debug = originalDebug;
  }
  assert.equal(debugs.length, 1, "attachment note is logged once per transport");
});

test("sendblue send: recipient fallback, failures, 429 with a past retry date", async () => {
  const { fetch: fetchFn, calls } = recordingFetch((_call, index) => {
    if (index === 0) {
      return new Response("busy", {
        status: 429,
        headers: { "retry-after": new Date(Date.now() - 60_000).toUTCString() }
      });
    }
    if (index === 1) return okJson({}); // no message id in the response is fine
    return new Response("bad number", { status: 400 });
  });
  const t = new SendblueTransport({ env: sendblueEnv, fetch: fetchFn });

  await assert.rejects(t.send("", "hi"), /missing recipient number/);
  assert.equal(calls.length, 0);

  // replyTo empty falls back to the channel argument; the 429 is waited out.
  await t.send("", "hello", "+15551234567");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.url, "https://api.sendblue.com/api/send-message");
  assert.equal(calls[0]?.headers.get("sb-api-key-id"), "key-id");
  assert.equal(calls[0]?.headers.get("sb-api-secret-key"), "api-secret");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), {
    from_number: "+15125550100",
    number: "+15551234567",
    content: "hello"
  });

  await assert.rejects(t.send("+1555", "again"), /sendblue send failed: 400 bad number/);
});

/* ---------------------------------------------------------------- dev-http */

test("dev-http verify, parse defaults and dedupe precedence, outbox", async () => {
  const open = new DevHttpTransport();
  await open.verify(new Headers(), "{}", "http://x");
  assert.equal(open.lastReply(), undefined);

  const sent: unknown[] = [];
  const guarded = new DevHttpTransport({
    apiKey: "dev-key",
    onSend: (replyTo, text) => sent.push([replyTo, text])
  });
  await guarded.verify(new Headers({ "x-blud-key": "dev-key" }), "{}", "http://x");
  await assert.rejects(guarded.verify(new Headers(), "{}", "http://x"), /bad api key/);
  await assert.rejects(guarded.verify(new Headers({ "x-blud-key": "wrong" }), "{}", "http://x"), /bad api key/);

  await assert.rejects(open.parse(new Headers(), "not json"), /body must be JSON/);
  assert.deepEqual(await open.parse(new Headers(), JSON.stringify({})), []);
  assert.deepEqual(await open.parse(new Headers(), JSON.stringify({ text: "   " })), []);
  assert.deepEqual(await open.parse(new Headers(), JSON.stringify({ text: 42 })), []);

  const [dflt] = await open.parse(new Headers(), JSON.stringify({ text: "hello dev" }));
  assert.equal(dflt?.channel, "dev");
  assert.equal(dflt?.externalId, "dev-thread");
  assert.equal(dflt?.replyTo, "dev-thread");
  assert.equal(dflt?.dedupeId, undefined);
  assert.equal(dflt?.userId, undefined);

  const [full] = await open.parse(
    new Headers(),
    JSON.stringify({ text: "hi", threadId: "thread-7", userId: "user-3", id: "id-1", dedupeId: "dedupe-1" })
  );
  assert.equal(full?.externalId, "thread-7");
  assert.equal(full?.userId, "user-3");
  assert.equal(full?.dedupeId, "dedupe-1", "explicit dedupeId wins over id");

  const [byId] = await open.parse(new Headers(), JSON.stringify({ text: "hi", threadId: "", id: "id-2" }));
  assert.equal(byId?.externalId, "dev-thread", "blank threadId falls back to the default");
  assert.equal(byId?.dedupeId, "id-2");

  await guarded.send("thread-7", "first reply");
  await guarded.send("thread-7", "second reply");
  assert.deepEqual(guarded.outbox, [
    { replyTo: "thread-7", text: "first reply" },
    { replyTo: "thread-7", text: "second reply" }
  ]);
  assert.deepEqual(sent, [
    ["thread-7", "first reply"],
    ["thread-7", "second reply"]
  ]);
  assert.equal(guarded.lastReply(), "second reply");
});

test("imessage: empty webhookPassword falls back to server password, never disables verify", async () => {
  const t = new BlueBubblesTransport({
    serverUrl: "http://mac:1234",
    password: "server-pw",
    webhookPassword: ""
  });
  await assert.rejects(() => t.verify(new Headers(), "{}", "http://x/hook"), /bad webhook password/);
  await t.verify(new Headers({ "x-bluebubbles-password": "server-pw" }), "{}", "http://x/hook");
});
