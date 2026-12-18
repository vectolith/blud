/**
 * Behaviour tests for the remaining uncovered transport branches:
 * capped response reads in adapters/verify, the Linear self-id lookup
 * failure modes, iMessage webhook-password fallback, Slack message
 * splitting around closed/over-long fences, and Slack Socket Mode
 * heartbeat, queue-full and close races. Hermetic: injected fetch,
 * fake sockets, mock timers for the 30s heartbeat.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import test, { mock } from "node:test";

import { buildAdapters, isBotFrameworkServiceUrl } from "@blud/transports/adapters.js";
import { BlueBubblesTransport } from "@blud/transports/imessage.js";
import { splitMessage } from "@blud/transports/slack-delivery.js";
import { SlackSocketTransport } from "@blud/transports/slack-socket.js";
import { verifyJwt } from "@blud/transports/verify.js";

/* ---------------------------------------------------------------- adapters */

function linearAdapter(fetchFn: typeof fetch) {
  const adapter = buildAdapters(
    { LINEAR_WEBHOOK_SECRET: "secret", LINEAR_API_KEY: "lin_api_key" },
    { fetch: fetchFn }
  ).get("linear");
  assert.ok(adapter);
  return adapter;
}

const linearComment = (actorId: string): string =>
  JSON.stringify({
    action: "create",
    type: "Comment",
    actor: { id: actorId },
    data: { id: "comment-1", body: "please look", issueId: "issue-1" }
  });

test("linear self-id: a body-less viewer response resolves the guard identity", async () => {
  let fetches = 0;
  const adapter = linearAdapter((async () => {
    fetches += 1;
    return {
      ok: true,
      status: 200,
      body: null,
      text: async () => JSON.stringify({ data: { viewer: { id: "self-1" } } })
    } as unknown as Response;
  }) as typeof fetch);
  assert.deepEqual(await adapter.parse(new Headers(), linearComment("self-1")), [],
    "our own comment must not trigger a turn");
  const [message] = await adapter.parse(new Headers(), linearComment("user-2"));
  assert.equal(message?.text, "Linear comment create: please look");
  assert.equal(fetches, 1, "the resolved self id is cached");
});

test("linear self-id: an oversized viewer response leaves the guard inactive, with cooldown", async () => {
  let fetches = 0;
  const adapter = linearAdapter((async () => {
    fetches += 1;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 3) controller.close();
        else controller.enqueue(new Uint8Array(200 * 1024).fill(0x61));
      }
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch);
  const [first] = await adapter.parse(new Headers(), linearComment("user-2"));
  assert.equal(first?.userId, "user-2", "parse still works without the guard");
  const [second] = await adapter.parse(new Headers(), linearComment("user-3"));
  assert.equal(second?.userId, "user-3");
  assert.equal(fetches, 1, "the failed lookup is not retried per event");
});

test("linear self-id: a throwing viewer lookup is a cooldown, never a parse failure", async () => {
  let fetches = 0;
  const adapter = linearAdapter((async () => {
    fetches += 1;
    throw new Error("network down");
  }) as typeof fetch);
  const [message] = await adapter.parse(new Headers(), linearComment("user-2"));
  assert.equal(message?.text, "Linear comment create: please look");
  await adapter.parse(new Headers(), linearComment("user-2"));
  assert.equal(fetches, 1, "cooldown suppresses repeat lookups");
});

test("teams service url: unparseable values are refused, real hosts still pass", () => {
  for (const bad of ["", "not a url", "https://[::1", "://missing-scheme"]) {
    assert.equal(isBotFrameworkServiceUrl(bad), false, JSON.stringify(bad));
  }
  assert.equal(isBotFrameworkServiceUrl("https://smba.trafficmanager.net/teams/"), true);
});

/* ---------------------------------------------------------------- imessage */

