<div align="center">
  <img src="../assets/branding/mascot.png" alt="blud" width="128" />
</div>

# blud — developer documentation

Headless agent runtime. Seven npm workspaces, one process, no platform
framework underneath it.

The loop, the store, the model client, the scheduler, the HTTP/SSE server, and
channel adapters are implemented in the packages below.

## Layout

```
packages/
  transport/    types only: Transport, InboundMessage, ChannelDefinition.
  transports/   adapters: Slack (Events API + Socket Mode), Discord, Google Chat,
                Microsoft Teams, WhatsApp, Twilio, Telegram, Linear, Sendblue, dev HTTP.
  sdk/          typed HTTP and SSE client for the runtime API.
  skills/       lazy skill registry; markdown skill dirs -> typed functions.
  computer/     workspace tools + sandboxed code execution (child process, JSON wire protocol).
  core/         the agent loop, tool runtime, session store, scheduler.
      runtime/      composition root: HTTP/SSE server, socket worker, scheduler.
```

Dependency direction is one-way and enforced in CI by dependency-cruiser:

```
transports -> transport          (adapters never import core)
skills     -> transport
computer   -> transport
core       -> transport, skills, computer
runtime    -> everything
```

`@blud/transports` is not allowed to import `@blud/core`. An adapter
receives a handler and calls it; it never knows what is behind the handler.
That is what keeps a second transport cheap.

## Run it

```
cp .env.example .env      # configure model provider, API key, and channels
npm install
npm run build
npm test

npm start                 # HTTP/SSE server on :8080 (override with BLUD_PORT)
npm run start:check       # verify Slack tokens
```

Key HTTP endpoints on the runtime server. Two principals: the operator
(`BLUD_API_KEY` via `x-blud-key` or bearer, only when set — an empty key
authorizes no one) and signed-in accounts (session-token bearer). Sessions,
memories, jobs and workspaces are scoped to the owning account;
operator/legacy/channel sessions are operator-only, and another account's
session answers 404, not 403.

