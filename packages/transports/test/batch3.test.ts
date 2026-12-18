import test from "node:test";
import assert from "node:assert/strict";
import {
  createHmac,
  createSign,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject
} from "node:crypto";

import { buildAdapters } from "@blud/transports/adapters.js";
import { SlackDelivery, escapeSlackBroadcasts, splitMessage } from "@blud/transports/slack-delivery.js";
import { SlackEventsTransport } from "@blud/transports/slack-events.js";
import { SlackSocketTransport } from "@blud/transports/slack-socket.js";
import { verifyJwt } from "@blud/transports/verify.js";
import { TelegramTransport } from "@blud/transports/telegram.js";
import { BlueBubblesTransport } from "@blud/transports/imessage.js";

const FENCE = String.fromCharCode(96).repeat(3);

/* ------------------------------------------------------------- splitter */

test("splitMessage: closing fence fits inside the limit", () => {
  // One very long code line: the cut is forced, and the closing fence
  // must still fit — chunks never exceed the limit.
  const text = FENCE + "ts\n" + "x".repeat(500) + "\n" + FENCE;
  const chunks = splitMessage(text, 120);
  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) assert.ok(chunk.length <= 120, "chunk of " + chunk.length);
  for (const chunk of chunks) {
    const fences = chunk.split("\n").filter((line) => line.startsWith(FENCE)).length;
    assert.equal(fences % 2, 0, "unbalanced fence: " + JSON.stringify(chunk));
  }
  // Reopened with the language tag.
  assert.ok(chunks[1]?.startsWith(FENCE + "ts\n"));
});

test("splitMessage: inline triple backticks are not fences; indentation survives", () => {
  const inline = "use " + FENCE + " inline " + "y".repeat(300);
  for (const chunk of splitMessage(inline, 100)) {
    assert.ok(!chunk.endsWith(FENCE) || chunk.includes("inline"), "no synthetic fence close");
    assert.ok(chunk.length <= 100);
  }
  const code = "intro\n" + FENCE + "\n" + "    indented();\n".repeat(30) + FENCE;
  const chunks = splitMessage(code, 120);
  assert.ok(chunks.some((chunk) => chunk.includes("\n    indented();")), "indent preserved");
  for (const chunk of chunks) assert.ok(chunk.length <= 120);
});

test("splitMessage: never splits a surrogate pair", () => {
  const text = "a".repeat(99) + "\u{1F600}" + "b".repeat(200);
  const chunks = splitMessage(text, 100);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 100);
    const last = chunk.charCodeAt(chunk.length - 1);
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), "chunk ends on a lone high surrogate");
  }
  assert.equal(chunks.join(""), text);
});

test("escapeSlackBroadcasts neutralises channel-wide pings only", () => {
  assert.equal(
    escapeSlackBroadcasts("hey <!channel> <!everyone|all> <!here> <!subteam^S123|@eng> <@U1> <https://x.test|link>"),
    "hey &lt;!channel&gt; &lt;!everyone&gt; &lt;!here&gt; &lt;!subteam^S123&gt; <@U1> <https://x.test|link>"
  );
});

test("SlackDelivery: threaded send, escaping, per-channel queues", async () => {
  const calls: { channel: string; text: string; thread_ts?: string }[] = [];
  let releaseSlow: (() => void) | undefined;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const stub: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { channel: string; text: string; thread_ts?: string };
    calls.push(body);
    if (body.channel === "C-slow") await slowGate;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const delivery = new SlackDelivery({ botToken: "xoxb-test", fetch: stub });

  const slow = delivery.send("C-slow", "111.222", "hello <!channel>");
  const fast = delivery.send("C-fast", undefined, "quick");
  await fast; // a stalled channel must not block another channel
  assert.deepEqual(calls.map((call) => call.channel), ["C-slow", "C-fast"]);
  releaseSlow?.();
  await slow;
  assert.equal(calls[0]?.thread_ts, "111.222");
  assert.equal(calls[0]?.text, "hello &lt;!channel&gt;");
  assert.equal(calls[1]?.thread_ts, undefined);
});

