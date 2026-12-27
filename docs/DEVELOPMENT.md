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

Outside the workspaces:

```
console/        the web console served by the runtime
apps/blud-mobile/  React Native phone app
skills/         markdown skill definitions
deploy/         Oracle, Modal and systemd deployment files
scripts/        stack, backup, restore, test runner and checks
tools/native/   native engine smoke check
assets/branding/  mascot, icon and social preview art
docs/           developer and hosting documentation
```

Dependency direction is one-way and enforced in CI by dependency-cruiser:

```
transport  -> (nothing)
transports -> transport          (adapters never import core)
sdk        -> transport
skills     -> (nothing)
computer   -> (nothing)
core       -> skills, computer
runtime    -> core, skills, computer, transport, transports
```

`@blud/transports` is not allowed to import `@blud/core`. An adapter
receives a handler and calls it; it never knows what is behind the handler.
That is what keeps a second transport cheap.

## Run it

```
cp .env.example .env      # configure model provider, API key, and channels
npm ci
npm run build
npm test

NODE_ENV=development npm start   # HTTP/SSE server on :8080 (override with BLUD_PORT)
npm run start:check       # validate boot config; probes Slack tokens only if socket mode is configured
```

Local dev without bubblewrap: exec/`run_code`/terminal are fail-closed
when no working `bwrap` is present — in production they are refused
rather than run unjailed. For local development set
`NODE_ENV=development` (as above), or `BLUD_ALLOW_UNJAILED=1` to
explicitly accept host-wide exec. Neither is for a deployed,
multi-account instance; install bubblewrap there instead. Operator
`/healthz` reports the mode in force as `jail`.

Key HTTP endpoints on the runtime server. Two principals: the operator
(`BLUD_API_KEY` via `x-blud-key` or bearer, only when set — an empty key
authorizes no one) and signed-in accounts (session-token bearer). Sessions,
memories, jobs and workspaces are scoped to the owning account;
operator/legacy/channel sessions are operator-only, and another account's
session answers 404, not 403.

- `GET /healthz` — liveness (public, stripped: ok/version/uptime only);
  `?deep=1` also probes store + model + backup and answers 503 when any
  is down (readiness; public form carries ok booleans only). With the
  operator `BLUD_API_KEY` it additionally reports model, chain, usage,
  backup and socket details
- `GET /v1/metrics` — operator-only process metrics: accounts/sessions/jobs
  counts, request/turn/tool counters, model usage, socket state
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

Dispatch is ack-first: the runtime verifies the delivery, parses it,
checks the sender allowlist, dedupes on the provider message id (Slack
`event_id`, WhatsApp `message.id`, Twilio `MessageSid`, BlueBubbles guid,
Sendblue handle, Telegram `update_id`, Discord interaction id, Linear
delivery id, Google Chat message name, Teams activity id), and only then
answers — 200, or Discord's deferred interaction response (type 5) — and
runs turns asynchronously, one failing message never blocking or 500ing
the batch. A turn failure sends the user a brief failure notice. When the
concurrent-turn gate is full the webhook answers 429 *before* anything is
marked deduped, so the provider's retry still delivers. Dedupe state is
in-memory with a 10-minute TTL: a restart forgets it, so a delivery
retried across a restart can run twice.