- `GET /healthz` — health and store status (public)
- `POST /v1/chat` — one-shot API chat turn (account or operator)
- `GET/POST /v1/sessions` and `POST /v1/sessions/:id/messages` (supports `Accept: text/event-stream` SSE)
- `GET/POST/DELETE /v1/jobs` — recurring cron jobs, scoped to the owner
- `GET /v1/data/export` — operator-only export of durable runtime tables
- `DELETE /v1/sessions/:id` — deletion of one owned session and its scratch state
- `DELETE /v1/data` — operator-only, explicitly confirmed deletion of all durable runtime tables
- `GET /v1/channels` (public bootstrap), `POST|PATCH /v1/channels/:id` (operator-only),
  `POST /v1/webhooks/:channel` (no principal; the adapter's `verify()` authenticates it)
- `GET /v1/skills`, `GET /v1/tools` (account or operator)

The live Slack app points at a host you choose, not at this repo; see
SLACK-APP-MIGRATION.md for the request URL and how to verify it.

Slack has two supported shapes: the Events API (`POST /slack/events`, needs
`SLACK_SIGNING_SECRET`) and Socket Mode (needs `SLACK_APP_TOKEN`, no public
URL). See SLACK-SOCKET.md.

For self-hosted release verification and data operations, see
[docs/GO-LIVE.md](./GO-LIVE.md).

## Channels

Every channel is an adapter in `@blud/transports`; inbound traffic arrives at
`POST /v1/webhooks/:channel`, outbound replies go back through the same adapter.
Adapters register themselves only when their credentials are present — an
unconfigured channel has no adapter and its webhook 404s — and the operator
can toggle each one through `POST|PATCH /v1/channels/:id`.

| Channel | Transport | Environment | Notes |
| --- | --- | --- | --- |
| `slack` | Events API or Socket Mode | `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`, optional `SLACK_APP_TOKEN` | Webhook at `/slack/events`, or no public URL with Socket Mode |
| `google-chat` | webhook | `GOOGLE_CHAT_SERVICE_ACCOUNT_JSON`, optional `GOOGLE_CHAT_AUDIENCE` | Bearer JWT from a service account |
| `discord` | webhook | `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN` | Ed25519-signed interactions, slash commands |
| `ms-teams` | webhook | `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` | Bot Framework replies |
| `whatsapp` | webhook | `WHATSAPP_APP_SECRET`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` | Cloud API |
| `twilio` | webhook | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | SMS/MMS |
| `linear` | webhook | `LINEAR_WEBHOOK_SECRET`, `LINEAR_API_KEY` | Issue events, replies as comments |
| `imessage` | webhook (BlueBubbles) | `BLUEBUBBLES_SERVER_URL`, `BLUEBUBBLES_PASSWORD`, optional `BLUEBUBBLES_WEBHOOK_PASSWORD` | Needs a Mac running BlueBubbles; see below |
| `sendblue` | webhook | `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET`, `SENDBLUE_FROM_NUMBER`, `SENDBLUE_WEBHOOK_SECRET` | Hosted iMessage alternative when there is no Mac |

### iMessage (BlueBubbles)

iMessage cannot be served from the Linux runtime alone. Apple only lets a
signed-in Mac send and receive it, so the `imessage` adapter is a client of a
self-hosted [BlueBubbles](https://bluebubbles.app) server:

1. Run BlueBubbles on a Mac signed into iMessage and note its URL and password.
2. Point it at `https://<your-host>/v1/webhooks/imessage?password=<password>` for
   `new-message` events.
3. Set `BLUEBUBBLES_SERVER_URL=http://<mac>:1234` and `BLUEBUBBLES_PASSWORD=...`.

Inbound taps, edits and messages sent from the Mac itself are dropped; text
replies go to `POST /api/v1/message/text` on the same server, keyed by chat GUID,
so group chats and 1:1 threads both work. If the webhook URL carries a different
secret from the server password, set `BLUEBUBBLES_WEBHOOK_PASSWORD`; requests
whose `?password=` (or `x-bluebubbles-password` header) does not match are rejected.

With no Mac, set the `SENDBLUE_*` variables instead: Sendblue is a hosted relay
that registers as the separate `sendblue` channel and needs no Apple hardware.

### Sender trust: allowlists and per-sender scope

A channel sender is not an account: no account privileges, no connection
tokens, no `schedule_create`. Each sender runs in a synthetic scope
`channel:<channel>:<senderId>` that owns their sessions, workspace and
memories, so senders cannot read or poison each other's (or the operator's,
or any account's) state. Two senders in the same group thread get separate
sessions. Sender ids are what each adapter reports: Slack/Discord/Telegram
user ids, Google Chat `users/<id>`, Teams `from.id`, WhatsApp/Twilio/Sendblue
phone numbers, iMessage handle address, Linear actor id.

Restrict who may talk at all with `BLUD_CHANNEL_ALLOWLIST`:

```
BLUD_CHANNEL_ALLOWLIST="slack:U123,U456;whatsapp:+15551234567;twilio:+15551234567"
```

Groups are `;`-separated, sender ids comma-separated (ids may contain `:`,
e.g. Teams). With an allowlist for a channel, unlisted senders are dropped
silently (logged, no reply). Without one, any sender gets a turn in their
own scope and startup logs a warning per enabled channel. The legacy
`SLACK_OWNER_USER_ID` acts as a one-person Slack allowlist when the variable
has no `slack` group.

### Abuse and cost limits

In-memory, per-process, env-tunable; a restart resets counters.

| Variable | Default | Applies to |
| --- | --- | --- |
| `BLUD_RATE_CHAT_PER_MINUTE` | 30 | chat/message turns per account (channel turns: per sender scope) |
| `BLUD_RATE_CHAT_IP_PER_MINUTE` | 120 | chat/message turns per client IP |
| `BLUD_MAX_CONCURRENT_TURNS_PER_ACCOUNT` | 2 | simultaneous turns per account/scope |
| `BLUD_MAX_CONCURRENT_TURNS` | 8 | simultaneous turns overall |
| `BLUD_RATE_REGISTER_PER_HOUR` | 5 | registrations per IP |
| `BLUD_RATE_RESEND_PER_DAY` | 5 | verification-code resends per account (plus 60s cooldown) |
| `BLUD_RATE_RESEND_IP_PER_DAY` | 20 | resends per IP |
| `BLUD_RATE_GOOGLE_PER_15_MINUTES` | 20 | Google sign-in attempts per IP |
| `BLUD_EXEC_MAX_TIMEOUT_MS` | 120000 | hard ceiling on exec timeouts, model-chosen or configured |

Client IP is the socket address unless `BLUD_TRUST_PROXY=1`, in which case
the first `X-Forwarded-For` hop is used — only set that behind a proxy you
control that overwrites the header (e.g. Modal), or per-IP limits are
attacker-controlled. Without it behind a proxy, per-IP buckets are
effectively global; per-account limits still bind. Disconnecting an SSE
stream aborts the in-flight turn. Cron turns are not gated.

### GitHub connections

Device flow is bound server-side: `device/start` returns an opaque `flowId`
(the device code never leaves the runtime) and only the account that
started the flow may poll it; flows are consumed on success/denial/expiry.
Requested scope defaults to `repo read:user` — classic OAuth has no narrower
scope that still writes private repos — and can be overridden with
`GITHUB_OAUTH_SCOPE`. Granted scopes are recorded for both device-flow and
personal-access-token connections. The `github_api` tool refuses `DELETE`
and writes to credential/membership/installation endpoints; deletions are
the user's to do on GitHub.

Brand assets and their rules: [assets/branding/README.md](../assets/branding/README.md).

Licensed under the [MIT License](../LICENSE).

The GitHub Actions workflow lives at .github/workflows/ci.yml.

## Packages

The runtime is seven packages with one direction of dependency, enforced by
.dependency-cruiser.cjs in CI (npm run depcruise) rather than by convention:

| Package | Holds | May import |
|---|---|---|
| @blud/transport | Transport, InboundMessage, ChannelDefinition - types only | nothing in the workspace |
| @blud/sdk | typed HTTP and SSE client | @blud/transport |
| @blud/transports | webhook adapters, Telegram, dev HTTP | @blud/transport |
| @blud/computer | shell, files, HTTP fetch, code sandbox in its own process | nothing in the workspace |
| @blud/skills | skill registry: listSkills(), loadSkills(), markdown loader | nothing in the workspace |
| @blud/core | message loop, sessions, model providers, stores, tools, scheduler | @blud/skills, @blud/computer |
| @blud/runtime | wiring, HTTP server, channel registry | everything above |

A transport adapter may not import @blud/core: the runtime wires transport to core, so a
channel cannot reach into the agent loop. npm run build && npm test && npm run depcruise is
the whole check.

### Skills as code, not prose

A skill is { name, description, instructions, functions, loadWhen }. Routing only sees
listSkills() (name, description, loadWhen); loadSkills(names) returns the instructions and
the function list, and run_code hands the model a sandbox where only those functions exist
as globals. call_skill_function stays as the JSON-tool path for small models. State written
inside a run (stash('key', value)) is persisted per conversation and readable on a later turn.

## Runtime internals

Nothing under it but Node.

Store. SQLite by default (BLUD_DB_PATH, else <dataDir>/blud.db), WAL mode,
synchronous=NORMAL, one entities table with the row as JSON. BLUD_STORE=file keeps the
append-only JSONL store for a read-mostly box. No server, no connection string: the
database is a file next to the workspace.

Model. One OpenAI-compatible client for every provider. Streaming over SSE with tool
calls stitched from index deltas, retries that honour Retry-After for 429 and 5xx, a
per-attempt timeout, reasoning blocks stripped before anything reaches a message or the
history, and a CostMeter that totals tokens and dollars for the process.

Context. A session over maxContextMessages is compacted, not truncated: older turns
become one summary message listing what was asked and which tools ran, and the kept
window never starts on a tool message whose call was cut.

Skills. Markdown skills in skills/, front matter for routing, body for instructions.
Only the loaded skills' functions are bound into the sandbox, so a skill is the unit of
capability rather than a prompt fragment. run_code is the code path; call_skill_function
is the JSON path for small models.

Delivery. SlackDelivery splits long replies on paragraph, line, then word boundaries,
closes and reopens a code fence it has to break, keeps thread replies in their thread,
serialises sends so two turns cannot interleave, and waits out a rate-limit instead of
dropping the message.

Sandbox. A child process with no inherited env, a 256 MB heap ceiling, a byte cap on
output and a wall-clock timeout. Process isolation, not a jail: same kernel, same files.
