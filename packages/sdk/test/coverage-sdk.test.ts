import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BludClient, BludError } from "@blud/sdk";

/**
 * Behaviour coverage for the client surface the shape tests do not reach:
 * account/connections/sharing/password methods, error-body mapping,
 * 429 retry-after handling, and SSE parsing edge cases. Everything is
 * hermetic: a local server on an ephemeral port or an injected fetch.
 */

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

type Handler = (req: RecordedRequest, res: ServerResponse) => void;

async function withServer(
  handler: Handler,
  run: (baseUrl: string, requests: RecordedRequest[]) => Promise<void>
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8")
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run("http://127.0.0.1:" + address.port, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function replyJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function sseClient(chunks: (string | Uint8Array)[], options: { status?: number } = {}): BludClient {
  const encoder = new TextEncoder();
  return new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
          }
          controller.close();
        }
      });
      return new Response(stream, {
        status: options.status ?? 200,
        headers: { "content-type": "text/event-stream" }
      });
    }
  });
}

async function collect(client: BludClient, sessionId = "s", text = "hi"): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of client.replies(sessionId, text)) events.push(event);
  return events;
}

/* ------------------------------------------------------------ constructor */

test("constructor rejects a blank baseUrl and trims slashes and the api key", async () => {
  assert.throws(() => new BludClient({ baseUrl: "   " }), /needs baseUrl/);
  assert.throws(() => new BludClient({ baseUrl: "" }), /needs baseUrl/);

  const seen: { url: string; auth: string | null }[] = [];
  const client = new BludClient({
    baseUrl: "https://runtime.test///",
    apiKey: "  padded-key  ",
    fetch: async (input, init) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return jsonResponse({ sessions: [] });
    }
  });
  await client.listSessions();
  assert.deepEqual(seen, [{ url: "https://runtime.test/v1/sessions", auth: "Bearer padded-key" }]);

  // A whitespace-only key is no key: no Authorization header at all.
  let auth: string | null = "unset";
  const anonymous = new BludClient({
    baseUrl: "https://runtime.test",
    apiKey: "   ",
    fetch: async (_input, init) => {
      auth = new Headers(init?.headers).get("authorization");
      return jsonResponse({ sessions: [] });
    }
  });
  await anonymous.listSessions();
  assert.equal(auth, null);
});

/* ------------------------------------------------------- local HTTP server */

test("session lifecycle over real HTTP: create with options, read, list, delete, skills", async () => {
  await withServer(
    (req, res) => {
      if (req.method === "POST" && req.url === "/v1/sessions") {
        return replyJson(res, 201, { session: { id: "sess/1 ?", channel: "web" } });
      }
      if (req.method === "GET" && req.url === "/v1/sessions/sess%2F1%20%3F") {
        return replyJson(res, 200, {
          session: {
            id: "sess/1 ?",
            channel: "web",
            externalId: "ext-9",
            skills: ["echo"],
            createdAt: "t0",
            updatedAt: "t1",
            messages: [{ role: "user", content: "hi" }]
          }
        });
      }
      if (req.method === "DELETE" && req.url === "/v1/sessions/sess%2F1%20%3F") {
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "GET" && req.url === "/v1/skills") {
        return replyJson(res, 200, { skills: [{ name: "echo", description: "Echo", loadWhen: "always" }] });
      }
      return replyJson(res, 404, { error: "no route " + req.method + " " + req.url });
    },
    async (baseUrl, requests) => {
      const client = new BludClient({ baseUrl, apiKey: "k" });
      const created = await client.createSession({ channel: "web", externalId: "ext-9", skills: ["echo"] });
      assert.deepEqual(created, { id: "sess/1 ?", channel: "web" });

      const session = await client.getSession("sess/1 ?");
      assert.equal(session.externalId, "ext-9");
      assert.deepEqual(session.messages, [{ role: "user", content: "hi" }]);

      assert.deepEqual(await client.listSkills(), [{ name: "echo", description: "Echo", loadWhen: "always" }]);
      await client.deleteSession("sess/1 ?");

      assert.deepEqual(
        requests.map((r) => r.method + " " + r.url),
        [
          "POST /v1/sessions",
          "GET /v1/sessions/sess%2F1%20%3F",
          "GET /v1/skills",
          "DELETE /v1/sessions/sess%2F1%20%3F"
        ]
      );
      assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
        channel: "web",
        externalId: "ext-9",
        skills: ["echo"]
      });
      // JSON content type only where a body is sent.
      assert.equal(requests[0]?.headers["content-type"], "application/json");
      assert.equal(requests[1]?.headers["content-type"], undefined);
      assert.equal(requests[3]?.headers["content-type"], undefined);
      for (const r of requests) assert.equal(r.headers.authorization, "Bearer k");
    }
  );
});

