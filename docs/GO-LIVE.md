# Blud self-hosted go-live checklist

This checklist applies to the current headless Blud runtime. It is a release
verification record, not a claim that every item is complete.

## Deployment

- Use Node.js 22 or newer and install from the lockfile with
  `npm ci --no-audit --no-fund`.
- Verify `npm run typecheck`, `npm run build`, `npm test`, and
  `npm run depcruise` from the exact release commit.
- Use `Dockerfile` and `docker-compose.yml`, or supervise the built runtime with
  `deploy/blud.service`.
- Set `BLUD_API_KEY` before binding beyond loopback and terminate TLS at the
  reverse proxy or load balancer.
- Configure the model provider, storage backend, and enabled channel secrets in
  the process environment or a secret manager.

## Data export, deletion, and recovery

The authenticated operator endpoints are:

- `GET /v1/data/export` exports sessions, scratch state, memories, jobs, and
  channel settings as JSON. Workspace files are intentionally excluded.
- `DELETE /v1/sessions/:id` removes one session and its scratch state.
- `DELETE /v1/data` removes all exported tables and unschedules all jobs. It
  requires a JSON body of `{ "confirmation": "DELETE ALL DATA" }`.

Before deletion or a migration, save the export and back up the configured data
directory and workspace directory. A restore is verified only after restarting
the runtime, checking `/healthz`, and confirming a known session and memory are
available.

## Security and operations

- Keep API keys, model credentials, and channel secrets out of source control.
- Treat the computer sandbox as process isolation, not a kernel jail; use a
  separately isolated host for untrusted workloads.
- Verify least-privilege ownership for data and workspace directories.
- Test restart recovery, scheduler recovery, provider failure, delivery retries,
  rate limits, and disk-full behavior in staging.
- Monitor health, disk usage, SQLite/FileStore growth, model latency, and failed
  tool calls.
- Document retention, privacy, terms, costs, and the limits of each enabled
  transport before public use.

## Current release blockers

- There is no account or multi-tenant layer; the API key protects one runtime.
- The full test suite still has a Windows-only process-timeout timing failure in
  `packages/computer/test/exec.test.ts`; Linux CI must be green independently.
- Production-like staging evidence and an operational owner for backup, restore,
  export, and deletion are still required.
