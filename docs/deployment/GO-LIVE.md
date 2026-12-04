# BLUD go-live runbook

> **Release gate: BLOCKED.** This runbook is not deployment authorization. The native runtime is not yet integrated across the application entry points, the Eve/Vercel migration is incomplete, and production recovery and live model-provider verification have not been demonstrated. Do not deploy this branch as a production-ready BLUD release.

This document records the remaining deployment requirements. A successful application build alone does not establish production readiness.

## Release prerequisites

All of the following must be evidenced on the exact release commit before go-live:

- [ ] Native runtime is the production execution path for chat, messaging, scheduled work, browser subagents, and other agent entry points.
- [ ] Core agent execution no longer requires Eve lifecycle, deployment, or orchestration services. The current application still imports Eve in agent and channel paths.
- [ ] Storage, authentication/connector transport, scheduling, browser artifacts, and telemetry have provider-neutral implementations with documented operational behavior.
- [ ] PostgreSQL migrations pass from a clean database and from the previous supported schema.
- [ ] Task leases, heartbeats, retries, cancellation, durable tool-invocation deduplication, and process-restart recovery pass integration tests against PostgreSQL. The current task-scoped tool idempotency key is only a downstream hint; it is not an exactly-once guarantee.
- [ ] Outbox delivery is retry-safe and does not silently lose or duplicate externally visible events.
- [ ] Workspace and principal authorization is tested across every task, tool, memory, artifact, and integration path.
- [ ] Credential encryption, key rotation, backup/restore, and secret redaction are verified.
- [ ] Default, ASH PRIME, and FYR PRIMA endpoints are tested against actual compatible inference servers; unconfigured seats fail closed.
- [ ] Browser, messaging, Google Workspace, Slack, and scheduling flows pass end-to-end tests using their real provider contracts or documented test environments.
- [ ] CI passes on supported Node versions, including dependency audit, lint, typecheck, formatting, unit/integration tests, and production build.
- [ ] Production dependency audit is clean. CI run #784 on commit `46f22f6f` (2026-12-04) failed on both Node 24 and Node 26 at `pnpm audit --prod --audit-level=high`: 95 vulnerabilities (15 low, 50 moderate, 24 high, 6 critical). Lint, typecheck, tests, and build did not run. The dependency tree and `pnpm-lock.yaml` must be remediated together and regenerated with pnpm; do not bypass the audit or edit lockfile resolutions by hand.
- [ ] A clean self-hosted installation and documented rollback procedure are verified.

## 1. Host and database (one-time, needs your account login)

The repository is already configured for Vercel (`vercel.json`, `buildCommand: pnpm turbo run
build:vercel`), which is the deployment the code was written against. Any Node 24 host that can
run `pnpm install --frozen-lockfile && pnpm turbo run build:vercel` works.

1. Import `vectolith/blud` at vercel.com (free Hobby tier is enough for a beta).
2. Create a free Postgres database at neon.tech and copy two connection strings:
   - pooled, for `DATABASE_URL`
   - direct/unpooled, for `DATABASE_URL_UNPOOLED` (used by `db:migrate`, which runs before the
     build, so the schema is created on first deploy)
3. Set the environment variables in section 2 on the deployment.
4. Deploy. The first deploy runs the migration and then builds.

## 2. Environment

Required for the app to start:

| Variable                | Where it comes from                                      |
| ----------------------- | -------------------------------------------------------- |
| `DATABASE_URL`          | Neon pooled connection string                            |
| `DATABASE_URL_UNPOOLED` | Neon direct connection string                            |
| `SECRET_ENCRYPTION_KEY` | `openssl rand -base64 32`. Encrypts the credential vault |
| `BETTER_AUTH_SECRET`    | `openssl rand -base64 32`                                |
| `BETTER_AUTH_URL`       | the public origin, e.g. `https://blud.vercel.app`        |

Required for iMessage:

| Variable                  | Where it comes from                                      |
| ------------------------- | -------------------------------------------------------- |
| `SENDBLUE_API_KEY`        | Sendblue dashboard, API key id                           |
| `SENDBLUE_API_SECRET`     | Sendblue dashboard, API secret                           |
| `SENDBLUE_FROM_NUMBER`    | the Sendblue line, E.164                                 |
| `SENDBLUE_WEBHOOK_SECRET` | a value you generate; Sendblue sends it on every webhook |

Generate the webhook secret with `openssl rand -hex 32`, then add the same value to the Sendblue
webhook configuration so inbound requests carry it.

## 3. Point the provider at the deployment

Sendblue webhook URL: `https://<your-origin>/sendblue/webhook`

The channel answers on that exact path, with no prefix and no extra segment. A POST with the
correct secret is answered 202 for delivery receipts and handled as a message otherwise; a request
with the wrong secret is answered 401, and a production deployment with no configured secret
answers 503.

## 4. Verify

- `GET /api/health` returns healthy.
- Text the Sendblue line from an allowlisted number: the first inbound message creates the
  workspace and the reply arrives on the same thread.
- A second number must not see the first workspace, which is what the principal in
  `agent/lib/sendblue/identity.ts` guarantees.

## 5. Public pages

The overview, privacy and terms pages needed by the messaging provider live at
https://vectolith.github.io/blud-site/ (repository `vectolith/blud-site`). Point the Sendblue
application at that privacy URL when it asks for one.