test("createSession omits absent optional fields and falls back to the requested channel", async () => {
  const bodies: string[] = [];
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async (_input, init) => {
      bodies.push(String(init?.body));
      // Runtime echoes only the id here: channel must come from the request.
      return jsonResponse({ session: { id: "only-id" } }, 201);
    }
  });
  assert.deepEqual(await client.createSession({ channel: "sms" }), { id: "only-id", channel: "sms" });
  assert.deepEqual(JSON.parse(bodies[0] ?? "{}"), { channel: "sms" });
  // Explicit empty skills list is a real choice and is sent.
  await client.createSession({ channel: "sms", skills: [] });
  assert.deepEqual(JSON.parse(bodies[1] ?? "{}"), { channel: "sms", skills: [] });
});

test("createSession without a returned id is an error, not a session with undefined id", async () => {
  for (const body of [{}, { session: {} }, { session: { channel: "web" } }, { session: null }]) {
    const client = new BludClient({
      baseUrl: "https://runtime.test",
      fetch: async () => jsonResponse(body, 201)
    });
    await assert.rejects(client.createSession({ channel: "web" }), /did not return a created session id/);
  }
});

test("startConversation yields the session before any reply byte, over real SSE", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/v1/sessions") return replyJson(res, 201, { session: { id: "conv-1", channel: "web" } });
      if (req.url === "/v1/sessions/conv-1/messages") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // Split one event across two writes, mid-line.
        res.write('event: delta\ndata: {"text":"hel');
        res.write('lo"}\n\nevent: delta\ndata: {"text":"hello world"}\n\n');
        res.end('event: done\ndata: {"ms":42}\n\n');
        return;
      }
      return replyJson(res, 404, { error: "no route" });
    },
    async (baseUrl, requests) => {
      const client = new BludClient({ baseUrl });
      const events: unknown[] = [];
      for await (const event of client.startConversation(
        { channel: "web", text: "first turn" },
        { idempotencyKey: "conv-key-1" }
      )) {
        events.push(event);
      }
      assert.deepEqual(events, [
        { type: "session", id: "conv-1", session: { id: "conv-1", channel: "web" } },
        { type: "delta", text: "hel" + "lo" },
        { type: "delta", text: "hello world" },
        { type: "done", ms: 42 }
      ]);
      assert.deepEqual(
        requests.map((r) => r.method + " " + r.url),
        ["POST /v1/sessions", "POST /v1/sessions/conv-1/messages"]
      );
      assert.equal(requests[1]?.headers["idempotency-key"], "conv-key-1");
      assert.equal(requests[1]?.headers.accept, "text/event-stream");
      assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { text: "first turn" });
    }
  );
});

test("startConversation surfaces a create failure before yielding anything", async () => {
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => jsonResponse({ code: "NO_CHANNEL", error: "unknown channel" }, 422)
  });
  const events: unknown[] = [];
  await assert.rejects(
    async () => {
      for await (const event of client.startConversation({ channel: "nope", text: "hi" })) events.push(event);
    },
    (error: unknown) => error instanceof BludError && error.status === 422 && error.code === "NO_CHANNEL"
  );
  assert.deepEqual(events, []);
});

