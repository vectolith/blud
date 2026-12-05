# blud

Headless agent runtime. Six npm workspaces, one process, no platform
framework underneath it.

This branch (`rebuild/packages`) is a from-scratch rebuild of the repo.
The previous tree was a Next.js application shaped by two platforms: `eve`
owned the agent loop (tools, hooks, channels, memory, sessions, sandbox,
evals) and Vercel owned deployment, blob storage and routing. Neither is
part of this tree. What was real — the Slack bot, the runtime wiring — was
carried over by hand.

## Layout

```
packages/
  transport/    types only: Transport, Envelope, Outbound. The contract.
  transports/   adapters: Slack (Events API + Socket Mode), Telegram, dev HTTP.
  skills/       lazy skill registry; markdown skill dirs -> typed functions.
  computer/     sandboxed code execution (child process, JSON wire protocol).
  core/         the agent loop, tool runtime, session store.
  runtime/      composition root: server, socket worker, scheduler, CLI.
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
npm install
npm run build
npm test

npm start                 # HTTP server (webhooks) on :8787
node packages/runtime/dist/src/main.js --check   # verify Slack tokens
```

The live Slack app still points at the old deployment until you repoint it;
see docs/SLACK-APP-MIGRATION.md for the exact procedure and rollback.

Slack has two supported shapes: the Events API (`POST /slack/events`, needs
`SLACK_SIGNING_SECRET`) and Socket Mode (needs `SLACK_APP_TOKEN`, no public
URL). See docs/SLACK-SOCKET.md.

## What was removed

See MIGRATION.md for the full inventory. In short:

- `eve` - the whole framework: 26 module entry points, 161 import sites
  across tools, hooks, channels, memory, sessions, sandbox, evals.
- Vercel - `vercel.json`, `app/api/*` route handlers as the webhook
  surface, `@vercel/blob`, `VERCEL_*` environment assumptions.
- Next.js - the app shell, tRPC API, auth pages. Those belong in a separate
  surface that consumes this runtime, not in the runtime itself.

MIT.

The workflow lives at ci/github-actions.yml rather than .github/workflows/ci.yml
because the token that pushed this branch has no workflow scope. Move it back
with: git mv ci/github-actions.yml .github/workflows/ci.yml

## Packages

The runtime is six packages with one direction of dependency, enforced by
.dependency-cruiser.cjs in CI (npm run depcruise) rather than by convention:

| Package | Holds | May import |
|---|---|---|
| @blud/transport | Transport, InboundMessage, ChannelDefinition - types only | nothing in the workspace |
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

## Layout

```
packages/transport   types only: Transport, InboundMessage
packages/transports  Slack (events + socket), Telegram, dev HTTP
packages/skills      markdown loader, registry, sandbox globals
packages/computer    exec, fs, http, sandbox runner
packages/core        agent loop, model, store, scheduler, tools
packages/runtime     main, HTTP server, channel registry, instructions
```