/* ---------------------------------------------------------------- Slack */

function slackTransport(): SlackEventsTransport {
  return new SlackEventsTransport({ botToken: "xoxb-test", signingSecret: "s", botUserId: "U0BOT" });
}

test("slack addressing: mention threads, DM continuity, channel chatter ignored", async () => {
  const t = slackTransport();
  const mention = await t.parse(
    new Headers(),
    JSON.stringify({
      type: "event_callback",
      event_id: "Ev-m",
      event: { type: "app_mention", user: "U1", text: "<@U0BOT> hi there", channel: "C1", ts: "10.5" }
    })
  );
  assert.equal(mention[0]?.replyTo, "C1");
  assert.equal(mention[0]?.roomId, "C1");
  assert.equal(mention[0]?.threadId, "10.5"); // answered in a thread under the mention
  assert.equal(mention[0]?.externalId, "C1:10.5");
  assert.equal(mention[0]?.text, "hi there"); // summoning mention stripped
  assert.equal(mention[0]?.dedupeId, "Ev-m");

  const threaded = await t.parse(
    new Headers(),
    JSON.stringify({
      type: "event_callback",
      event_id: "Ev-t",
      event: { type: "app_mention", user: "U1", text: "<@U0BOT> more", channel: "C1", ts: "11.5", thread_ts: "10.5" }
    })
  );
  assert.equal(threaded[0]?.threadId, "10.5");
  assert.equal(threaded[0]?.externalId, "C1:10.5"); // same thread, same session

  const dm = await t.parse(
    new Headers(),
    JSON.stringify({
      type: "event_callback",
      event_id: "Ev-d",
      event: { type: "message", user: "U1", text: "hello", channel: "D1", channel_type: "im", ts: "12.5" }
    })
  );
  assert.equal(dm[0]?.replyTo, "D1");
  assert.equal(dm[0]?.threadId, undefined);
  assert.equal(dm[0]?.externalId, "D1"); // DM keeps one session

  // Plain channel messages do not trigger a turn.
  const chatter = await t.parse(
    new Headers(),
    JSON.stringify({
      type: "event_callback",
      event_id: "Ev-c",
      event: { type: "message", user: "U1", text: "hello", channel: "C1", channel_type: "channel", ts: "13.5" }
    })
  );
  assert.deepEqual(chatter, []);
});

test("slack socket: reconnect loop retries connections.open failures", async () => {
  let opens = 0;
  const sockets: { url: string; listeners: Map<string, ((event: { data?: unknown }) => void)[]>; sent: string[] }[] = [];
  class FakeSocket {
    listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
    sent: string[] = [];
    constructor(public url: string) {
      sockets.push(this);
      queueMicrotask(() => this.emit("open", {}));
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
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
  const stub: typeof fetch = async () => {
    opens += 1;
    if (opens < 3) return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, url: "wss://example.test/socket" }), { status: 200 });
  };
  const socket = new SlackSocketTransport({
    botToken: "xoxb-test",
    signingSecret: "s",
    appToken: "xapp-test",
    fetch: stub,
    webSocketCtor: FakeSocket as never,
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    random: () => 0
  });
  try {
    await socket.open(); // resolves only after the third attempt connects
    assert.equal(opens, 3);
    assert.equal(socket.health().connected, true);

    // Drop the socket: the loop reconnects on its own.
    (sockets[0] as InstanceType<typeof FakeSocket>).emit("close", {});
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(opens, 4);
    assert.equal(socket.health().connected, true);
  } finally {
    socket.close();
  }
  assert.equal(socket.health().state, "closed");
});

/* -------------------------------------------------------------- Discord */