test("startConversation keeps the session id visible when the stream then fails", async () => {
  let call = 0;
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => {
      call += 1;
      if (call === 1) return jsonResponse({ session: { id: "keep-me", channel: "web" } }, 201);
      return new Response('event: error\ndata: {"error":"model down"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    }
  });
  const events: unknown[] = [];
  await assert.rejects(
    async () => {
      for await (const event of client.startConversation({ channel: "web", text: "hi" })) events.push(event);
    },
    (error: unknown) => error instanceof BludError && error.message === "model down"
  );
  assert.deepEqual(events, [{ type: "session", id: "keep-me", session: { id: "keep-me", channel: "web" } }]);
});

test("sendMessage id resolution: messageId, then message.id, then last message event, then session id", async () => {
  const bodies: unknown[] = [
    { messageId: "top", message: { id: "nested" }, events: [{ type: "message", message: { id: "ev" } }] },
    { message: { id: "nested" }, events: [{ type: "message", message: { id: "ev" } }] },
    {
      events: [
        { type: "message", message: { id: "first" } },
        { type: "delta" },
        { type: "message", message: { id: "last" } },
        { type: "done" }
      ]
    },
    { events: [{ type: "message", message: {} }, { type: "done" }] },
    {}
  ];
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => jsonResponse(bodies.shift())
  });
  assert.equal(await client.sendMessage("sess", "a"), "top");
  assert.equal(await client.sendMessage("sess", "b"), "nested");
  assert.equal(await client.sendMessage("sess", "c"), "last");
  assert.equal(await client.sendMessage("sess", "d"), "sess");
  assert.equal(await client.sendMessage("sess", "e"), "sess");
});

test("connections: list, token connect, disconnect, device start and poll shapes", async () => {
  await withServer(
    (req, res) => {
      if (req.method === "GET" && req.url === "/v1/connections") {
        return replyJson(res, 200, {
          providers: [{ provider: "github", connected: true, login: "octo" }],
          githubClientId: "client-123"
        });
      }
      if (req.url === "/v1/connections/github/token") return replyJson(res, 200, { connected: true, login: "octo" });
      if (req.method === "DELETE" && req.url === "/v1/connections/github") return replyJson(res, 200, { ok: true });
      if (req.url === "/v1/connections/github/device/start") {
        return replyJson(res, 200, {
          flowId: "flow-1",
          userCode: "ABCD-1234",
          verificationUri: "https://github.com/login/device",
          expiresIn: 900,
          interval: 5
        });
      }
      if (req.url === "/v1/connections/github/device/poll") {
        return replyJson(res, 200, { state: "connected", login: "octo" });
      }
      return replyJson(res, 404, { error: "no route " + req.url });
    },
    async (baseUrl, requests) => {
      const client = new BludClient({ baseUrl, apiKey: "k" });
      assert.deepEqual(await client.listConnections(), {
        providers: [{ provider: "github", connected: true, login: "octo" }],
        githubClientId: "client-123"
      });
      assert.equal(await client.connectGitHubToken("ghp_secret"), "octo");
      await client.disconnectGitHub();
      assert.deepEqual(await client.startGitHubDevice(), {
        flowId: "flow-1",
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 5
      });
      assert.deepEqual(await client.pollGitHubDevice("flow-1"), { state: "connected", login: "octo" });

      assert.deepEqual(
        requests.map((r) => r.method + " " + r.url + " " + r.body),
        [
          "GET /v1/connections ",
          'POST /v1/connections/github/token {"token":"ghp_secret"}',
          "DELETE /v1/connections/github ",
          "POST /v1/connections/github/device/start {}",
          'POST /v1/connections/github/device/poll {"flowId":"flow-1"}'
        ]
      );
    }
  );
});

