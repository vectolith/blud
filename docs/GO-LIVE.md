# Blud self-hosted go-live checklist

**Status: not a production-readiness claim.** This checklist records what the
current headless Blud runtime supports and what must be verified before exposing
an installation to users.

## Scope

Blud is a Node.js agent runtime, not the older Eve-based web application
referenced by GitHub issue #44 and pull request #47. The supported deployment
shapes in this checkout are:

- Docker Compose with a persistent data volume.
- A Node.js process supervised by systemd or another process supervisor.
- FileStore for read-mostly local use, or SqliteStore for the default durable store.

The runtime does not provide accounts, tenants, billing, a browser workspace,
or a public onboarding flow. Those are outside this repository and must not be
advertised as available features.

## Before release

1. Use Node.js 22 or newer and install from the committed lockfile with
   `npm ci --no-audit --no-fund`.
2. Run `npm run typecheck`, `npm run build`, `npm test`, and
   `npm run depcruise` from the exact commit being released.
3. Run the SQLite restart smoke test from `.github/workflows/ci.yml` against the
   exact commit. It verifies health, authenticated API access, a chat response,
   and session persistence across a restart.
4. Set `BLUD_API_KEY` before binding beyond loopback. Keep the default host
   (`127.0.0.1`) when the runtime is behind a reverse proxy or private network.
5. For OpenAI-compatible inference, set the model base URL, model API key, and
   model explicitly. Confirm the provider supports the tool-call and streaming
   shapes used by Blud.
6. If Slack Events API is enabled, configure the signing secret and bot token;
   if Socket Mode is enabled, also configure the app token. Complete the Slack
   verification steps in `docs/SLACK-APP-MIGRATION.md`.

## Data, backup, and restore

The durable state is the configured data directory, including the SQLite file or
FileStore logs. The workspace directory may contain files written by tools. Back
up both directories and the deployment configuration without including secrets
in source control.

The runtime has no account-level export or deletion endpoint. Operators must
define and test a store-level retention, export, and deletion procedure before
accepting user data. A restore is only verified after stopping the process,
restoring both directories, restarting, checking `/healthz`, and confirming a
known session and memory record are readable.

## Security and operational checks

- Do not expose the runtime without an API key and TLS termination.
- Keep Slack signing-secret and app-token values in the process environment or a
  secret manager, never in `.env` committed to Git.
- Treat the computer sandbox as process isolation, not a kernel jail; it shares
  the host kernel and workspace files. Use a separately isolated host for
  untrusted prompts or code.
- Verify the workspace and data directories have least-privilege ownership.
- Confirm logs do not contain model API keys, Slack tokens, or other secrets.
- Test restart, backup restore, provider failure, Slack delivery failure, rate
  limits, and scheduler recovery in staging.
- Monitor process health, disk usage, SQLite growth, model latency, and failed
  tool calls. Define an alert and rollback owner before launch.

## Current release blockers

- No built-in account management, tenant isolation, or user data export/delete
  workflow.
- No public terms or privacy pages in this repository.
- The full test suite currently has a Windows-only timing failure in
  `packages/computer/test/exec.test.ts`; Linux CI must be green independently.
- A production-like staging deployment with real authentication, inference,
  and enabled integrations has not been evidenced in this checkout.

Do not mark the release ready until each applicable blocker has an implementation
or an explicitly documented operational owner and verification result.