test("discord: deferred ack, edit-original send with chunking and mention lock", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublic = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const stub: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    });
    return new Response("{}", { status: 200 });
  };
  const discord = buildAdapters(
    { DISCORD_PUBLIC_KEY: rawPublic, DISCORD_BOT_TOKEN: "bot-token" },
    { fetch: stub }
  ).get("discord");
  assert.ok(discord);

  const body = JSON.stringify({
    id: "interaction-1",
    type: 2,
    application_id: "app-1",
    token: "interaction-token",
    channel_id: "chan-1",
    member: { user: { id: "user-1" } },
    data: { name: "ask", options: [{ name: "prompt", value: "hi" }] }
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = cryptoSign(null, Buffer.from(timestamp + body, "utf8"), privateKey).toString("hex");
  await discord.verify(
    new Headers({ "x-signature-ed25519": signature, "x-signature-timestamp": timestamp }),
    body,
    "https://example.test/v1/webhooks/discord"
  );
  // Stale timestamp = replay, rejected even with a valid signature.
  const oldTs = String(Math.floor(Date.now() / 1000) - 3600);
  const oldSig = cryptoSign(null, Buffer.from(oldTs + body, "utf8"), privateKey).toString("hex");
  await assert.rejects(
    discord.verify(
      new Headers({ "x-signature-ed25519": oldSig, "x-signature-timestamp": oldTs }),
      body,
      "https://example.test/v1/webhooks/discord"
    ),
    /timestamp out of range/
  );

  assert.ok(discord.handshake && discord.ack);
  assert.deepEqual(discord.handshake(JSON.stringify({ type: 1 })), { type: 1 });
  assert.deepEqual(discord.ack(body), { body: { type: 5 }, process: true });

  const [message] = await discord.parse(new Headers(), body);
  assert.ok(message);
  assert.equal(message.dedupeId, "interaction-1");
  assert.equal(message.roomId, "chan-1");

  await discord.send(message.replyTo, "x".repeat(4500), message.threadId);
  assert.equal(calls.length, 3); // 2000 + 2000 + 500
  assert.equal(calls[0]?.method, "PATCH");
  assert.match(calls[0]?.url ?? "", /\/webhooks\/app-1\/interaction-token\/messages\/@original$/);
  assert.match(calls[1]?.url ?? "", /\/webhooks\/app-1\/interaction-token$/);
  for (const call of calls) {
    assert.deepEqual(call.body.allowed_mentions, { parse: [] });
    assert.ok(String(call.body.content).length <= 2000);
  }
});

/* ------------------------------------------------- Twilio / WhatsApp etc */

test("twilio: form body parses, MessageSid dedupes, signature covers the URL", async () => {
  const calls: string[] = [];
  const stub: typeof fetch = async (input) => {
    calls.push(String(input));
    return new Response("{}", { status: 201 });
  };
  const twilio = buildAdapters(
    { TWILIO_AUTH_TOKEN: "auth-token", TWILIO_ACCOUNT_SID: "sid", TWILIO_FROM: "+15125550100" },
    { fetch: stub }
  ).get("twilio");
  assert.ok(twilio);
  const params = new URLSearchParams({
    Body: "hello sms",
    From: "+15551234567",
    MessageSid: "SM123",
    To: "+15125550100"
  });
  const raw = params.toString();
  const url = "https://blud.example.test/v1/webhooks/twilio";
  const sorted = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const signature = createHmac("sha1", "auth-token")
    .update(url + sorted.map(([k, v]) => k + v).join(""))
    .digest("base64");
  await twilio.verify(new Headers({ "x-twilio-signature": signature }), raw, url);
  await assert.rejects(
    twilio.verify(new Headers({ "x-twilio-signature": signature }), raw, "http://wrong.example.test/v1/webhooks/twilio"),
    /signature mismatch/
  );
  const [message] = await twilio.parse(new Headers(), raw);
  assert.equal(message?.text, "hello sms");
  assert.equal(message?.dedupeId, "SM123");
  assert.equal(message?.userId, "+15551234567");
});