test("sharing and account methods coerce to strict booleans and pass deletedShares through", async () => {
  const responses: unknown[] = [
    { sharing: true, noticeRequired: false },
    { sharing: "yes", noticeRequired: 1 },
    { sharing: false, noticeRequired: true, deletedShares: 7 },
    { sharing: true, noticeRequired: false },
    { sharing: true },
    { sharing: 1 },
    { ok: true },
    {
      account: {
        id: "acct-1",
        email: "a@example.test",
        hasPassword: true,
        googleLinked: false,
        sharing: true,
        sharingNoticeRequired: false
      }
    },
    { ok: true }
  ];
  const seen: { method: string; url: string; body: string }[] = [];
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async (input, init) => {
      seen.push({ method: init?.method ?? "GET", url: String(input), body: String(init?.body ?? "") });
      return jsonResponse(responses.shift());
    }
  });

  assert.deepEqual(await client.getSharingState(), { sharing: true, noticeRequired: false });
  // Only literal true counts: a truthy non-boolean from the wire is not consent.
  assert.deepEqual(await client.getSharingState(), { sharing: false, noticeRequired: false });
  assert.deepEqual(await client.setSharingState(false), { sharing: false, noticeRequired: true, deletedShares: 7 });
  assert.deepEqual(await client.setSharingState(true), { sharing: true, noticeRequired: false });
  assert.equal(await client.getSharing(), true);
  assert.equal(await client.getSharing(), false);
  await client.dismissSharingNotice();
  assert.deepEqual(await client.getAccount(), {
    id: "acct-1",
    email: "a@example.test",
    hasPassword: true,
    googleLinked: false,
    sharing: true,
    sharingNoticeRequired: false
  });
  await client.logout();

  assert.deepEqual(seen, [
    { method: "GET", url: "https://runtime.test/v1/account/sharing", body: "" },
    { method: "GET", url: "https://runtime.test/v1/account/sharing", body: "" },
    { method: "PUT", url: "https://runtime.test/v1/account/sharing", body: '{"sharing":false}' },
    { method: "PUT", url: "https://runtime.test/v1/account/sharing", body: '{"sharing":true}' },
    { method: "GET", url: "https://runtime.test/v1/account/sharing", body: "" },
    { method: "GET", url: "https://runtime.test/v1/account/sharing", body: "" },
    { method: "POST", url: "https://runtime.test/v1/account/sharing/notice", body: "{}" },
    { method: "GET", url: "https://runtime.test/v1/auth/me", body: "" },
    { method: "POST", url: "https://runtime.test/v1/auth/logout", body: "{}" }
  ]);
});

test("setSharing returns the server's resulting state, not the requested one", async () => {
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => jsonResponse({ sharing: false, noticeRequired: false, deletedShares: 0 })
  });
  assert.equal(await client.setSharing(true), false);
});

test("password, account-session, export and delete-account request shapes", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/v1/account/sessions" && req.method === "GET") {
        return replyJson(res, 200, {
          sessions: [
            { id: "cur", createdAt: "t0", expiresAt: "t9", current: true },
            { id: "other/1", createdAt: "t1", expiresAt: "t9", current: false }
          ]
        });
      }
      if (req.url === "/v1/account/export") return replyJson(res, 200, { sessions: [], memories: ["m"] });
      return replyJson(res, 200, { ok: true });
    },
    async (baseUrl, requests) => {
      const client = new BludClient({ baseUrl });
      await client.requestPasswordReset("a@example.test");
      await client.confirmPasswordReset("a@example.test", "123456", "new-password");
      await client.changePassword("old-password", "newer-password");
      assert.deepEqual(await client.listAccountSessions(), [
        { id: "cur", createdAt: "t0", expiresAt: "t9", current: true },
        { id: "other/1", createdAt: "t1", expiresAt: "t9", current: false }
      ]);
      await client.revokeAccountSession("other/1");
      await client.revokeAllAccountSessions(true);
      await client.revokeAllAccountSessions(false);
      assert.deepEqual(await client.exportAccount(), { sessions: [], memories: ["m"] });
      await client.deleteAccount({ password: "pw" });
      await client.deleteAccount({ googleAccessToken: "ya29.token" });

      assert.deepEqual(
        requests.map((r) => r.method + " " + r.url + " " + r.body),
        [
          'POST /v1/auth/password-reset/request {"email":"a@example.test"}',
          'POST /v1/auth/password-reset/confirm {"email":"a@example.test","code":"123456","password":"new-password"}',
          'POST /v1/account/password {"currentPassword":"old-password","newPassword":"newer-password"}',
          "GET /v1/account/sessions ",
          "DELETE /v1/account/sessions/other%2F1 ",
          'POST /v1/account/sessions/revoke-all {"keepCurrent":true}',
          'POST /v1/account/sessions/revoke-all {"keepCurrent":false}',
          "GET /v1/account/export ",
          'DELETE /v1/account {"password":"pw","confirmation":"DELETE"}',
          'DELETE /v1/account {"googleAccessToken":"ya29.token","confirmation":"DELETE"}'
        ]
      );
    }
  );
});

