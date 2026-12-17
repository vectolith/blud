import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAdapters,
  SENDBLUE_WEBHOOK_SECRET_HEADER,
  SendblueTransport,
  verifySendblueWebhook
} from "@blud/transports";

const ENV = {
  SENDBLUE_API_KEY: "api-key",
  SENDBLUE_API_SECRET: "api-secret",
  SENDBLUE_FROM_NUMBER: "+15125550100",
  SENDBLUE_WEBHOOK_SECRET: "webhook-secret"
};

function transport(fetcher: typeof globalThis.fetch = globalThis.fetch): SendblueTransport {
  return new SendblueTransport({ env: ENV, fetch: fetcher });
}

test("Sendblue webhook secret verifies a valid request", () => {
  const headers = new Headers({ [SENDBLUE_WEBHOOK_SECRET_HEADER]: ENV.SENDBLUE_WEBHOOK_SECRET });
  assert.doesNotThrow(() => verifySendblueWebhook(headers, ENV.SENDBLUE_WEBHOOK_SECRET));
});

test("Sendblue webhook secret rejects a bad request", () => {
  const headers = new Headers({ [SENDBLUE_WEBHOOK_SECRET_HEADER]: "wrong" });
  assert.throws(() => verifySendblueWebhook(headers, ENV.SENDBLUE_WEBHOOK_SECRET), /secret mismatch/);
});

test("Sendblue webhook secret rejects a missing header", () => {
  assert.throws(() => verifySendblueWebhook(new Headers(), ENV.SENDBLUE_WEBHOOK_SECRET), /missing webhook secret/);
});

test("Sendblue requires every configured variable at construction", () => {
  assert.throws(() => new SendblueTransport({ env: {} }), /SENDBLUE_API_KEY/);
  assert.throws(
    () => new SendblueTransport({ env: { ...ENV, SENDBLUE_WEBHOOK_SECRET: "" } }),
    /SENDBLUE_WEBHOOK_SECRET/
  );
});

test("Sendblue is registered when configured without requiring other adapters", () => {
  assert.equal(buildAdapters({}).has("sendblue"), false);
  assert.equal(buildAdapters(ENV).has("sendblue"), true);
});

test("Sendblue normalises inbound user messages and ignores callbacks", async () => {
  const t = transport();
  const payload = {
    content: "Hello from iMessage",
    is_outbound: false,
    status: "RECEIVED",
    message_type: "message",
    message_handle: "sb-message-1",
    from_number: "+14155550123",
    display_name: "Alex"
  };
  const messages = await t.parse(new Headers(), JSON.stringify(payload));

  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], {
    channel: "sendblue",
    externalId: "sendblue:+14155550123",
    replyTo: "+14155550123",
    roomId: "+14155550123",
    dedupeId: "sb-message-1",
    userId: "+14155550123",
    text: "Hello from iMessage",
    raw: payload
  });
  assert.deepEqual(
    await t.parse(
      new Headers(),
      JSON.stringify({ ...payload, is_outbound: true, status: "SENT", event_type: "outbound" })
    ),
    []
  );
  assert.deepEqual(
    await t.parse(new Headers(), JSON.stringify({ ...payload, message_type: "typing_indicator" })),
    []
  );
});

test("Sendblue sends split messages with the provider request shape", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const stub: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify({ message_handle: "provider-id" }), { status: 200 });
  };

  const debug = console.debug;
  console.debug = () => undefined;
  try {
    await transport(stub).send("+14155550123", "hello");
  } finally {
    console.debug = debug;
  }

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "https://api.sendblue.com/api/send-message");
  assert.equal(requests[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
    from_number: "+15125550100",
    number: "+14155550123",
    content: "hello"
  });
  const headers = new Headers(requests[0]?.init?.headers);
  assert.equal(headers.get("sb-api-key-id"), ENV.SENDBLUE_API_KEY);
  assert.equal(headers.get("sb-api-secret-key"), ENV.SENDBLUE_API_SECRET);
});

test("Sendblue waits through a 429 Retry-After window and retries", async () => {
  let calls = 0;
  const stub: typeof fetch = async () => {
    calls += 1;
    return calls === 1
      ? new Response("", { status: 429, headers: { "retry-after": "0" } })
      : new Response(JSON.stringify({ message_handle: "provider-id" }), { status: 200 });
  };
  const debug = console.debug;
  console.debug = () => undefined;
  try {
    await transport(stub).send("+14155550123", "hello");
  } finally {
    console.debug = debug;
  }
  assert.equal(calls, 2);
});