test("whatsapp: dedupe id from message.id, replies chunk at 4096", async () => {
  const bodies: { text: { body: string } }[] = [];
  const stub: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as { text: { body: string } });
    return new Response("{}", { status: 200 });
  };
  const whatsapp = buildAdapters(
    { WHATSAPP_APP_SECRET: "s", WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_ID: "123" },
    { fetch: stub }
  ).get("whatsapp");
  assert.ok(whatsapp);
  const payload = JSON.stringify({
    entry: [
      {
        changes: [
          {
            value: {
              messages: [{ from: "+1555", id: "wamid.1", text: { body: "hi" } }]
            }
          }
        ]
      }
    ]
  });
  const [message] = await whatsapp.parse(new Headers(), payload);
  assert.equal(message?.dedupeId, "wamid.1");
  await whatsapp.send("+1555", "y".repeat(9000));
  assert.equal(bodies.length, 3);
  for (const body of bodies) assert.ok(body.text.body.length <= 4096);
});

test("telegram: update_id dedupes, replies chunk at 4096", async () => {
  const bodies: { text: string }[] = [];
  const stub: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as { text: string });
    return new Response("{}", { status: 200 });
  };
  const telegram = new TelegramTransport({ token: "bot-token", webhookSecret: "secret", fetch: stub });
  const [message] = await telegram.parse(
    new Headers(),
    JSON.stringify({ update_id: 4242, message: { message_id: 1, text: "hi", chat: { id: 99 }, from: { id: 7 } } })
  );
  assert.equal(message?.dedupeId, "4242");
  assert.equal(message?.externalId, "telegram:99");
  await telegram.send("99", "z".repeat(9000));
  assert.equal(bodies.length, 3);
  for (const body of bodies) assert.ok(body.text.length <= 4096);
});

test("imessage: guid dedupes", async () => {
  const transport = new BlueBubblesTransport({ serverUrl: "http://mac:1234", password: "pw" });
  const [message] = await transport.parse(
    new Headers(),
    JSON.stringify({
      type: "new-message",
      data: {
        guid: "msg-guid-1",
        text: "hello",
        isFromMe: false,
        handle: { address: "+1555" },
        chats: [{ guid: "chat-guid-1" }]
      }
    })
  );
  assert.equal(message?.dedupeId, "msg-guid-1");
  assert.equal(message?.replyTo, "chat-guid-1");
});

test("linear: removals ignored, comments reply to the issue, GraphQL errors throw", async () => {
  let responseBody: unknown = { data: { commentCreate: { success: true } } };
  const stub: typeof fetch = async () => new Response(JSON.stringify(responseBody), { status: 200 });
  const linear = buildAdapters(
    { LINEAR_WEBHOOK_SECRET: "s", LINEAR_API_KEY: "k" },
    { fetch: stub }
  ).get("linear");
  assert.ok(linear);

  assert.deepEqual(
    await linear.parse(
      new Headers(),
      JSON.stringify({ action: "remove", type: "Issue", data: { id: "i1", title: "gone" } })
    ),
    []
  );
  assert.deepEqual(
    await linear.parse(
      new Headers(),
      JSON.stringify({ action: "create", type: "Project", data: { id: "p1", title: "proj" } })
    ),
    []
  );
  const [comment] = await linear.parse(
    new Headers({ "linear-delivery": "delivery-1" }),
    JSON.stringify({
      action: "create",
      type: "Comment",
      actor: { id: "actor-1" },
      data: { id: "comment-1", body: "looks broken", issueId: "issue-9" }
    })
  );
  assert.equal(comment?.replyTo, "issue-9");
  assert.equal(comment?.externalId, "linear:issue-9");
  assert.equal(comment?.dedupeId, "delivery-1");

  await linear.send("issue-9", "on it");
  responseBody = { errors: [{ message: "bad issue" }] };
  await assert.rejects(linear.send("issue-9", "on it"), /linear send failed/);
  responseBody = { data: { commentCreate: { success: false } } };
  await assert.rejects(linear.send("issue-9", "on it"), /success=false/);
});

