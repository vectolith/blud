# Blud self-hosted go-live checklist

This runbook applies to the current headless Blud runtime. Complete it against
the exact commit being deployed and record the operator, date, environment, and
result for each step. It is an operational checklist, not a claim that every
deployment is production-ready by default.

## Release verification

Use Node.js 26 or newer (package.json `engines`; CI and the Docker image pin 26) and install from the lockfile:

```sh
npm ci --no-audit --no-fund
npm run check
```

`npm run check` runs typecheck, build, all tests, dependency-cruiser, and
console/shell syntax checks. CI runs typecheck, build, tests and
dependency-cruiser, plus a SQLite restart smoke. (A Docker image smoke,
root `npm audit` and a coverage gate are not in CI yet — run
`npm run check:coverage` locally; see docs/DEVELOPMENT.md.) Record the release
commit and the CI run URL before deploying. Releases follow
docs/RELEASING.md; until the first tagged release, deploy an exact commit.

## Deployment

No payment method available? `docs/FREE-DEPLOY.md` is the free,
no-card route (Render free web service via the `render.yaml`
blueprint + Groq's free model API), with its limits stated plainly —
sleep after idle and an ephemeral disk that resets accounts on
redeploy. The options below are for hosts you control.

### Docker Compose

Copy the template, set a unique API key, and keep the file private:

```sh
cp .env.example .env
openssl rand -hex 32
chmod 600 .env
docker compose --env-file .env up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8080/healthz
```

The Compose service requires `BLUD_API_KEY` and an explicit
`BLUD_MODEL_PROVIDER` (there is no silent echo default; set `echo` only for
a local smoke test). The image includes the web console and skills, runs
as a non-root user, read-only with a dropped capability set; only
`/app/data`, `/app/workspace`, and `/tmp` are writable. The port binds
loopback by default (`BLUD_BIND` overrides) — put a TLS reverse proxy in
front for public use rather than publishing 8080 directly.

### Node and systemd

For a host installation, build from the release commit and install the unit:

```sh
npm ci --no-audit --no-fund
npm run build
sudo useradd --system --home-dir /opt/blud --shell /usr/sbin/nologin blud
sudo install -d -o blud -g blud -m 700 /opt/blud/data /opt/blud/workspace
sudo install -o blud -g blud -m 600 .env /opt/blud/.env
sudo install -m 644 deploy/blud.service /etc/systemd/system/blud.service
sudo systemctl daemon-reload
sudo systemctl enable --now blud.service
curl -fsS http://127.0.0.1:8080/healthz
```

The systemd unit runs as the unprivileged `blud` user/group (never root —
the agent runs shell commands), with a private temporary directory, a
protected host filesystem, and write access only to the data and workspace
directories. Its start limit (10 starts in 5 minutes, in `[Unit]`) surfaces
crash loops instead of restarting forever. Place `.env` outside source
control (mode 600, owned by root or blud) and use a reverse proxy for TLS,
request size/rate limits, and any public hostname. Verify the installed
Node is 26+ (`node --version`); the unit calls `/usr/bin/node`.

## Security and network boundary

- Keep API keys, model credentials, and channel secrets in a secret manager or a
  mode-600 environment file; never commit them.
- Bind to loopback when the runtime is local. When it must be reachable by a
  proxy, set a non-empty `BLUD_API_KEY`, restrict the firewall, and terminate
  TLS at the proxy.
- Two principals exist: the operator (`BLUD_API_KEY`, when set) and signed-in
  accounts. Sessions, memories, jobs and workspaces are scoped per account;
  operator/legacy/channel sessions are operator-only. Data export/deletion
  and channel toggles are operator-only, and an empty `BLUD_API_KEY` disables
  operator endpoints rather than opening the API. Channel senders run in
  isolated per-sender scopes (never an account's, never the operator's);
  set `BLUD_CHANNEL_ALLOWLIST` per channel to restrict who may talk to it
  at all — startup warns for every enabled channel without one.
- Shell commands and `run_code` run with a scrubbed environment in the
  account's workspace, inside a bubblewrap jail where a working `bwrap`
  is available (workspace-only filesystem, namespaces unshared; exec
  network off unless `BLUD_EXEC_NETWORK=1`, `run_code` never networked).
  Where bubblewrap is unavailable or blocked by container policy, exec
  is refused in production unless `BLUD_ALLOW_UNJAILED=1` explicitly
  opts in; then it runs unjailed (host filesystem and network
  reachable) and `run_code` relies on Node's permission model alone —
  and unjailed subprocesses (exec, terminal, dev server, git,
  `run_code`) are operator-only: signed-in accounts get 403. The
  runtime logs the mode in force. Network-capable children are
  egress-proxy-filtered (private/loopback/metadata destinations
  blocked for cooperative tools; raw-socket/DNS bypass remains — see
  docs/DEVELOPMENT.md). Verify the jail engaged on your host, and use
  a separate host or stronger isolation for untrusted workloads.
- Verify the runtime user owns only its data/workspace paths and cannot write
  source, unit files, or secret directories.

## Export, deletion, backup, and restore

The authenticated operator endpoints are:

- `GET /v1/data/export` exports sessions, scratch state, memories, jobs, and
  channel settings as JSON. Workspace files are intentionally excluded.
  Operational state in the `runtime_state` table (webhook dedupe keys,
  rate-limit windows, idempotency records — keys hashed, entries TTL-pruned)
  is also excluded from the export; it persists across restarts so retries
  and abuse budgets survive them, and it is not user data to hand back.
- `DELETE /v1/sessions/:id` removes one session, its scratch state, and any
  stored idempotency responses for it.
- `DELETE /v1/data` removes all exported tables plus `runtime_state` and
  unschedules all jobs. It requires an explicit confirmation value in
  the request body (see the runtime source).

Automated backups are the default: `scripts/backup.sh` is safe to run
while the runtime is up (SQLite databases are snapshotted with
`VACUUM INTO`, never copied live), writes a SHA-256-manifested archive of
data + workspace, prunes to `BLUD_BACKUP_KEEP` archives, and can encrypt
through `BLUD_BACKUP_ENCRYPT_CMD` (e.g. gpg/age). On ephemeral-disk
hosts the runtime's own encrypted GitHub snapshot (v2: databases +
capped workspace files, `BLUD_BACKUP_GITHUB_*`) is the equivalent —
see docs/FREE-DEPLOY.md "Persistence". Schedule it and copy
archives off the box:

