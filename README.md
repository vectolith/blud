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
