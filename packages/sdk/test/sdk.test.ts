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

/* ------------------------------------------------------------ Batch 3 */

function sseResponse(chunks: string[], onCancel?: () => void): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel() {
      onCancel?.();
    }
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("SDK replies surfaces a mid-stream error event as BludError", async () => {
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () =>
      sseResponse([
        'event: delta\ndata: {"text":"partial"}\n\n',
        'event: error\ndata: {"error":"model exploded"}\n\n'
      ])
  });
  const events: unknown[] = [];
  await assert.rejects(
    async () => {
      for await (const event of client.replies("s", "hi")) events.push(event);
    },
    (error: unknown) =>
      error instanceof BludError && error.code === "stream_error" && error.message === "model exploded"
  );
  assert.deepEqual(events, [{ type: "delta", text: "partial" }]);
});

test("SDK surfaces classified error code/action/retryable from stream and HTTP", async () => {
  const streamed = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () =>
      sseResponse([
        'event: error\ndata: {"type":"error","message":"Your GitHub connection has expired — reconnect it in Settings to continue.","code":"github_reconnect","action":"reconnect_github","retryable":false}\n\n'
      ])
  });
  await assert.rejects(
    async () => {
      for await (const _event of streamed.replies("s", "hi")) { /* drain */ }
    },
    (error: unknown) =>
      error instanceof BludError &&
      error.code === "github_reconnect" &&
      error.action === "reconnect_github" &&
      error.retryable === false &&
      !/401|Bad credentials/.test(error.message)
  );

  const http = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () =>
      jsonResponse(
        {
          error: "GitHub rejected that token",
          code: "github_token_rejected",
          action: "reconnect_github",
          retryable: false
        },
        400
      )
  });
  await assert.rejects(
    () => http.connectGitHubToken("dead"),
    (error: unknown) =>
      error instanceof BludError &&
      error.code === "github_token_rejected" &&
      error.action === "reconnect_github" &&
      error.retryable === false
  );
});

test("SDK replies timeout is idle, not total", async () => {
  const encoder = new TextEncoder();
  // Chunks every 30ms, total ~150ms, idle timeout 90ms: must complete.
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < 4; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        controller.enqueue(encoder.encode('event: delta\ndata: {"text":"' + i + '"}\n\n'));
      }
      controller.enqueue(encoder.encode('event: done\ndata: {"ms":150}\n\n'));
      controller.close();
    }
  });
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    timeoutMs: 90,
    fetch: async () => new Response(stream, { status: 200 })
  });
  const events = [];
  for await (const event of client.replies("s", "hi")) events.push(event);
  assert.equal(events.length, 5);
  assert.deepEqual(events.at(-1), { type: "done", ms: 150 });
});

test("SDK replies aborts a stalled stream after the idle timeout", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: delta\ndata: {"text":"one"}\n\n'));
      // then silence: never enqueue, never close
    }
  });
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    timeoutMs: 60,
    fetch: async (_input, init) => {
      // Honour the abort signal like real fetch: error the body on abort.
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const reader = stream.getReader();
            signal?.addEventListener("abort", () => {
              controller.error(signal.reason ?? new Error("aborted"));
            });
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          }
        }),
        { status: 200 }
      );
    }
  });
  await assert.rejects(async () => {
    for await (const event of client.replies("s", "hi")) void event;
  });
});

test("SDK abandoning replies() cancels the request", async () => {
  let cancelled = false;
  let signal: AbortSignal | undefined;
  const encoder = new TextEncoder();
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async (_input, init) => {
      signal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: delta\ndata: {"text":"one"}\n\n'));
        },
        cancel() {
          cancelled = true;
        }
      });
      return new Response(stream, { status: 200 });
    }
  });
  for await (const event of client.replies("s", "hi")) {
    assert.deepEqual(event, { type: "delta", text: "one" });
    break;
  }
  assert.equal(cancelled, true);
  assert.equal(signal?.aborted, true);
});

test("SDK sends an idempotency key, reused across 429 retries", async () => {
  const keys: (string | null)[] = [];
  let attempts = 0;
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async (_input, init) => {
      keys.push(new Headers(init?.headers).get("idempotency-key"));
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: "busy" }), {
          status: 429,
          headers: { "retry-after": "0" }
        });
      }
      return jsonResponse({ events: [] });
    }
  });
  await client.sendMessage("s", "hi");
  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[0].length >= 32);
  assert.equal(keys[1], keys[0]);

  // Caller-supplied key is honoured verbatim.
  keys.length = 0;
  attempts = 1;
  await client.sendMessage("s", "hi again", { idempotencyKey: "my-key-123" });
  assert.deepEqual(keys, ["my-key-123"]);
});
