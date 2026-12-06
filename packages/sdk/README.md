# @blud/sdk

Typed, dependency-light HTTP and SSE client for a running Blud runtime.

```sh
npm install @blud/sdk
```

Requires Node.js 22 or newer. The only Blud package dependency is
`@blud/transport`; the SDK has no third-party runtime dependencies.

```ts
import { BludClient } from "@blud/sdk";

const client = new BludClient({
  baseUrl: process.env.BLUD_URL!,
  apiKey: process.env.BLUD_API_KEY!
});

const sendId = await client.send({ channel: "api", text: "Hello" });
const sessions = await client.listSessions();
const session = await client.getSession(sessions[0].id);
const skills = await client.listSkills();

for await (const event of client.replies(session.id, "Summarize this session")) {
  if (event.type === "delta") process.stdout.write(event.text);
  if (event.type === "done") process.stdout.write("\n");
}
```

`send()` creates a runtime session and sends its first message.
`sendMessage(sessionId, text)` sends a message to an existing session. Both
return a runtime-provided message id when available. The current runtime API
does not expose per-message ids, so it returns the session id as the handle.

Non-2xx responses throw `BludError` with `status`, `code`, `message`, and
`body`. Requests have a configurable timeout (`timeoutMs`, 30 seconds by
default); HTTP 429 responses honor `Retry-After` and are retried up to the
configured `retries` count (2 by default).

The licensing terms are in `LICENSE`.