test("imessage verify: a malformed webhook URL falls back to the password header", async () => {
  const transport = new BlueBubblesTransport({
    serverUrl: "http://mac.local:1234",
    password: "server-pw",
    webhookPassword: "hook-pw"
  });
  await transport.verify(
    new Headers({ "x-bluebubbles-password": "hook-pw" }),
    "{}",
    "http://[::1"
  );
  await assert.rejects(
    transport.verify(new Headers(), "{}", "http://[::1"),
    /bad webhook password/
  );
});

/* ----------------------------------------------------------- slack delivery */

test("splitMessage: a fence closed inside the head chunk is not reopened", () => {
  const text = "```js\nconst a = 1;\n```\n" + "word ".repeat(30).trim();
  const chunks = splitMessage(text, 60);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 60, "chunk within limit: " + chunk.length);
  assert.ok(chunks[0]?.startsWith("```js"), "first chunk opens the fence");
  assert.ok(chunks[0]?.includes("\n```"), "and closes it inside the same chunk");
  assert.ok(!chunks[1]?.startsWith("```"), "the next chunk is plain prose, not a reopened fence");
  assert.ok(chunks.join(" ").includes("const a = 1;"));
});

test("splitMessage: a fence longer than the limit still makes progress", () => {
  const ticks = "`".repeat(19);
  const chunks = splitMessage(ticks + "\n" + "x".repeat(50), 20);
  for (const chunk of chunks) assert.ok(chunk.length <= 20, "chunk within limit: " + chunk.length);
  assert.equal(chunks[0]?.trim(), ticks);
  assert.equal(chunks.join("").replace(/[^x]/g, "").length, 50, "no content lost");
});

/* ------------------------------------------------------------- slack socket */

class FakeSocket {
  static instances: FakeSocket[] = [];
  listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
  sent: string[] = [];
  closeCalls = 0;
  closeThrows = false;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closeCalls += 1;
    if (this.closeThrows) throw new Error("already gone");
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
    fetch: async () =>
      new Response(JSON.stringify({ ok: true, url: "wss://example.test/socket" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      }),
    webSocketCtor: FakeSocket as never,
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    random: () => 0,
    ...overrides
  } as never);
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

test("slack socket: no global WebSocket is a retryable waiting state, not a crash", async () => {
  const original = globalThis.WebSocket;
  const logs: string[] = [];
  const transport = socketTransport({ webSocketCtor: undefined, log: (m: string) => logs.push(m) });
  try {
    // @ts-expect-error deliberately removing the global for this test
    delete globalThis.WebSocket;
    transport.start();
    await wait(30);
    assert.equal(transport.health().state, "waiting");
    assert.match(transport.health().lastError ?? "", /no global WebSocket available/);
    assert.ok(logs.some((line) => line.includes("no global WebSocket available")));
  } finally {
    transport.close();
    globalThis.WebSocket = original;
    await wait(10);
  }
});

test("slack socket: heartbeat recycles a silent socket, even when close() throws", async () => {
  const logs: string[] = [];
  const transport = socketTransport({ log: (m: string) => logs.push(m) });
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  try {
    const opening = transport.open();
    await wait(10);
    const first = FakeSocket.instances[0];
    assert.ok(first);
    first.emit("open", {});
    await opening;
    assert.equal(transport.health().state, "open");

    mock.timers.tick(30_000);
    assert.equal(first.closeCalls, 0, "30s of silence is not yet a dead socket");
    assert.equal(transport.health().state, "open");

    first.closeThrows = true;
    mock.timers.tick(61_000);
    assert.equal(first.closeCalls, 1, "past 90s without a frame the socket is recycled");
    assert.equal(transport.health().state, "waiting");
    assert.match(transport.health().lastError ?? "", /heartbeat timeout/);

    // The reconnect loop dials again and recovers.
    await wait(30);
    const second = FakeSocket.instances[1];
    assert.ok(second, "a fresh socket was dialled");
    second.emit("open", {});
    assert.equal(transport.health().state, "open");
    assert.equal(transport.health().lastError, undefined);
  } finally {
    transport.close();
    mock.timers.reset();
  }
});