/* ------------------------------------------------------------ error mapping */

test("error mapping: error_code/message, plain text, empty body, and non-object JSON", async () => {
  const cases: { response: () => Response; status: number; code: string; message: string; body: unknown }[] = [
    {
      response: () => jsonResponse({ error_code: "RATE", message: "too fast" }, 429),
      status: 429,
      code: "RATE",
      message: "too fast",
      body: { error_code: "RATE", message: "too fast" }
    },
    {
      // code wins over error_code; message wins over error.
      response: () => jsonResponse({ code: "A", error_code: "B", message: "m", error: "e" }, 400),
      status: 400,
      code: "A",
      message: "m",
      body: { code: "A", error_code: "B", message: "m", error: "e" }
    },
    {
      // Non-string fields are ignored, not stringified into the error.
      response: () => jsonResponse({ code: 42, error: { nested: true } }, 500),
      status: 500,
      code: "HTTP_500",
      message: "Blud request failed",
      body: { code: 42, error: { nested: true } }
    },
    {
      response: () => new Response("upstream exploded", { status: 502, statusText: "Bad Gateway" }),
      status: 502,
      code: "HTTP_502",
      message: "Bad Gateway",
      body: "upstream exploded"
    },
    {
      response: () => new Response("", { status: 503 }),
      status: 503,
      code: "HTTP_503",
      message: "Blud request failed",
      body: ""
    },
    {
      response: () => jsonResponse(["not", "an", "object"], 400),
      status: 400,
      code: "HTTP_400",
      message: "Blud request failed",
      body: ["not", "an", "object"]
    },
    {
      response: () => jsonResponse(null, 401),
      status: 401,
      code: "HTTP_401",
      message: "Blud request failed",
      body: null
    }
  ];
  for (const c of cases) {
    const client = new BludClient({
      baseUrl: "https://runtime.test",
      retries: 0,
      fetch: async () => c.response()
    });
    await assert.rejects(
      client.listSessions(),
      (error: unknown) => {
        assert.ok(error instanceof BludError);
        assert.equal(error.name, "BludError");
        assert.equal(error.status, c.status);
        assert.equal(error.code, c.code);
        assert.equal(error.message, c.message);
        assert.deepEqual(error.body, c.body);
        return true;
      },
      "case " + c.status + "/" + c.code
    );
  }
});

test("a network failure propagates unwrapped instead of becoming a BludError", async () => {
  const failure = new TypeError("fetch failed");
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => {
      throw failure;
    }
  });
  await assert.rejects(client.listSessions(), (error: unknown) => error === failure);
});

test("a non-streaming request times out against a stalled server", async () => {
  await withServer(
    (_req, res) => {
      const timer = setTimeout(() => replyJson(res, 200, { sessions: [] }), 400);
      timer.unref();
      res.on("close", () => clearTimeout(timer));
    },
    async (baseUrl) => {
      const client = new BludClient({ baseUrl, timeoutMs: 40 });
      await assert.rejects(client.listSessions(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(!(error instanceof BludError), "timeout is not an HTTP error");
        return true;
      });
    }
  );
});

/* ------------------------------------------------------------------- 429s */

