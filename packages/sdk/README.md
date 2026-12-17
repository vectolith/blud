# @blud/sdk

Typed, dependency-light HTTP and SSE client for a running Blud runtime.

```sh
npm install @blud/sdk
```

Requires Node.js 26 or newer. The only Blud package dependency is
`@blud/transport`; the SDK has no third-party runtime dependencies.

```ts
import { BludClient } from "@blud/sdk";

const client = new BludClient({
  baseUrl: process.env.BLUD_URL!,
  apiKey: process.env.BLUD_API_KEY!
});

// A new conversation: the first message streams too.
let sessionId = "";
for await (const event of client.startConversation({ channel: "api", text: "Hello" })) {
  if (event.type === "session") sessionId = event.id;
  if (event.type === "delta") process.stdout.write(event.text);
  if (event.type === "done") process.stdout.write("\n");
}

// A later turn in the same conversation.
for await (const event of client.replies(sessionId, "Summarize this session")) {
  if (event.type === "delta") process.stdout.write(event.text);
  if (event.type === "done") process.stdout.write("\n");
}
```

`startConversation(input)` creates the session and reads its first reply stream
in one call. It yields `{ type: "session", id, session }` once, before any reply
byte, then the same `delta` and `done` events `replies()` yields, so the caller
learns the session id before the runtime has said anything and keeps talking
through `replies(sessionId, text)`.

`createSession({ channel })` creates an empty session and returns `{ id,
channel }` — what the runtime's `POST /v1/sessions` answers. `getSession(id)`
is what fills in skills, timestamps and messages.

`send()` creates a runtime session and sends its first message without
streaming. `sendMessage(sessionId, text)` sends a message to an existing session.
Both return a runtime-provided message id when available. The current runtime API
does not expose per-message ids, so it returns the session id as the handle.

Non-2xx responses throw `BludError` with `status`, `code`, `message`, and
`body`. Requests have a configurable timeout (`timeoutMs`, 30 seconds by
default); for streaming `replies()` it is an idle timeout that resets on
every chunk, a mid-stream `error` event throws `BludError`
(`code: "stream_error"`), and abandoning the generator cancels the
request. HTTP 429 responses honor `Retry-After` and are retried up to the
configured `retries` count (2 by default). Message sends carry an
`Idempotency-Key` (generated per logical send, reused across retries;
pass `{ idempotencyKey }` to make a manual retry safe) — the runtime
replays the stored response instead of running the turn twice.

The licensing terms are in `LICENSE`.
