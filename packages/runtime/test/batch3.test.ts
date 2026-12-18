import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  Agent,
  EchoModel,
  FileStore,
  ToolRegistry,
  loadConfig,
  type ModelProvider
} from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import type { ChannelAdapter, InboundMessage } from "@blud/transport";
import { buildAdapters } from "@blud/transports/adapters.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer, type RuntimeServer, type ServerDeps } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

interface Harness {
  base: string;
  server: RuntimeServer;
  agent: Agent;
  close(): Promise<void>;
}

async function harness(options: {
  env?: Record<string, string>;
  provider?: ModelProvider;
  adapters?: Map<string, ChannelAdapter>;
  health?: ServerDeps["health"];
}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-batch3-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      ...(options.env ?? {})
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({
    config,
    store,
    tools,
    provider: options.provider ?? new EchoModel(),
    skills
  });
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: options.adapters ?? new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async () => undefined,
    ...(options.health ? { health: options.health } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    server,
    agent,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

/** Adapter that parses a JSON array of InboundMessage and records sends. */
function fakeAdapter(sent: { replyTo: string; text: string; threadId?: string }[]): ChannelAdapter {
  return {
    id: "slack",
    async verify() {},
    async parse(_headers, rawBody) {
      return JSON.parse(rawBody) as InboundMessage[];
    },
    async send(replyTo, text, threadId) {
      sent.push({ replyTo, text, threadId });
    }
  };
}

const message = (overrides: Partial<InboundMessage> = {}): InboundMessage => ({
  channel: "slack",
  externalId: "C1",
  replyTo: "C1",
  userId: "U1",
  text: "hello",
  ...overrides
});

const postWebhook = (h: Harness, messages: InboundMessage[]) =>
  fetch(h.base + "/v1/webhooks/slack", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(messages)
  });

class SlowModel implements ModelProvider {
  readonly name = "slow-fake";
  calls = 0;
  constructor(private readonly delayMs: number) {}
  async complete(input: { messages: Array<{ role: string; content: string }> }) {
    this.calls += 1;
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const last = [...input.messages].reverse().find((entry) => entry.role === "user");
    return { content: "echo: " + (last?.content ?? ""), toolCalls: [] };
  }
}

test("webhook ack-first: 200 before the turn runs, reply after drain", async () => {
  const sent: { replyTo: string; text: string }[] = [];
  // Gated model: the turn cannot complete until released, so the ack
  // returning at all (within a generous deadline) proves ack-first —
  // no wall-clock race against a loaded CI runner.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gated: ModelProvider = {
    name: "gated-fake",
    async complete(input) {
      await gate;
      const last = [...input.messages].reverse().find((entry) => entry.role === "user");
      return { content: "echo: " + (last?.content ?? ""), toolCalls: [] };
    }
  };
  const h = await harness({
    provider: gated,
    adapters: new Map([["slack", fakeAdapter(sent)]])
  });
  try {
    const response = await Promise.race([
      postWebhook(h, [message()]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("ack blocked on the turn")), 5000)
      )
    ]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: 1, dropped: 0, duplicates: 0 });
    assert.equal(sent.length, 0);
    release();
    await h.server.drainWebhooks();
    assert.equal(sent.length, 1);
    assert.match(sent[0]?.text ?? "", /echo: hello/);
  } finally {
    release();
    await h.close();
  }
});

test("webhook dedupe: redelivery of the same dedupeId runs once", async () => {
  const sent: { replyTo: string; text: string }[] = [];
  const model = new SlowModel(10);
  const h = await harness({ provider: model, adapters: new Map([["slack", fakeAdapter(sent)]]) });
  try {
    const first = await postWebhook(h, [message({ dedupeId: "Ev1" })]);
    assert.deepEqual(await first.json(), { accepted: 1, dropped: 0, duplicates: 0 });
    const retry = await postWebhook(h, [message({ dedupeId: "Ev1" })]);
    assert.deepEqual(await retry.json(), { accepted: 0, dropped: 0, duplicates: 1 });
    await h.server.drainWebhooks();
    assert.equal(model.calls, 1);
    assert.equal(sent.length, 1);
  } finally {
    await h.close();
  }
});

