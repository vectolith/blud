# BLUD go-live runbook

**Status: production readiness has not been established.** CI build success alone
does not validate a production deployment, recovery, security, or operational
readiness. Use this as a release checklist, not as confirmation that a deployment
is ready.

The current checkout is not ready for public end-user release. The browser
workspace and chat support phone-based sign-in, which requires a configured
messaging provider; email/social sign-in routes are disabled. The repository
does not provide complete account management or export/deletion flows. These
are product gaps, not deployment settings; hosting the current build does not
resolve them.

The self-hosted path runs Next.js and Eve on your own Node host without a Vercel
account. The optional legacy Blob import scripts use a Vercel SDK only to read
old data. Eve still bundles integrations for Vercel, but BLUD does not select
them for its model, workflow storage, sandbox, or deployment.

## 1. Host and database

Before deploying:

1. Provision a Node 24 or 26 host with Docker and a TLS reverse proxy.
2. Provision PostgreSQL and configure pooled `DATABASE_URL` plus direct
   `DATABASE_URL_UNPOOLED` for migrations.
3. Configure and verify the required application secrets and provider credentials
   in the host's secret manager.
4. Apply migrations as a separate, controlled release step; do not rely on an
   unverified build hook to mutate the production database.
5. Run `pnpm build:self-hosted` and start the application with `pnpm start`
   under a process supervisor. Next.js starts the Eve server on loopback port 4274. Set `EVE_NEXT_PRODUCTION_PORT` consistently at build and start if
   that port is unavailable. Do not expose the Eve port to the public.
6. Persist `.eve/.workflow-data`, run only one application process per state
   directory, and back it up alongside PostgreSQL. Do not use the local world
   with multiple replicas.
7. Test deployment, rollback, backup, and restore procedures in staging.

Set `PORT` in the process environment to change the Next.js listening port.
For Slack Events API delivery, configure `SLACK_SIGNING_SECRET` and point the
Slack app at `https://<your-origin>/api/slack/events`. The handler verifies
Slack signatures before accepting requests; the supervised Slack worker must
also run to process queued events.

The root and browser worker use separate Docker sandboxes built from the pinned
Node image in their `sandbox/Dockerfile` files, not Eve's default image.
The Docker daemon must be available during the build and at runtime. Eve CLI
telemetry and its build-time Gateway model catalog are disabled by the
repository's dependency patch; Next.js telemetry is disabled by the provided
scripts. Use those scripts instead of invoking `next` directly.

