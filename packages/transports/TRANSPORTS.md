# Transports (@blud/transports)

Channel adapters behind one `Transport` interface. Slack has two shapes —
Events API (`/api/slack/events`, `/slack/events`, `/v1/webhooks/slack`) and
Socket Mode — sharing one normaliser (`slack-shared.ts`) so triggering and
addressing are identical. The other adapters live in `adapters.ts`
(Discord, Google Chat, Teams, WhatsApp, Twilio, Linear) plus
`telegram.ts`, `sendblue.ts`, `imessage.ts` (BlueBubbles) and
`dev-http.ts` (tests only, never registered).

Every adapter here imports @blud/transport and nothing else in the workspace.
That is enforced by .dependency-cruiser.cjs (rule transports-may-not-import-core),
which runs in CI with npm run depcruise.

Adapters register only when fully configured (`buildAdapters`); an
unconfigured channel has no adapter and its webhook 404s. `parse()` is
pure — dedupe is the runtime's job, keyed on `InboundMessage.dedupeId`
(provider message id) — so a delivery answered 429 (busy) parses to the
same message on the provider's retry. `replyTo` is the room/conversation
handle, `threadId` the thread inside it; `send(replyTo, text, threadId)`.

## Environment

| Variable | Used by | What it is |
|---|---|---|
| SLACK_BOT_TOKEN | Slack both | xoxb- token for chat.postMessage |
| SLACK_SIGNING_SECRET | Slack Events API | HMAC key for x-slack-signature; 5-minute replay window |
| SLACK_APP_TOKEN | Slack Socket Mode | xapp- token for apps.connections.open |
| SLACK_BOT_USER_ID | Slack both (optional) | Drops anything the bot authored; strips the summoning mention |
| DISCORD_PUBLIC_KEY / DISCORD_BOT_TOKEN | Discord | Ed25519 interaction verification / fallback sends |
| GOOGLE_CHAT_SERVICE_ACCOUNT_JSON / GOOGLE_CHAT_AUDIENCE | Google Chat | Service account for replies; audience the bearer JWT must carry (both required) |
| TEAMS_APP_ID / TEAMS_APP_PASSWORD | Teams | Bot Framework app; JWT audience is the app id |
| WHATSAPP_APP_SECRET / WHATSAPP_TOKEN / WHATSAPP_PHONE_ID | WhatsApp | Cloud API signature + sends |
| WHATSAPP_VERIFY_TOKEN | WhatsApp | Meta GET hub.challenge handshake (fails closed unset) |
| TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM | Twilio | SMS; signature covers the public URL (BLUD_PUBLIC_URL / BLUD_TRUST_PROXY) |
| LINEAR_WEBHOOK_SECRET / LINEAR_API_KEY | Linear | HMAC verification / comment replies |
| TELEGRAM_BOT_TOKEN / TELEGRAM_WEBHOOK_SECRET | Telegram | Bot API; secret_token header verification (both required) |
| SENDBLUE_API_KEY / SENDBLUE_API_SECRET / SENDBLUE_FROM_NUMBER / SENDBLUE_WEBHOOK_SECRET | Sendblue | Hosted iMessage |
| BLUEBUBBLES_SERVER_URL / BLUEBUBBLES_PASSWORD | iMessage | Self-hosted BlueBubbles on a Mac |

## Slack

Triggering: in a channel only `app_mention` runs a turn, answered in a
thread under the mention, session bound to that thread. DMs
(`message` with channel_type `im`) always run a turn, session bound to
the DM channel, answered top-level unless written in a DM thread. Bots
and message subtypes are dropped. Replies chunk via SlackDelivery
(per-channel queues, broadcast mentions escaped, rate-limit waits).

Events API: verify() checks the timestamp window and v0 HMAC in constant
time; url_verification is answered through handshake(). The runtime acks
before processing and dedupes on `event_id`.

Socket Mode: envelopes are acked before any work, then decoded with the
same accept() as Events. Connection management is a reconnect loop:
connections.open failures and dropped sockets retry forever with
exponential backoff + jitter (30s cap) until close(). `health()` reports
state for /healthz; `start()` never blocks startup on Slack.

## Discord

Slash-command interactions, Ed25519-verified with a 5-minute timestamp
window. ack() answers type 5 (deferred) immediately with
`process: true`; send() edits the original interaction response with the
first 2000-char chunk and posts followups for the rest, always with
`allowed_mentions: {parse: []}`.

## Other adapters

- Google Chat: bearer JWT verified against Google certs, issuer
  `chat@system.gserviceaccount.com`, audience required (registration
  fails closed without GOOGLE_CHAT_AUDIENCE), exp mandatory.
- Teams: Bot Framework JWT verified against
  `https://login.botframework.com/v1/.well-known/keys` (JWKS n/e via
  Node JWK import), audience = TEAMS_APP_ID, exp mandatory, nbf checked.
- WhatsApp: HMAC-SHA256 body signature; GET handshake in the runtime;
  replies chunk at 4096.
- Twilio: form-urlencoded in, HMAC-SHA1 over public URL + sorted params.
- Linear: HMAC-SHA256; only Issue/Comment create+update trigger;
  GraphQL `errors[]` / `success: false` are send failures.
- Telegram: secret-token header (fail closed without it); chunk 4096.
- Sendblue: constant-time webhook secret; inbound received messages
  only; attachments ignored; rate-limit waits on send.
- iMessage (BlueBubbles): webhook password in URL/header; tapbacks,
  edits and own messages dropped; replies keyed by chat GUID.

## Tests

packages/transports/test/ covers signature verification, addressing,
dedupe ids, chunking, the socket reconnect loop and JWT verification
with fake fetch/fixtures — no external network.
