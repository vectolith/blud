import test from "node:test";
import assert from "node:assert/strict";
import { BludClient, BludError } from "@blud/sdk";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...Object.fromEntries(new Headers(headers).entries()) }
  });
}

test("SDK methods use the runtime request shapes", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const responses = [
    jsonResponse({ session: { id: "runtime-session", channel: "sms" } }, 201),
    jsonResponse({ events: [] }),
    jsonResponse({ messageId: "stored-message-id" }),
    jsonResponse({ sessions: [{ id: "runtime-session", channel: "sms", updatedAt: "now", messages: 2 }] }),
    jsonResponse({
      session: {
        id: "runtime-session",
        channel: "sms",
        skills: [],
        createdAt: "then",
        updatedAt: "now",
        messages: []
      }
    }),
    jsonResponse({ skills: [{ name: "echo", description: "Echo", loadWhen: "always" }] })
  ];
  const stub: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    const response = responses.shift();
    assert.ok(response);
    return response;
  };
  const client = new BludClient({ baseUrl: "https://runtime.test/", apiKey: "test-key", fetch: stub });

  assert.equal(await client.send({ channel: "sms", text: "hello" }), "runtime-session");
  assert.equal(await client.sendMessage("runtime-session", "again"), "stored-message-id");
  assert.deepEqual(await client.listSessions(), [
    { id: "runtime-session", channel: "sms", updatedAt: "now", messages: 2 }
  ]);
  assert.equal((await client.getSession("runtime-session")).id, "runtime-session");
  assert.deepEqual(await client.listSkills(), [{ name: "echo", description: "Echo", loadWhen: "always" }]);

  assert.deepEqual(
    requests.map(({ url, init }) => ({
      url,
      method: init?.method,
      body: init?.body
    })),
    [
      { url: "https://runtime.test/v1/sessions", method: "POST", body: JSON.stringify({ channel: "sms" }) },
      {
        url: "https://runtime.test/v1/sessions/runtime-session/messages",
        method: "POST",
        body: JSON.stringify({ text: "hello" })
      },
      {
        url: "https://runtime.test/v1/sessions/runtime-session/messages",
        method: "POST",
        body: JSON.stringify({ text: "again" })
      },
      { url: "https://runtime.test/v1/sessions", method: undefined, body: undefined },
      { url: "https://runtime.test/v1/sessions/runtime-session", method: undefined, body: undefined },
      { url: "https://runtime.test/v1/skills", method: undefined, body: undefined }
    ]
  );
  for (const request of requests) {
    assert.equal(new Headers(request.init?.headers).get("authorization"), "Bearer test-key");
  }
});

test("SDK maps non-2xx responses to BludError", async () => {
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    apiKey: "test-key",
    fetch: async () => jsonResponse({ code: "BAD_INPUT", error: "text is required" }, 400)
  });

  await assert.rejects(
    () => client.listSessions(),
    (error: unknown) =>
      error instanceof BludError &&
      error.status === 400 &&
      error.code === "BAD_INPUT" &&
      error.message === "text is required" &&
      JSON.stringify(error.body) === JSON.stringify({ code: "BAD_INPUT", error: "text is required" })
  );
});

test("SDK retries 429 only up to the configured bound", async () => {
  let calls = 0;
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    apiKey: "test-key",
    retries: 2,
    fetch: async () => {
      calls += 1;
      return jsonResponse({ error: "slow down" }, 429, { "retry-after": "0" });
    }
  });

  await assert.rejects(() => client.listSessions(), (error: unknown) => error instanceof BludError && error.status === 429);
  assert.equal(calls, 3);
});

test("SDK replies yields three incremental deltas and a terminal done event", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: delta\ndata: {"type":"delta","text":"one"}\n\n'));
      controller.enqueue(encoder.encode('event: delta\ndata: {"type":"delta","text":"two"}\n\n'));
      controller.enqueue(encoder.encode('event: delta\ndata: {"type":"delta","text":"three"}\n\n'));
      controller.enqueue(encoder.encode('event: done\ndata: {"ms":12}\n\n'));
      controller.close();
    }
  });
  let request: { url?: string; init?: RequestInit } = {};
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    apiKey: "test-key",
    fetch: async (input, init) => {
      request = { url: String(input), init };
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
  });

  const events = [];
  for await (const event of client.replies("session-1", "question")) events.push(event);

  assert.deepEqual(events, [
    { type: "delta", text: "one" },
    { type: "delta", text: "two" },
    { type: "delta", text: "three" },
    { type: "done", ms: 12 }
  ]);
  assert.equal(request.url, "https://runtime.test/v1/sessions/session-1/messages");
  assert.equal(request.init?.method, "POST");
  assert.equal(new Headers(request.init?.headers).get("accept"), "text/event-stream");
      assert.equal(request.init?.body, JSON.stringify({ text: "question" }));
    });

    test("SDK replies turns a finished assistant message into a delta", async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('event: message\ndata: {"type":"message","sessionId":"s","message":{"role":"user","content":"hi"}}\n\n')
          );
          controller.enqueue(
            encoder.encode('event: message\ndata: {"type":"message","sessionId":"s","message":{"role":"assistant","content":"hello"}}\n\n')
          );
          controller.enqueue(encoder.encode('event: done\ndata: {"ms":5}\n\n'));
          controller.close();
        }
      });
      const client = new BludClient({
        baseUrl: "https://runtime.test",
        apiKey: "test-key",
        fetch: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      });

      const events = [];
      for await (const event of client.replies("s", "hi")) events.push(event);

      assert.deepEqual(events, [
        { type: "delta", text: "hello" },
        { type: "done", ms: 5 }
      ]);
    });

    test("SDK omits the Authorization header when no apiKey is given", async () => {
  let headers: Headers | undefined;
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async (_input, init) => {
      headers = new Headers(init?.headers);
      return jsonResponse({ sessions: [] });
    }
  });

  assert.deepEqual(await client.listSessions(), []);
  assert.equal(headers?.get("authorization"), null);
});
