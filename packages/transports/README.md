# @blud/transports

Webhook and messaging adapters for the Blud runtime. The package depends only
on `@blud/transport` within the Blud workspace.

```sh
npm install @blud/transports
```

## Sendblue iMessage

Set these environment variables before constructing `SendblueTransport`:

| Variable | Purpose |
|---|---|
| `SENDBLUE_API_KEY` | Sendblue API key id |
| `SENDBLUE_API_SECRET` | Sendblue API secret |
| `SENDBLUE_FROM_NUMBER` | Registered Sendblue phone number |
| `SENDBLUE_WEBHOOK_SECRET` | Secret used to verify inbound webhooks |

```ts
import { SendblueTransport } from "@blud/transports";

const sendblue = new SendblueTransport();
await sendblue.verify(headers, rawBody, requestUrl);
const messages = await sendblue.parse(headers, rawBody);
await sendblue.send(messages[0].replyTo, "Hello!");
```

`SendblueTransport` accepts an injected `fetch` implementation for tests.
Inbound payloads are preserved in `InboundMessage.raw`; attachments are ignored.

Slack and Telegram adapters are also exported. See `TRANSPORTS.md` for their
configuration and transport details. Requires Node.js 22 or newer.