test("429 then success: retry-after seconds, HTTP-date in the past, and retries=0", async () => {
  // Seconds form (0 = retry immediately).
  let calls = 0;
  const seconds = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: "busy" }, 429, { "retry-after": "0" })
        : jsonResponse({ sessions: [] });
    }
  });
  assert.deepEqual(await seconds.listSessions(), []);
  assert.equal(calls, 2);

  // HTTP-date form already in the past clamps to no wait.
  calls = 0;
  const dated = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: "busy" }, 429, { "retry-after": new Date(Date.now() - 60_000).toUTCString() })
        : jsonResponse({ sessions: [] });
    }
  });
  assert.deepEqual(await dated.listSessions(), []);
  assert.equal(calls, 2);

  // retries: 0 means the first 429 is the answer.
  calls = 0;
  const none = new BludClient({
    baseUrl: "https://runtime.test",
    retries: 0,
    fetch: async () => {
      calls += 1;
      return jsonResponse({ error: "busy" }, 429, { "retry-after": "0" });
    }
  });
  await assert.rejects(none.listSessions(), (e: unknown) => e instanceof BludError && e.status === 429);
  assert.equal(calls, 1);

  // Non-429 errors are never retried.
  calls = 0;
  const serverError = new BludClient({
    baseUrl: "https://runtime.test",
    retries: 3,
    fetch: async () => {
      calls += 1;
      return jsonResponse({ error: "boom" }, 500);
    }
  });
  await assert.rejects(serverError.listSessions(), (e: unknown) => e instanceof BludError && e.status === 500);
  assert.equal(calls, 1);
});

test("429 with a missing or unparseable retry-after waits the default second, then succeeds", async () => {
  for (const headers of [{}, { "retry-after": "soon-ish" }] as Record<string, string>[]) {
    let calls = 0;
    const client = new BludClient({
      baseUrl: "https://runtime.test",
      fetch: async () => {
        calls += 1;
        return calls === 1 ? jsonResponse({ error: "busy" }, 429, headers) : jsonResponse({ sessions: [] });
      }
    });
    const started = Date.now();
    assert.deepEqual(await client.listSessions(), []);
    assert.equal(calls, 2);
    assert.ok(Date.now() - started >= 900, "default retry wait is about a second");
  }
});

test("replies retries a 429 before the stream starts, reusing the idempotency key", async () => {
  const keys: (string | null)[] = [];
  let calls = 0;
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async (_input, init) => {
      keys.push(new Headers(init?.headers).get("idempotency-key"));
      calls += 1;
      if (calls === 1) return jsonResponse({ error: "busy" }, 429, { "retry-after": "0" });
      return new Response('event: delta\ndata: {"text":"after wait"}\n\nevent: done\ndata: {}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    }
  });
  assert.deepEqual(await collect(client), [{ type: "delta", text: "after wait" }, { type: "done" }]);
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[1], keys[0]);
});

/* -------------------------------------------------------------- SSE parsing */

test("SSE parsing: CRLF, heartbeats, unknown events/fields, multi-line data", async () => {
  const client = sseClient([
    ": heartbeat\r\n\r\n",
    "event: delta\r\ndata: {\"text\":\r\ndata: \"joined\"}\r\n\r\n",
    "event: progress\ndata: {\"pct\":50}\n\n",
    "retry: 1000\nid: 7\nevent: delta\ndata: {\"text\":\"second\"}\n\n",
    "event: done\ndata: {}\n\n"
  ]);
  assert.deepEqual(await collect(client), [
    { type: "delta", text: "joined" },
    { type: "delta", text: "second" },
    { type: "done" }
  ]);
});

test("SSE parsing: plain-string delta, malformed payloads ignored, done without ms", async () => {
  const client = sseClient([
    "event: delta\ndata: plain text answer\n\n",
    'event: delta\ndata: {"text":123}\n\n',
    "event: delta\ndata: [1,2]\n\n",
    'event: message\ndata: {"message":{"role":"tool","content":"tool out"}}\n\n',
    'event: message\ndata: {"message":{"role":"assistant","content":42}}\n\n',
    'event: message\ndata: not json\n\n',
    'event: done\ndata: {"ms":"fast"}\n\n'
  ]);
  assert.deepEqual(await collect(client), [{ type: "delta", text: "plain text answer" }, { type: "done" }]);
});