Eve 1.6.1 cannot resume self-hosted workflow sessions created by a different
Eve version. Before upgrading, back up workflow state and plan for active work
to finish or be reconciled. Existing histories remain readable, but new messages
to stranded channel sessions start replacement sessions. Test recovery and
rollback on the selected workflow world before cutover. See Eve's
[self-hosted operations guide](https://eve.dev/docs/guides/deployment/self-hosted-operations).

The runtime smoke test warns that its Workflow world does not authenticate
deliveries to `/.well-known/workflow/v1/flow`. Keep the Eve port private and
do not expose this route at the public reverse proxy. The smoke-test warning is
not evidence that another production topology is protected.

## 2. Public release blockers

Do not announce a public consumer launch until each applicable item has an
implemented flow and verification evidence:

- Supported sign-in and onboarding that do not require a privately provisioned
  messaging channel.
- A complete account-management experience.
- Vault card entry and CSV import are unavailable. Existing card records may
  contain stored security codes and require a payment-security and retention
  review before launch; remove them from the vault if they are no longer needed.
- User data export and account deletion, including documented retention and
  third-party data handling.
- The native Slack turn path supports bounded public-HTTPS web fetch, but not
  browsing, connected-service actions, or conversation history. It reads
  `agent/instructions.md` at runtime and fails if that file is missing.
- Published privacy and terms pages matching the deployed product and providers.
- A supported hosting target and a successful production-like staging release.
- Security, tenant-isolation, accessibility, backup/restore, monitoring, and
  rollback verification.
- Resolve or explicitly assess
  [GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7):
  the rendering dependencies currently require vulnerable KaTeX 0.16.x, while
  the fix is outside their declared version ranges. Exploitation also requires
  prototype pollution or attacker-controlled renderer-option prototypes.

## 3. Environment

The environment schema requires `DATABASE_URL` and `KERNEL_API_KEY` at runtime.
Configure installation secrets and any feature-specific provider credentials
according to the selected deployment target. For a self-hosted installation,
configure at least:

| Variable                             | Where it comes from                                            |
| ------------------------------------ | -------------------------------------------------------------- |
| `DATABASE_URL`                       | Pooled PostgreSQL connection string                            |
| `DATABASE_URL_UNPOOLED`              | Direct PostgreSQL connection string for migrations             |
| `KERNEL_API_KEY`                     | Kernel browser execution provider                              |
| `SECRET_ENCRYPTION_KEY`              | `openssl rand -base64 32`. Encrypts the credential vault       |
| `BETTER_AUTH_SECRET`                 | `openssl rand -base64 32`                                      |
| `BETTER_AUTH_URL`                    | The canonical public origin over HTTPS                         |
| `BLUD_INTERNAL_KEY`                  | Shared secret for scheduled callbacks, at least 32 characters  |
| `BLUD_RUNTIME_BASE_URL`              | OpenAI-compatible API base URL, ending in `/v1` where required |
| `BLUD_RUNTIME_MODEL`                 | Default root-agent model ID accepted by that endpoint          |
| `BLUD_BROWSER_MODEL`                 | Browser-agent model ID accepted by that endpoint               |
| `BLUD_RUNTIME_CONTEXT_WINDOW_TOKENS` | Allocated model context size in tokens                         |

Set `BLUD_RUNTIME_API_KEY` when the endpoint requires authentication. The
endpoint must support streaming chat completions and tool calls for both model
IDs, as well as `GET /models` for model selection. Existing per-user model IDs
are preserved; ensure the new endpoint supports them or have users select
available replacements. Use the context size actually allocated by the model
server. Use TLS for remote endpoints.

Configure the same `BLUD_INTERNAL_KEY` in all processes sending and receiving
scheduled callbacks before deploying this version. Missing keys reject
callbacks; deployments previously using Vercel OIDC must set this key.
Set `BETTER_AUTH_URL` explicitly to the canonical deployment origin; it is no
longer inferred from hosting-provider environment variables. Each isolated
preview or staging environment needs its own origin and internal key, so its
scheduled callbacks cannot target production.

Existing installations that relied on the private Blob installation-secret
record must recover both original values from that record and configure them
in the new secret manager before upgrading. Do not generate replacements:
changing the encryption key without a coordinated rotation can make stored
credentials unreadable, and changing the authentication secret invalidates
sessions. Keep historical keys in the configured keyring during rotation.

Profile memory now uses PostgreSQL. Before upgrading an existing deployment,
stop all old agent processes and scheduled workers so no Blob memory writes can
occur, back up both stores, and apply database migrations. Identify every Blob
store previously used by profile memory, including any `EVE_MEMORY_BLOB_*`
store selected by Eve's automatic backend. Legacy Blob imports require a full
dependency installation (including development dependencies) and access to
Vercel Blob for the migration; normal runtime does not. For each store, set
`PROFILE_MEMORY_MIGRATION_BLOB_STORE_ID` and
`PROFILE_MEMORY_MIGRATION_BLOB_TOKEN` to its ID and read-write token, configure
the target `DATABASE_URL` and `KERNEL_API_KEY`, and run
`pnpm migration:profile-memory`. The token must belong to the specified store.
The command copies and verifies each document; it fails on conflicting
destination content or an empty source, which requires operator investigation.
Do not start the new version until all relevant stores
have been checked and copied. Do not restart old Blob-writing processes after
cutover: rollback requires reconciling new PostgreSQL writes first. Retain the
Blob backups until recovery has been tested.

Browser image artifacts also move to PostgreSQL. While old workers remain
stopped and after applying database migrations, configure
`BROWSER_IMAGE_MIGRATION_BLOB_STORE_ID` and
`BROWSER_IMAGE_MIGRATION_BLOB_TOKEN` for the store containing the existing
artifacts, then run `pnpm migration:browser-images`. It verifies each image's
size, type and content hash before storing it, and fails if any ready image is
unavailable or changed. Keep the Blob backup for rollback; old releases cannot
read images created after cutover without a separate reverse migration.

Slack relay jobs and direct turns now use PostgreSQL. Stop old Slack workers and
HTTP event receivers, back up every old `.jobs` and `.slack-events` directory,
apply the database migrations, and run
`pnpm migration:slack-jobs` once for each old job directory, setting
`BLUD_JOBS_DIR` to that directory. The command copies queued and running files
without deleting them and fails on conflicting job IDs. Run
`pnpm migration:slack-events` for every legacy event-marker directory, setting
`BLUD_SLACK_DEDUPE_DIR` to each directory. It imports old markers without
deleting them; a missing or invalid directory requires investigation. Import all
copies before starting new receivers or workers. Reconcile previously running
jobs before restarting: an interrupted job may already have posted a message and
can be executed again. Do not restart old file-queue workers or receivers after
cutover. PostgreSQL leases fence job state, but Slack message delivery is
at-least-once, not exactly-once. Previously queued Socket Mode turns are legacy
relay jobs and do not retain their original sender; reconcile them before
restarting. Old HTTP turns were marked before execution and could have been
lost on process failure; investigate any unanswered turns before cutover.
Run `pnpm slack:worker` as a continuously supervised process when receiving
Slack events over HTTP.

Google Workspace now uses a first-party OAuth client. Configure
`GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`, register
`https://<your-origin>/api/integrations/google-workspace/callback` as an
authorized redirect URI, and obtain Google's required consent-screen and
sensitive-scope approvals. Users must reconnect their Google accounts after
cutover; existing Vercel Connect grants cannot be imported. Revoke those old
grants in Google or Vercel after users migrate. A failed remote revocation is
reported separately from local disconnection and must be completed in Google.

Required for iMessage:

| Variable                  | Where it comes from                                      |
| ------------------------- | -------------------------------------------------------- |
| `SENDBLUE_API_KEY`        | Sendblue dashboard, API key id                           |
| `SENDBLUE_API_SECRET`     | Sendblue dashboard, API secret                           |
| `SENDBLUE_FROM_NUMBER`    | the Sendblue line, E.164                                 |
| `SENDBLUE_WEBHOOK_SECRET` | a value you generate; Sendblue sends it on every webhook |

Generate the webhook secret with `openssl rand -hex 32`, then add the same value to the Sendblue
webhook configuration so inbound requests carry it.

## 4. Point the provider at the deployment

Sendblue webhook URL: `https://<your-origin>/sendblue/webhook`

The channel answers on that exact path, with no prefix and no extra segment. A POST with the
correct secret is answered 202 for delivery receipts and handled as a message otherwise; a request
with the wrong secret is answered 401, and a production deployment with no configured secret
answers 503.

## 5. Verify in staging before release

- `GET /api/health` returns `200 {"status":"healthy"}` when the database is
  reachable and `503 {"status":"unavailable"}` when it is not.
- Confirm authentication, secret storage, browser execution, and enabled
  integrations work with production-like configuration.
- Text the Sendblue line from an allowlisted number: the first inbound message creates the
  workspace and the reply arrives on the same thread.
- A second number must not see the first workspace, which is what the principal in
  `agent/lib/sendblue/identity.ts` guarantees.
- Verify alerts, logs, database backups, restoration, and rollback before
  enabling public traffic.

## 6. Public pages

The overview, privacy and terms pages needed by the messaging provider live at
https://vectolith.github.io/blud-site/ (repository `vectolith/blud-site`). Point the Sendblue
application at that privacy URL when it asks for one.