| Channel | Transport | Environment | Notes |
| --- | --- | --- | --- |
| `slack` | Events API or Socket Mode | `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`, optional `SLACK_APP_TOKEN`, `SLACK_BOT_USER_ID` | Webhook at `/slack/events` (or `/v1/webhooks/slack`), or no public URL with Socket Mode. In channels only `app_mention` triggers a turn (answered in a thread); DMs always trigger. Socket Mode reconnects forever with backoff+jitter and never blocks API startup; operator `/healthz` reports `slackSocket` state |
| `google-chat` | webhook | `GOOGLE_CHAT_SERVICE_ACCOUNT_JSON`, `GOOGLE_CHAT_AUDIENCE` (required) | Bearer JWT verified against Google certs; audience is mandatory — without it the adapter does not register |
| `discord` | webhook | `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN` | Ed25519-signed slash-command interactions; deferred (type 5) ack, reply edits the original response, followups chunk at 2000, `allowed_mentions` locked to none |
| `ms-teams` | webhook | `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` | Bot Framework JWT verified against the Bot Framework JWKS with audience = app id (exp mandatory) |
| `whatsapp` | webhook | `WHATSAPP_APP_SECRET`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_VERIFY_TOKEN` | Cloud API. `WHATSAPP_VERIFY_TOKEN` is required for Meta's GET `hub.challenge` registration handshake (fails closed without it); replies chunk at 4096 |
| `twilio` | webhook | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | SMS/MMS, form-urlencoded. The signature covers the public URL: set `BLUD_PUBLIC_URL` (public origin, e.g. `https://blud.example.com`) behind a proxy/tunnel, or `BLUD_TRUST_PROXY=1` to honour forwarded proto/host; otherwise `http://<Host>` is assumed |
| `telegram` | webhook | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` | Bot API; webhook must be registered with the same `secret_token`. Replies chunk at 4096. Disabled by default in the channel registry |
| `linear` | webhook | `LINEAR_WEBHOOK_SECRET`, `LINEAR_API_KEY` | Issue/comment create+update events only (removals ignored); replies as issue comments; GraphQL errors surface as send failures. Disabled by default |
| `imessage` | webhook (BlueBubbles) | `BLUEBUBBLES_SERVER_URL`, `BLUEBUBBLES_PASSWORD`, optional `BLUEBUBBLES_WEBHOOK_PASSWORD` | Needs a Mac running BlueBubbles; see below. Disabled by default |
| `sendblue` | webhook | `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET`, `SENDBLUE_FROM_NUMBER`, `SENDBLUE_WEBHOOK_SECRET` | Hosted iMessage alternative when there is no Mac. Disabled by default |

`BLUD_PUBLIC_URL` / `BLUD_TRUST_PROXY` also decide the URL handed to every
adapter's `verify()`; only Twilio signs it today. Set `BLUD_TRUST_PROXY=1`
only behind a proxy you control that overwrites the forwarded headers.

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
| `BLUD_MAX_CONCURRENT_TURNS_PER_ACCOUNT` | 4 | simultaneous turns per account/scope |
| `BLUD_MAX_CONCURRENT_TURNS` | 16 | simultaneous turns overall |
| `BLUD_RATE_REGISTER_PER_HOUR` | 5 | registrations per IP |
| `BLUD_RATE_RESEND_PER_DAY` | 5 | verification-code resends per account (plus 60s cooldown) |
| `BLUD_RATE_RESEND_IP_PER_DAY` | 20 | resends per IP |
| `BLUD_RATE_GOOGLE_PER_15_MINUTES` | 20 | Google sign-in attempts per IP |
| `BLUD_EXEC_MAX_TIMEOUT_MS` | 600000 | hard ceiling on exec timeouts, model-chosen or configured |
| `BLUD_EXEC_MAX_CONCURRENT` | 4 | concurrent shell subprocesses overall; excess exec calls queue |
| `BLUD_MAX_PARALLEL_DELEGATES_GLOBAL` / `_PER_ACCOUNT` | 8 / 6 | delegate + background-agent gate (queued, not failed) |
| `BLUD_DELEGATE_RUNS_PER_ACCOUNT_PER_DAY` | 500 | delegate/background-agent runs per account per day |
| `BLUD_BACKGROUND_TASKS_PER_ACCOUNT` | 4 | simultaneous background tasks per account |
| `BLUD_BACKGROUND_TASK_TIMEOUT_MS` | 1800000 | background task deadline |
| `BLUD_CRON_CATCHUP_MINUTES` | 60 | missed-cron catch-up window after sleep/stall |
| `BLUD_EXEC_NETWORK` | off | `1` lets exec use the network inside the jail (default: no network; http_fetch is the network path) |
| `BLUD_JAIL` | on | `0` disables the bubblewrap jail (exec unjailed, run_code permission-model only) |
| `BLUD_ALLOW_UNJAILED` | off | `1` explicitly allows unjailed exec when bwrap is unavailable (local dev; `NODE_ENV=development` also allows it — production refuses); unjailed subprocesses are then operator/owner-only |
| `BLUD_OWNER_EMAIL` | earliest verified account | email of the owner account (exec-gate privilege only under `BLUD_ALLOW_UNJAILED=1`; no operator data scope) |
| `BLUD_CONNECTIONS_KEY` | — | base64 32-byte AES-256-GCM key for stored connection tokens; falls back to workspace-env/backup keys, then a key derived from `BLUD_API_KEY` |

Client IP is the socket address unless `BLUD_TRUST_PROXY=1`, in which case
the first `X-Forwarded-For` hop is used — only set that behind a proxy you
control that overwrites the header (e.g. Modal), or per-IP limits are
attacker-controlled. Without it behind a proxy, per-IP buckets are
effectively global; per-account limits still bind. Disconnecting an SSE
stream aborts the in-flight turn. Cron turns queue briefly for a turn slot instead of being skipped.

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
| @blud/runtime | wiring, HTTP server, channel registry | @blud/core, @blud/skills, @blud/computer, @blud/transport, @blud/transports |

A transport adapter may not import @blud/core: the runtime wires transport to core, so a
channel cannot reach into the agent loop. npm run build && npm test && npm run depcruise is
the whole check.

### Skills as code, not prose

A skill is { name, description, instructions, functions, loadWhen }. Routing only sees
listSkills() (name, description, loadWhen); loadSkills(names) returns the instructions and
the function list, and run_code hands the model a sandbox where only those functions exist
as globals. call_skill_function stays as the JSON-tool path for small models. State written
inside a run (stash('key', value)) is persisted per conversation and readable on a later turn.

Skill tools are enforced, not just declared. When a session has active skills
(load-when: always skills plus the session's own), the offered tools are the
union of those skills' front-matter `tools:` plus an always-allowed core set
(memory_save, memory_search, stash, recall, run_code, call_skill_function) —
and naming a non-offered tool is refused at invoke time, like excludeTools.
Sessions with no active skills (plain console/API chat) keep the full toolset.
Consequences to know: channel sessions run with [computer] (exec/fs/http_fetch
+ core; schedule_create stays excluded), cron runs with [computer, scheduling]
(exec/fs/http_fetch + schedule_create + core — GitHub tools are NOT in that set,
so a cron prompt cannot use a connected GitHub account unless a github skill is
added to the cron session), and a load-when: always skill scopes every session,
so declare its tools accordingly. A skill declaring no tools restricts its
sessions to the core set; unknown skill names activate nothing.

## Runtime internals

Nothing under it but Node.

Store. SQLite by default (BLUD_DB_PATH, else <dataDir>/blud.db), WAL mode,
synchronous=NORMAL, one entities table with the row as JSON plus a lookup_key
index for channel-thread session resolution (backfilled on init). Corrupt rows
are quarantined (skipped and logged), compaction is VACUUM-only, and
DELETE /v1/data checkpoints + vacuums so deleted bytes leave the file.
BLUD_STORE=file keeps the append-only JSONL store: per-table write queue,
torn-tail repair on load, fsynced compaction (startup when mostly dead, then
every 500 appends). Values are copied in and out of both backends. No server,
no connection string: the database is a file next to the workspace.

Model. One OpenAI-compatible client for every provider. Streaming over SSE with tool
calls stitched from fragments (unindexed fragments never merge), retries that honour
Retry-After (seconds or HTTP-date) for 429/5xx/network failures — including a
streaming request that fails before any delta is emitted — separate first-byte
(BLUD_MODEL_FIRST_BYTE_TIMEOUT_MS) and idle (BLUD_MODEL_TIMEOUT_MS) timeouts, and
error payloads / empty choices surfaced as errors instead of blank replies.
Completions are normalized at the boundary (string arguments, unique non-empty
call ids). Leading reasoning blocks are stripped; mid-reply think blocks are
content. Delta events are cumulative (whole visible answer so far), matching
the console and SDK. A CostMeter totals tokens/calls (and dollars when
BLUD_MODEL_PRICE_* are set) across all steps, exposed on operator /healthz as modelUsage.
finishReason length/content_filter appends a truncation notice to the reply.

Context. Token-budget compaction (BLUD_MAX_CONTEXT_TOKENS, default 24000;
BLUD_MAX_CONTEXT_MESSAGES remains a secondary cap): older turns become one
bounded summary (recent requests, recent answers/decisions, tools used), the
kept window is chosen by tokens and never splits a tool step, and stored
history is pruned to summary + window past twice the budget so session rows
stay bounded. A provider context-length error retries once at half budget.
History is sanitized before every send — orphaned tool messages dropped,
missing tool results synthesized as errors — so a crash-poisoned session
recovers instead of failing forever.

Turns. One turn per session at a time (per-session lock; different sessions
run in parallel), crash-safe persistence (user message before the first model
call, tool-call step before tools run, each result as it lands), a whole-turn
deadline (BLUD_TURN_TIMEOUT_MS) whose abort reaches provider and tools, and
dedupe of identical successful tool calls only (cached result returned;
failed calls retryable; any mutating call clears the cache). Exhausting
BLUD_MAX_STEPS makes one final no-tools synthesis attempt.

Cron. Full validation at creation (all fields, ranges, steps, JAN/MON names;
day-of-week 7 = Sunday inside ranges/steps), evaluated in BLUD_TZ when set
(else server local; DST skipped times never fire, repeated times fire once).
No catch-up for missed minutes, no fire in the creation minute, restart in
the firing minute does not double-fire (lastRunAt). Each run is a fresh,
owner-scoped session.

Skills. Markdown skills in skills/, front matter for routing, body for instructions.
Only the loaded skills' functions are bound into the sandbox, so a skill is the unit of
capability rather than a prompt fragment. run_code is the code path; call_skill_function
is the JSON path for small models. load-when: always skills are activated on every
turn. Front-matter tools: declarations are validated against the registry at
startup (unknown names warn) and enforced per session — see "Skills as code"
above for the offered-tool rule and its channel/cron consequences.
A malformed skill file is skipped with a log line, never a startup crash.
Stash is capped per value (256KB) and per session (1MB).

Delivery. splitMessage splits long replies on paragraph, line, then word boundaries,
closes and reopens a code fence it has to break (inside the limit), never splits a
surrogate pair, and preserves code indentation; Discord/Telegram/WhatsApp/Sendblue
chunk with it too. SlackDelivery keeps thread replies in their thread, escapes
broadcast mentions, serialises sends per channel (one room's rate-limit wait does
not stall another), and waits out a rate-limit instead of dropping the message.

Sandbox and exec jail. When a working bubblewrap is present (probed by actually
running it once, cached — installed-but-blocked bwrap, e.g. user namespaces off or
a container seccomp/AppArmor policy, counts as absent), exec and the run_code
child run jailed: workspace bind-mounted read-write at its real path (HOME there),
/usr read-only plus the Node prefix when node lives outside /usr, a few /etc files
(TLS roots, resolver) but never /etc wholesale, tmpfs /tmp, minimal /dev, all
namespaces unshared, capabilities dropped, --die-with-parent. run_code never gets
the network; exec gets it only with BLUD_EXEC_NETWORK=1 — by default curl/pip/
git-fetch inside exec fail and http_fetch is the network path (this is a behavior
change from unjailed exec). Inside the jail run_code keeps its Node permission
model, empty env, 256 MB heap ceiling, output cap and wall-clock timeout.
Without bubblewrap, production fails closed: exec, run_code and the workspace
terminal/dev-server/git are refused (workspace routes answer a clean 503)
rather than run unjailed. Unjailed fallback happens only where explicitly
allowed — `NODE_ENV=development`/`test`, or `BLUD_ALLOW_UNJAILED=1` — and
`BLUD_JAIL=0` disables the jail by operator choice; then exec runs unjailed
(scrubbed env and workspace cwd, but host filesystem and network reachable)
and run_code relies on the permission model alone. Under the explicit
`BLUD_ALLOW_UNJAILED=1` opt-in (the deployed-host case, e.g. a PaaS blocking
user namespaces) unjailed subprocesses are **operator/owner-only**: the
operator principal (`BLUD_API_KEY` / operator scope) and the owner account
may run them; other signed-in accounts get an honest 403 refusal — one
tenant must never hold a host-wide shell. The owner is `BLUD_OWNER_EMAIL`
when set, else the earliest-created verified account; it is an exec-gate
privilege only (own workspace/memories/sessions, no operator routes or
data scope). With a working
jail nothing changes for accounts. Network-capable children (exec with
network on, terminal, dev server, unjailed run_code) also get
`HTTP_PROXY`/`HTTPS_PROXY` (plus lowercase/`all_proxy`, `NO_PROXY` emptied)
pointing at an in-process filtering proxy on an ephemeral loopback port: it
resolves each destination, blocks private/loopback/link-local/metadata
addresses, and dials only a validated address, so curl/npm/git/Node fetch to
public hosts work while SSRF to internal addresses is refused. Residual:
the proxy filters cooperative tools only — a child opening raw sockets or
resolving DNS itself bypasses it; only the jail's network namespace (exec
network off) or host firewalling closes that. Git clone/push do not use the
proxy; they dial only validated, pinned public https addresses with proxy
config disabled. Child environments are allowlists in every path (exec,
terminal, dev server, run_code, git): runtime secrets (model/backup/SMTP/
operator keys) are never inherited, and caller/project-supplied proxy or
secret-named vars are stripped or reserved. The mode in force is
logged once at first use, exposed as sandboxMode()/execMode()/jailHealth()
from @blud/computer, and reported in operator `/healthz` as `jail`. The Docker image installs
bubblewrap; plain Docker may still block user namespaces (try
--security-opt seccomp=unconfined / apparmor=unconfined). Modal's image must add
bubblewrap to its apt list for the jail to engage there. http_fetch is SSRF-guarded
with DNS pinning: each hop resolves once, validates every address as public, and
dials only a validated address (Host/SNI/cert identity use the original hostname,
certificate validation on, proxies bypassed), re-validating every redirect.

## Observability and backups

- Every response carries `x-request-id` (caller-supplied when sane, else
  minted). Request log lines carry method/path/status/duration and that id —
  never bodies, query strings, emails or credentials.
- `BLUD_LOG_FORMAT=json` switches all runtime logging to one JSON object per
  line for log pipelines; the default is timestamped text.
- `GET /v1/metrics` (operator key) returns counts only: accounts, sessions,
  memories, jobs, request/turn/tool counters, model usage, socket state.
  Counters are per-process and reset on restart.
- `scripts/backup.sh` takes a consistent backup while the runtime runs
  (SQLite via `VACUUM INTO`, SHA-256 manifest, retention pruning, optional
  encryption hook); `scripts/restore-verify.sh` verifies an archive
  (manifest + `integrity_check`) without touching live data. See
  docs/GO-LIVE.md for scheduling, off-box copies and restore drills.
- CI runs typecheck, build, tests, dependency-cruiser and a SQLite
  restart smoke. Console inline-JS and shell syntax
  (`npm run check:scripts`, part of local `npm run check`), root
  `npm audit`, a coverage gate and a Docker image smoke are not in
  CI yet — run them locally.

## Coverage gate

`npm run check:coverage` builds, then runs the full test suite under Node's
built-in coverage (`--experimental-test-coverage`) with
`--test-coverage-lines=94`, so it exits non-zero when line coverage of the
`packages/*/dist/src/**` code (tests excluded, same glob as
`npm run test:coverage`) drops under 94%. `test:coverage` remains the
report-only variant. Wiring `check:coverage` into CI is pending workflow
permission (`.github/workflows/*` is owner-edited); until then it is a local
gate to run before pushing changes that touch `packages/**`.

## GitHub connection: fine-grained PATs today, GitHub App next

Today an account connects GitHub two ways: the OAuth device flow, or a
pasted personal access token (`POST /v1/connections/github/token`). The
console and mobile paste UIs steer users to a **fine-grained** PAT created
at <https://github.com/settings/personal-access-tokens/new> with
**selected repositories only** and exactly: Contents read & write, Issues
read & write, Pull requests read & write, Metadata read. Classic tokens
still work but are discouraged in the copy because they grant every repo
the user can reach. The client sends only `{token}`; the runtime records
the token's scopes server-side. The connections API
(`GET /v1/connections`, `ProviderConnection` in the SDK) exposes only
`provider`/`connected`/`login` — there is no `tokenType` or scopes field
for clients to send or display, so neither client records token type.
Exposing `tokenType: "fine-grained" | "classic" | "oauth"` (derived
server-side from the token prefix/scopes) on that endpoint is a small,
compatible addition when the UI wants to warn about classic tokens.

The durable fix is a **GitHub App**, which removes user tokens entirely:

- **Permissions** (repository): Contents read & write, Issues read & write,
  Pull requests read & write, Metadata read. No organization permissions,
  no user permissions beyond identifying the installer. Webhooks: none
  initially; add `issues`/`pull_request` only if a feature needs push
  instead of polling.
- **Installation flow**: user clicks Connect → redirect to
  `https://github.com/apps/<slug>/installations/new` → GitHub lets them
  pick selected repositories → redirect back with `installation_id` (and a
  signed `state` tying it to the blud account) → runtime stores
  `installation_id` per account, mints short-lived installation access
  tokens (1 h) with the App private key (JWT, RS256) as needed, and never
  stores a user credential. Disconnect = delete the stored installation id
  (and optionally deep-link to GitHub's uninstall page). The private key
  and webhook secret are operator secrets, like the model key.
- **Migration**: keep device flow and PAT connect working; when an account
  with either installs the App, the installation replaces the stored token
  (one connection row, `kind: "app" | "oauth" | "pat"`). New connects
  default to the App once `BLUD_GITHUB_APP_ID`/private key are configured;
  self-hosted runtimes without an App keep today's flows. Token scopes
  recorded for PATs make it possible to nudge classic-token users to
  migrate first.
- **Why**: per-repository selection enforced by GitHub, tokens that expire
  in an hour and are minted server-side, no credential for the user to
  paste or leak, and an audit trail under the App's identity.