```sh
# /etc/cron.d/blud-backup (or a systemd timer)
17 3 * * * blud BLUD_DATA_DIR=/opt/blud/data BLUD_WORKSPACE_DIR=/opt/blud/workspace BLUD_BACKUP_DIR=/var/backups/blud /opt/blud/scripts/backup.sh
```

Verify every archive before trusting it, and drill the restore:

```sh
scripts/restore-verify.sh /var/backups/blud/blud-backup-<stamp>.tar.gz
scripts/restore-verify.sh /var/backups/blud/blud-backup-<stamp>.tar.gz /srv/blud-restore
```

The verifier checks the manifest and runs SQLite `integrity_check`; it
never writes into a live data dir. To restore: stop the runtime, move the
staged `data/` and `workspace/` into place (or point the env at them),
start, then check deep health with the operator key
(`curl -fsS -H "x-blud-key: $BLUD_API_KEY" http://127.0.0.1:8080/healthz?deep=1`;
403 without the key is expected) and a known session/memory.

Manual fallback (stop-the-world): back up both directories and keep the
export beside the backup:

```sh
curl -fsS -H "x-blud-key: $BLUD_API_KEY" \
  http://127.0.0.1:8080/v1/data/export > "export-$(date -u +%Y%m%dT%H%M%SZ).json"
sudo systemctl stop blud.service
tar -C /opt/blud -czf blud-backup-$(date -u +%Y%m%dT%H%M%SZ).tar.gz data workspace
sudo systemctl start blud.service
```

For Compose, use `docker compose stop blud`, copy the named volumes with a
temporary helper container, then start the service again. Do not copy a live
SQLite database or FileStore JSONL files while they are being written.

To verify a restore, restore into an empty staging data/workspace directory,
start the exact release commit, check `/healthz`, call `/v1/data/export`, and
confirm a known session and memory are present. Keep the original backup until
that verification succeeds. Test deletion separately and confirm that the
export no longer contains the deleted records.

## Retention, privacy, and terms

Blud does not apply automatic retention to sessions, memories or workspace
files: they live until the account deletes them (account deletion cascades
sessions, memories, jobs, connections, workspace and shared turns) or the
operator deletes all data. Chat sharing is opt-in; turning it off deletes
previously shared turns. The operator still owns retention for logs,
exports, and backups — choose and document periods before public use, set
`BLUD_BACKUP_KEEP` to match, and apply the same periods to off-box copies.