test("webhook batch isolation: one failing turn neither blocks nor silences others", async () => {
  const sent: { replyTo: string; text: string }[] = [];
  const provider: ModelProvider = {
    name: "boom-fake",
    async complete(input) {
      const last = [...input.messages].reverse().find((entry) => entry.role === "user");
      if ((last?.content ?? "").includes("boom")) throw new Error("model exploded");
      return { content: "fine: " + (last?.content ?? ""), toolCalls: [] };
    }
  };
  const h = await harness({ provider, adapters: new Map([["slack", fakeAdapter(sent)]]) });
  try {
    const response = await postWebhook(h, [
      message({ userId: "U1", text: "boom please", dedupeId: "Ev-boom" }),
      message({ userId: "U2", text: "all good", dedupeId: "Ev-good" })
    ]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: 2, dropped: 0, duplicates: 0 });
    await h.server.drainWebhooks();
    assert.equal(sent.length, 2);
    // The agent's friendly classified error is the notice itself;
    // the raw provider failure never reaches the channel.
    assert.ok(sent.some((entry) => /Something went wrong while working on that/.test(entry.text)), "failure notice sent");
    assert.ok(!sent.some((entry) => /model exploded/.test(entry.text)), "no raw detail");
    assert.ok(sent.some((entry) => /fine: all good/.test(entry.text)), "other message answered");
  } finally {
    await h.close();
  }
});

test("webhook busy: 429 before dedupe marking, retry delivers", async () => {
  const sent: { replyTo: string; text: string }[] = [];
  const h = await harness({
    env: { BLUD_MAX_CONCURRENT_TURNS: "1" },
    provider: new SlowModel(300),
    adapters: new Map([["slack", fakeAdapter(sent)]])
  });
  try {
    const first = await postWebhook(h, [message({ userId: "U1", dedupeId: "Ev-a" })]);
    assert.equal(first.status, 200);
    const busy = await postWebhook(h, [message({ userId: "U2", dedupeId: "Ev-b", text: "second" })]);
    assert.equal(busy.status, 429);
    await h.server.drainWebhooks();
    // The 429 did not mark Ev-b deduped: the provider retry is accepted.
    const retry = await postWebhook(h, [message({ userId: "U2", dedupeId: "Ev-b", text: "second" })]);
    assert.deepEqual(await retry.json(), { accepted: 1, dropped: 0, duplicates: 0 });
    await h.server.drainWebhooks();
    assert.equal(sent.length, 2);
  } finally {
    await h.close();
  }
});

test("discord-style ack: deferred body returned, turn still processed", async () => {
  const sent: { replyTo: string; text: string }[] = [];
  const adapter: ChannelAdapter = {
    ...fakeAdapter(sent),
    id: "discord",
    ack: () => ({ body: { type: 5 }, process: true })
  };
  const h = await harness({ adapters: new Map([["discord", adapter]]) });
  try {
    const response = await fetch(h.base + "/v1/webhooks/discord", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([message({ channel: "discord", dedupeId: "int-1" })])
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { type: 5 });
    await h.server.drainWebhooks();
    assert.equal(sent.length, 1);
  } finally {
    await h.close();
  }
});

test("whatsapp GET handshake: challenge only with the right verify token", async () => {
  const adapters = buildAdapters({
    WHATSAPP_APP_SECRET: "s",
    WHATSAPP_TOKEN: "t",
    WHATSAPP_PHONE_ID: "123"
  });
  const h = await harness({ env: { WHATSAPP_VERIFY_TOKEN: "verify-me" }, adapters });
  try {
    const good = await fetch(
      h.base + "/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=challenge-42"
    );
    assert.equal(good.status, 200);
    assert.equal(await good.text(), "challenge-42");
    const bad = await fetch(
      h.base + "/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=challenge-42"
    );
    assert.equal(bad.status, 403);
  } finally {
    await h.close();
  }

  // No verify token configured: fail closed.
  const h2 = await harness({ adapters });
  try {
    const response = await fetch(
      h2.base + "/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=x"
    );
    assert.equal(response.status, 403);
  } finally {
    await h2.close();
  }
});