test("slack socket: a stale socket's heartbeat never closes the live connection", async () => {
  const transport = socketTransport();
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  try {
    transport.start();
    await wait(10);
    const stale = FakeSocket.instances[0];
    assert.ok(stale);
    stale.closeThrows = true;
    transport.close();
    assert.equal(stale.closeCalls, 1);
    transport.start();
    await wait(10);
    const live = FakeSocket.instances[1];
    assert.ok(live);
    // The replaced socket reports open late: its heartbeat must observe
    // that it is no longer the current socket and do nothing.
    stale.emit("open", {});
    mock.timers.tick(180_000);
    assert.equal(stale.closeCalls, 1, "stale heartbeat did not act");
    live.emit("open", {});
    assert.equal(transport.health().state, "open");
  } finally {
    transport.close();
    mock.timers.reset();
  }
});

test("slack socket: a full queue leaves the envelope unacked for redelivery", async () => {
  const logs: string[] = [];
  const transport = socketTransport({ log: (m: string) => logs.push(m) });
  try {
    const opening = transport.open();
    await wait(10);
    const socket = FakeSocket.instances[0];
    assert.ok(socket);
    socket.emit("open", {});
    await opening;
    for (let i = 0; i < 501; i += 1) {
      socket.emit("message", { data: mentionFrame("env-" + i, "Ev" + i) });
    }
    assert.equal(socket.sent.length, 500, "the 501st envelope is not acked");
    assert.ok(logs.some((line) => line.includes("queue full, not acking")));
    assert.equal(transport.drain().length, 500);
    // After draining, redelivery of that envelope is accepted and acked.
    socket.emit("message", { data: mentionFrame("env-500", "Ev500") });
    assert.equal(socket.sent.length, 501);
    assert.equal(transport.drain().length, 1);
  } finally {
    transport.close();
  }
});

test("slack socket: close() tolerates a socket whose close throws", async () => {
  const transport = socketTransport();
  const opening = transport.open();
  await wait(10);
  const socket = FakeSocket.instances[0];
  assert.ok(socket);
  socket.emit("open", {});
  await opening;
  socket.closeThrows = true;
  transport.close();
  assert.equal(transport.health().state, "closed");
});

/* ------------------------------------------------------------------ verify */

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaJwk = rsa.publicKey.export({ format: "jwk" }) as { n: string; e: string };
const NOW = 1_800_000_000;

function signJwt(privateKey: KeyObject, kid: string): string {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp: NOW + 600, aud: "app" })).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(head + "." + payload);
  return head + "." + payload + "." + signer.sign(privateKey).toString("base64url");
}

test("verifyJwt: a body-less JWKS response verifies; oversized bodies are refused", async () => {
  const kid = "key-bodyless";
  const token = signJwt(rsa.privateKey, kid);
  const payload = await verifyJwt(token, "https://jwks.example.test/bodyless", {
    nowSeconds: NOW,
    audience: "app",
    fetch: (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        text: async () => JSON.stringify({ keys: [{ kid, kty: "RSA", n: rsaJwk.n, e: rsaJwk.e }] })
      }) as unknown as Response) as typeof fetch
  });
  assert.equal(payload.aud, "app");

  await assert.rejects(
    verifyJwt(signJwt(rsa.privateKey, "key-text-cap"), "https://jwks.example.test/text-cap", {
      nowSeconds: NOW,
      fetch: (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          text: async () => "x".repeat(256 * 1024 + 1)
        }) as unknown as Response) as typeof fetch
    }),
    /jwks body too large/
  );

  await assert.rejects(
    verifyJwt(signJwt(rsa.privateKey, "key-stream-cap"), "https://jwks.example.test/stream-cap", {
      nowSeconds: NOW,
      fetch: (async () => {
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 1;
            if (sent > 3) controller.close();
            else controller.enqueue(new Uint8Array(200 * 1024).fill(0x61));
          }
        });
        return new Response(stream, { status: 200 });
      }) as typeof fetch
    }),
    /jwks body too large/
  );
});