Shared turns recorded before account ids were stored cannot be
attributed to an account, so opt-out and account deletion cannot
remove them; an operator-side offline purge is available for
deployments that predate account ids (see the scripts directory).

The runtime may persist user messages, model replies, tool results, memories,
session metadata, and channel configuration. Publish a deployment-specific
privacy notice describing what is stored, where it is stored, who can access it,
which model/channel providers receive data, and how export/deletion requests are
handled. Publish terms appropriate to the service operator; this repository is
not a hosted service and does not supply legal terms.

## Observability and failure drills

At minimum, monitor `/healthz?deep=1` (readiness: store + model; shallow
`/healthz` is liveness only) — deep health is operator-only, so the
monitor must send the operator key header
(`-H "x-blud-key: $BLUD_API_KEY"`, key from your secret store, never
committed) or it will only ever see 403s. Also monitor process
restarts, disk/inode usage, data and workspace growth, model
latency/errors, failed tool calls, delivery retries,
rate limits, and backup age. `GET /v1/metrics` with the operator key gives
counts (accounts/sessions/jobs, request counters, and turn/tool counters
that cover HTTP, webhook, cron and Slack-socket turns alike, model usage,
socket state); `BLUD_LOG_FORMAT=json` makes logs pipeline-ready, and every
response carries an `x-request-id` that appears in the request log line.
Alert on deep-health 503s, 5xx rate, tool-error rate, and backup age —
there is no built-in alerting, so wire these to your own monitor. Useful checks are:

```sh
curl -fsS -H "x-blud-key: $BLUD_API_KEY" http://127.0.0.1:8080/healthz?deep=1
systemctl status blud.service
journalctl -u blud.service -n 100 --no-pager
df -h /opt/blud
docker compose ps
docker compose logs --tail=100 blud
```

In staging, exercise restart recovery, scheduler recovery, provider failures,
delivery retries, rate limits, disk-full handling, export, restore, and
deletion. Record expected alerts and the operator responsible for each drill.

## Email deliverability

Verification and password-reset codes are the gate to account creation, so
mail must actually arrive. The runtime speaks plain SMTP
(`BLUD_SMTP_HOST/PORT/USER/PASS/FROM`); deliverability is DNS + provider
reputation, not code:

- Send from a domain you control, through a provider (Brevo, SES, Postmark,
  …) or a correctly configured host — not a bare VPS IP.
- Publish SPF authorizing the provider, DKIM signing with the provider's
  selector, and a DMARC record (start `p=none` with reporting, tighten to
  `quarantine`/`reject` once aligned). Align the `From:` domain with all
  three.
- Keep the From name/address stable (`blud <you@example.com>`); monitor
  bounces/complaints at the provider; a sudden volume spike from
  registration abuse will burn the domain — the built-in rate limits help,
  but watch the provider dashboard after launch.
- Test the full loop (register → code → verify, password reset) from
  Gmail/Outlook/iCloud addresses before public use, and re-test after any
  DNS or provider change.

## Costs and supported surface

The minimum local smoke configuration uses the `echo` provider and has no model
charge. A real deployment adds model-provider input/output charges, host or
container compute, persistent disk/backups, TLS/proxy service costs, and any
channel-provider fees. Measure one representative workload before setting a
budget.

The supported surface is the HTTP/SSE runtime, the bundled web console, the
mobile app, and explicitly enabled channel adapters. Optional transports
have provider-specific delivery limits and secrets. The iMessage channel is
hosted by Sendblue (no Mac needed) and needs `SENDBLUE_API_KEY`,
`SENDBLUE_API_SECRET`, `SENDBLUE_FROM_NUMBER` and `SENDBLUE_WEBHOOK_SECRET`
set on the host before it registers; it is disabled by default. Accessibility applies to
the console and mobile app as shipped; there is no automated accessibility
gate in CI yet, so check keyboard/screen-reader flows manually per release.

## Required sign-off

Before public use, record:

- exact commit and passing CI run;
- staging deployment and failure-drill results;
- backup/restore owner and last successful restore;
- export/deletion owner and retention period;
- public hostname/TLS and API-key rotation procedure;
- privacy notice, terms, enabled transports, and cost budget.