test("twilio form webhook end to end with BLUD_PUBLIC_URL signature", async () => {
  const sends: string[] = [];
  const stub: typeof fetch = async (input) => {
    sends.push(String(input));
    return new Response("{}", { status: 201 });
  };
  const adapters = buildAdapters(
    { TWILIO_AUTH_TOKEN: "auth-token", TWILIO_ACCOUNT_SID: "sid", TWILIO_FROM: "+15125550100" },
    { fetch: stub }
  );
  const h = await harness({ env: { BLUD_PUBLIC_URL: "https://blud.example.test" }, adapters });
  try {
    const params = new URLSearchParams({
      Body: "hello sms",
      From: "+15551234567",
      MessageSid: "SM999",
      To: "+15125550100"
    });
    const url = "https://blud.example.test/v1/webhooks/twilio";
    const sorted = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
    const signature = createHmac("sha1", "auth-token")
      .update(url + sorted.map(([k, v]) => k + v).join(""))
      .digest("base64");
    const response = await fetch(h.base + "/v1/webhooks/twilio", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signature
      },
      body: params.toString()
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: 1, dropped: 0, duplicates: 0 });
    await h.server.drainWebhooks();
    assert.equal(sends.length, 1);
    assert.match(sends[0] ?? "", /api\.twilio\.com/);
  } finally {
    await h.close();
  }
});

test("healthz carries socket state from deps.health for the operator only", async () => {
  const h = await harness({
    health: () => ({ slackSocket: { state: "waiting", connected: false, lastError: "boom" } })
  });
  try {
    const anon = (await (await fetch(h.base + "/healthz")).json()) as { slackSocket?: unknown };
    assert.equal(anon.slackSocket, undefined);
    const body = (await (await fetch(h.base + "/healthz", { headers: { authorization: "Bearer operator-key" } })).json()) as {
      slackSocket?: { state: string; connected: boolean };
    };
    assert.equal(body.slackSocket?.state, "waiting");
    assert.equal(body.slackSocket?.connected, false);
  } finally {
    await h.close();
  }
});

/* ---------------------------------------------------------- idempotency */

async function operatorSession(h: Harness): Promise<string> {
  const created = await fetch(h.base + "/v1/sessions", {
    method: "POST",
    headers: { authorization: "Bearer operator-key", "content-type": "application/json" },
    body: JSON.stringify({ channel: "api" })
  });
  assert.equal(created.status, 201);
  return ((await created.json()) as { session: { id: string } }).session.id;
}

test("idempotency-key: retried message POST replays instead of rerunning", async () => {
  const model = new SlowModel(10);
  const h = await harness({ provider: model });
  try {
    const sessionId = await operatorSession(h);
    const send = (key: string) =>
      fetch(h.base + "/v1/sessions/" + sessionId + "/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer operator-key",
          "content-type": "application/json",
          "idempotency-key": key
        },
        body: JSON.stringify({ text: "hello once" })
      });
    const first = await send("key-1");
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    const retry = await send("key-1");
    assert.equal(retry.status, 200);
    assert.equal(await retry.text(), firstBody);
    assert.equal(model.calls, 1);

    // A different key is a different send.
    await send("key-2");
    assert.equal(model.calls, 2);
  } finally {
    await h.close();
  }
});

test("idempotency-key: streaming replay and in-progress 409", async () => {
  const model = new SlowModel(250);
  const h = await harness({ provider: model });
  try {
    const sessionId = await operatorSession(h);
    const sendStream = (key: string) =>
      fetch(h.base + "/v1/sessions/" + sessionId + "/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer operator-key",
          "content-type": "application/json",
          accept: "text/event-stream",
          "idempotency-key": key
        },
        body: JSON.stringify({ text: "stream once" })
      });
    const firstPromise = sendStream("stream-key");
    // While the first attempt runs, the same key conflicts.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const conflict = await sendStream("stream-key");
    assert.equal(conflict.status, 409);
    const first = await firstPromise;
    assert.equal(first.status, 200);
    assert.match(await first.text(), /event: done/);
    assert.equal(model.calls, 1);

    const replay = await sendStream("stream-key");
    assert.equal(replay.status, 200);
    const replayBody = await replay.text();
    assert.match(replayBody, /echo: stream once/);
    assert.match(replayBody, /event: done/);
    assert.equal(model.calls, 1);
  } finally {
    await h.close();
  }
});
