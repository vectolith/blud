# Transports (@blud/transports)

Two Slack adapters behind one Transport interface, matching the production app
A0CMCSRM3BR (bot user "blud", private channel C0CFWLMSP9V) and its native
route /api/slack/events plus socket-mode worker.

Every adapter here imports @blud/transport and nothing else in the workspace.
That is enforced by .dependency-cruiser.cjs (rule transports-may-not-import-core),
which runs in CI with npm run depcruise.

## Environment

| Variable | Used by | What it is |
|---|---|---|
| SLACK_BOT_TOKEN | both | xoxb- token for chat.postMessage (auth.test validates it) |
| SLACK_SIGNING_SECRET | Events API | HMAC key for x-slack-signature; 5-minute replay window |
| SLACK_APP_TOKEN | Socket Mode | xapp- token for apps.connections.open |
| SENDBLUE_API_KEY | Sendblue | API key id for outbound messages |
| SENDBLUE_API_SECRET | Sendblue | API secret for outbound messages |
| SENDBLUE_FROM_NUMBER | Sendblue | Registered Sendblue phone number |
| SENDBLUE_WEBHOOK_SECRET | Sendblue | Constant-time checked against x-sendblue-secret |

Optional: SLACK_BOT_USER_ID drops anything the bot authored, so the bot cannot
answer itself in a loop.

## Events API adapter

    const slack = new SlackEventsTransport({ botToken, signingSecret, botUserId });

- verify() checks x-slack-request-timestamp is within 300s and recomputes
  v0:<ts>:<body> with HMAC-SHA256, compared in constant time.
- url_verification is answered through handshake() -> { challenge }.
- parse() returns quickly so the route can 200 first and process after.
- Dedupe by event_id: Slack retries, the second delivery returns [].
- Handles app_mention and message with channel_type "im"; drops bot_id and
  every message subtype.

## Socket Mode adapter

    const socket = new SlackSocketTransport({ appToken, botToken, signingSecret, botUserId });
    await socket.open();          // apps.connections.open, then WSS
    socket.drain();               // pull normalised messages

Envelopes are acked before any work (inside Slack's 3s budget), then decoded
with the same accept() as the Events API adapter, so dedupe and filtering are
identical. Close triggers a reconnect with exponential backoff, capped at 30s.

## Sendblue iMessage adapter

    const sendblue = new SendblueTransport();

- Requires SENDBLUE_API_KEY, SENDBLUE_API_SECRET, SENDBLUE_FROM_NUMBER, and
  SENDBLUE_WEBHOOK_SECRET at construction.
- verify() constant-time compares the x-sendblue-secret header with the
  configured webhook secret.
- parse() accepts inbound received messages only, maps the sender's phone
  number to the channel and reply target, retains the provider payload (including
  any display name) in raw, and ignores attachments.
- send() reuses SlackDelivery's message splitter and waits through Sendblue
  rate-limit windows before retrying.

## Tests

packages/transports/test/slack.test.ts covers the challenge handshake, a bad
signature, a replayed timestamp, a duplicate event_id, a self-authored message,
and an app_mention that answers through a fake skill end to end.