/* ------------------------------------------------------------------ JWT */

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaJwk = rsa.publicKey.export({ format: "jwk" }) as { n: string; e: string };

function signJwt(privateKey: KeyObject, claims: Record<string, unknown>, kid = "key-1"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(header + "." + payload);
  return header + "." + payload + "." + signer.sign(privateKey).toString("base64url");
}

function jwksFetch(): typeof fetch {
  return async () =>
    new Response(JSON.stringify({ keys: [{ kid: "key-1", kty: "RSA", n: rsaJwk.n, e: rsaJwk.e }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
}

test("verifyJwt: JWKS n/e keys, mandatory exp, nbf, audience", async () => {
  const now = Math.floor(Date.now() / 1000);
  const url = "https://example.test/jwks-batch3";
  const good = signJwt(rsa.privateKey, {
    iss: "https://api.botframework.com",
    aud: "teams-app-id",
    exp: now + 600,
    nbf: now - 60
  });
  const payload = await verifyJwt(good, url, {
    issuer: "https://api.botframework.com",
    audience: "teams-app-id",
    fetch: jwksFetch()
  });
  assert.equal(payload.aud, "teams-app-id");

  const noExp = signJwt(rsa.privateKey, { iss: "https://api.botframework.com", aud: "teams-app-id" });
  await assert.rejects(
    verifyJwt(noExp, url, { audience: "teams-app-id", fetch: jwksFetch() }),
    /no exp/
  );
  const future = signJwt(rsa.privateKey, { aud: "teams-app-id", exp: now + 3600, nbf: now + 1800 });
  await assert.rejects(
    verifyJwt(future, url, { audience: "teams-app-id", fetch: jwksFetch() }),
    /not yet valid/
  );
  const wrongAud = signJwt(rsa.privateKey, { aud: "someone-else", exp: now + 600 });
  await assert.rejects(
    verifyJwt(wrongAud, url, { audience: "teams-app-id", fetch: jwksFetch() }),
    /audience mismatch/
  );
});

test("teams adapter verifies against the Bot Framework JWKS with audience", async () => {
  const now = Math.floor(Date.now() / 1000);
  const teams = buildAdapters(
    { TEAMS_APP_ID: "teams-app-id", TEAMS_APP_PASSWORD: "pw" },
    { fetch: jwksFetch() }
  ).get("ms-teams");
  assert.ok(teams);
  const token = signJwt(rsa.privateKey, {
    iss: "https://api.botframework.com",
    aud: "teams-app-id",
    exp: now + 600
  });
  await teams.verify(new Headers({ authorization: "Bearer " + token }), "{}", "https://example.test/v1/webhooks/ms-teams");
  const [message] = await teams.parse(
    new Headers(),
    JSON.stringify({
      id: "activity-1",
      type: "message",
      text: "hi teams",
      serviceUrl: "https://smba.trafficmanager.net/teams",
      conversation: { id: "conv-1" },
      from: { id: "29:user" }
    })
  );
  assert.equal(message?.dedupeId, "activity-1");
  assert.equal(message?.userId, "29:user");
});

test("google chat: message name dedupes", async () => {
  const google = buildAdapters({
    GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: "{}",
    GOOGLE_CHAT_AUDIENCE: "123456789"
  }).get("google-chat");
  assert.ok(google);
  const [message] = await google.parse(
    new Headers(),
    JSON.stringify({
      type: "MESSAGE",
      message: {
        name: "spaces/AAA/messages/BBB",
        text: "hi",
        sender: { name: "users/123" },
        thread: { name: "spaces/AAA/threads/CCC" }
      },
      space: { name: "spaces/AAA" }
    })
  );
  assert.equal(message?.dedupeId, "spaces/AAA/messages/BBB");
  assert.equal(message?.roomId, "spaces/AAA");
  assert.equal(message?.threadId, "spaces/AAA/threads/CCC");
});