test("SSE parsing: final event without trailing blank line or newline is still delivered", async () => {
  assert.deepEqual(await collect(sseClient(['event: delta\ndata: {"text":"tail"}'])), [
    { type: "delta", text: "tail" }
  ]);
  assert.deepEqual(await collect(sseClient(['event: done\ndata: {"ms":3}\n'])), [{ type: "done", ms: 3 }]);
  // A stream that ends after an unknown event yields nothing, not a crash.
  assert.deepEqual(await collect(sseClient(["event: progress\n"])), []);
  assert.deepEqual(await collect(sseClient([""])), []);
});

test("SSE parsing: a field line without a colon and data without a space after the colon", async () => {
  const client = sseClient(["garbage-line\nevent:delta\ndata:{\"text\":\"tight\"}\n\n"]);
  assert.deepEqual(await collect(client), [{ type: "delta", text: "tight" }]);
});

test("SSE parsing: multi-byte characters split across chunks survive", async () => {
  const bytes = new TextEncoder().encode('event: delta\ndata: {"text":"héllo 🌍"}\n\nevent: done\ndata: {}\n\n');
  // Cut inside the 4-byte emoji sequence.
  const cut = bytes.indexOf(0xf0) + 2;
  assert.ok(cut > 2);
  const client = sseClient([bytes.subarray(0, cut), bytes.subarray(cut)]);
  assert.deepEqual(await collect(client), [{ type: "delta", text: "héllo 🌍" }, { type: "done" }]);
});

test("SSE error events: message field, plain text, and empty payloads", async () => {
  const cases: { chunk: string; message: string }[] = [
    { chunk: 'event: error\ndata: {"message":"from message"}\n\n', message: "from message" },
    { chunk: 'event: error\ndata: {"error":"","message":"fallback"}\n\n', message: "fallback" },
    { chunk: "event: error\ndata: plain failure\n\n", message: "plain failure" },
    { chunk: "event: error\ndata: {}\n\n", message: "stream error" },
    { chunk: "event: error\n\n", message: "stream error" }
  ];
  for (const c of cases) {
    await assert.rejects(
      collect(sseClient([c.chunk])),
      (error: unknown) =>
        error instanceof BludError &&
        error.status === 502 &&
        error.code === "stream_error" &&
        error.message === c.message,
      c.chunk
    );
  }
});

test("replies maps a non-2xx response to BludError before streaming", async () => {
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => jsonResponse({ code: "NO_SESSION", error: "no such session" }, 404)
  });
  await assert.rejects(
    collect(client, "missing"),
    (error: unknown) => error instanceof BludError && error.status === 404 && error.code === "NO_SESSION"
  );
});

test("replies rejects a 200 response with no body instead of yielding an empty answer", async () => {
  const client = new BludClient({
    baseUrl: "https://runtime.test",
    fetch: async () => new Response(null, { status: 200 })
  });
  await assert.rejects(collect(client), /did not return a streaming response body/);
});

test("timeoutMs 0 disables the timeout instead of aborting instantly; data-less SSE delta ignored", async () => {
  await withServer(
    (req, res) => {
      if (req.url.includes("/messages")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('event: delta\n\nevent: delta\ndata: {"text":"answer"}\n\nevent: done\ndata: {}\n\n');
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sessions: [] }));
      }, 50);
    },
    async (baseUrl) => {
      const client = new BludClient({ baseUrl, apiKey: "k", timeoutMs: 0 });
      assert.deepEqual(await client.listSessions(), []);
      const events = [];
      for await (const event of client.replies("s1", "hi")) events.push(event);
      assert.deepEqual(
        events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text),
        ["answer"]
      );
    }
  );
});
