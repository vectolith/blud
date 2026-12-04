# BLUD go-live runbook

> **Release gate: BLOCKED.** This document is not deployment authorization. The native runtime is not integrated across every application entry point, legacy Eve/Vercel dependencies remain in the source tree, durable external-tool deduplication is not complete, and production verification has not passed.

BLUD is an independent, self-hostable personal agent. Its core application, identity, memory, task execution, permissions, and persistence must remain owned by BLUD. The product must not require a proprietary hosting platform, hosted OIDC broker, vendor-specific blob service, or paid infrastructure to start and operate its core functions.

## Release prerequisites

All items require evidence on the exact release commit:

- [ ] Native runtime is the production execution path for chat, messaging, scheduled work, browser subagents, and every other agent entry point.
- [ ] Eve agent, channel, lifecycle, deployment, orchestration, CLI, runtime, and package dependencies are fully replaced with BLUD-owned implementations.
- [ ] Vercel Connect/OIDC, deployment configuration, environment assumptions, Blob storage, and SDK dependencies are fully replaced with self-hostable, provider-neutral implementations.
- [ ] PostgreSQL migrations pass from a clean database and from every supported prior schema.
- [ ] Task leases, heartbeats, retries, cancellation, durable tool-invocation deduplication, and process-restart recovery pass integration tests against PostgreSQL.
- [ ] Tool adapters pass stable idempotency keys to compatible providers and reconcile uncertain outcomes for non-idempotent external operations.
- [ ] Outbox delivery is retry-safe and does not silently lose or duplicate externally visible events.
- [ ] Workspace and principal authorization is tested across every task, tool, memory, artifact, and integration path.
- [ ] Credential encryption, key rotation, backup/restore, and secret redaction are verified.
- [ ] Model providers are optional adapters. BLUD starts with local/open-compatible inference or another explicitly configured provider; unconfigured model seats fail closed.
- [ ] Browser, messaging, Google Workspace, Slack, and scheduling flows pass end-to-end tests against real provider contracts or documented local test environments.
- [ ] Dependency audit is clean; lint, typecheck, formatting, unit/integration tests, and production build pass on supported Node versions.

Latest observed CI: run #816 (GitHub Actions run `47327727540`) on commit `4418f88c8fe421202c4a52bd974b96e4c9354d11` failed on both Node 24 and Node 26 at `pnpm audit --prod --audit-level high`. Dependency installation succeeded, then the audit reported 95 vulnerabilities (15 low, 50 moderate, 24 high, 6 critical). Critical advisories include Next.js (at least 16.4.1; the separate `next/og` advisory requires at least 16.3.6), `proxy-addr` (at least 2.0.8), Better Auth (at least 1.7.7), and `cross-spawn` (at least 7.1.0). High-severity advisories also affect `fast-uri`, `undici`, `brace-expansion`, `source-map-js`, `sharp`, `@modelcontextprotocol/sdk`, `ws`, `dompurify`, `body-parser`, and `zod`. The checked-in manifest pins Next.js 16.3.3 and Better Auth 1.7.5, both within reported vulnerable ranges. Lint, typecheck, tests, and production build were skipped. The student-model CPU server was hardened on this commit with loopback-only unauthenticated binding, bearer authentication for remote binding, request-size and payload validation, serialized generation, and non-sensitive error responses; this change has not yet passed the downstream check suite because the audit gate still stops CI. Remediate the dependency graph and regenerate the lockfile with pnpm; do not suppress the audit or hand-edit lockfile resolutions.

PR #45 rewrites the existing migration journal entries 0018–0022 (replacing `0018_daily_owl` through `0022_mature_vengeance` with native-runtime migrations) and removes the corresponding `0018_snapshot.json` through `0022_snapshot.json` files. This is not a safe append-only migration change: databases that have already applied the original migrations cannot be assumed to migrate correctly from the rewritten history. Preserve the original applied migration files, journal entries, timestamps, and snapshots; append new native-runtime migrations at the next unused index with generated snapshots. The current `0022_native_turn_task_dedupe` entry must be renumbered accordingly. Do not deploy this branch against an existing database until clean-install and upgrade-path migration tests pass.
- [ ] A clean self-hosted installation and documented rollback procedure are verified.

## 1. Self-hosted runtime and database

Use a host under your control with a supported Node.js version (24 or 26), pnpm 11.24.0, and PostgreSQL. For zero-budget development, use existing hardware or a legitimately free resource with sufficient capacity. Do not assume paid tiers, paid trials, or paid infrastructure.

1. Provision PostgreSQL and create a dedicated database and least-privilege application role.
2. Configure private networking and TLS for remote database connections.
3. Configure a persistent, access-controlled storage directory for artifacts and backups. Core functionality must not depend on a vendor-specific blob service.
4. Configure the public HTTPS origin and secrets in the host's own secret manager or protected environment.
5. Apply reviewed database migrations, install with `pnpm install --frozen-lockfile`, run the complete verification suite, and start the application under a supervised process manager.
6. Place the service behind a reverse proxy you control with HTTPS, request-size limits, and appropriate security headers.
7. Verify restart recovery, backup restoration, and rollback before accepting real user data.

Do not deploy until dependency installation, audit, tests, build, migrations, and recovery exercises all pass on the exact release commit.

## 2. Environment

Required values depend on the enabled adapters. Keep secrets out of source control and logs.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL runtime connection |
| `DATABASE_URL_UNPOOLED` | Direct PostgreSQL connection for migrations, if required |
| `SECRET_ENCRYPTION_KEY` | Active base64-encoded 32-byte credential-encryption key |
| `SECRET_ENCRYPTION_KEY_VERSION` | Identifier for the active encryption key |
| `SECRET_ENCRYPTION_KEYRING` | Historical keys required during a controlled rotation |
| `BETTER_AUTH_SECRET` | Authentication signing secret |
| `BETTER_AUTH_URL` | Public HTTPS origin of this BLUD instance |

Messaging, model inference, browser execution, and external integrations each require their own adapter credentials and explicit user authorization. They are optional capabilities, not prerequisites for the standalone core.

Generate cryptographic secrets with a trusted local cryptographic utility. Rotate keys through the documented migration procedure; never replace an active key without preserving access to existing encrypted credentials.

## 3. Messaging provider

Configure the messaging adapter's webhook URL using the public HTTPS origin of the self-hosted instance. Verify webhook signatures, reject untrusted senders, enforce replay protection, and persist inbound message IDs before processing. Acknowledgement must not precede durable acceptance.

## 4. Verification

- The health endpoint reports application and database readiness without exposing secrets.
- A new user can authenticate through a configured supported method.
- Workspace boundaries prevent one principal from reading another principal's conversations, memory, credentials, tasks, and artifacts.
- A durable task survives worker restart without losing state.
- Cancellation prevents further work where safe and records uncertain external side effects for reconciliation.
- Tool invocations are authorized independently of model output.
- An unconfigured model or integration fails closed with an actionable configuration error.
- Backup restoration and rollback are exercised successfully.

## 5. Zero-budget operating policy

The core product must remain usable with self-hosted PostgreSQL, local storage, local/open-weight inference where hardware permits, and provider adapters that can be disabled. No paid API, paid inference, paid compute, paid trial, or paid infrastructure may be required for development or core operation.

Optional external services may have their own costs or account requirements. They must never be silently treated as free, mandatory, or part of BLUD's independent core.

## 6. Release evidence

Attach the exact commit SHA, dependency audit output, CI run links, test/build results, migration results, provider contract test results, recovery evidence, and security review to the release record. A passing unit-test count or successful compilation alone is not production approval.
