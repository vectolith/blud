# Blud self-hosted go-live checklist

This runbook applies to the current headless Blud runtime. Complete it against
the exact commit being deployed and record the operator, date, environment, and
result for each step. It is an operational checklist, not a claim that every
deployment is production-ready by default.

## Release verification

Use Node.js 22 or newer and install from the lockfile:

```sh
npm ci --no-audit --no-fund
npm run check
```

`npm run check` runs typecheck, build, all tests, and dependency-cruiser. The
repository CI also runs the SQLite restart smoke test on Ubuntu. Record the
release commit and the CI run URL before deploying.

## Deployment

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

The Compose service requires `BLUD_API_KEY`; it does not accept the old
placeholder value. The container runs read-only with a dropped capability set;
only `/app/data`, `/app/workspace`, and `/tmp` are writable. Set
`BLUD_MODEL_PROVIDER`, `BLUD_MODEL_API_KEY`, and `BLUD_MODEL` in `.env` for a
real provider. Do not publish port 8080 directly to the public internet.

### Node and systemd

For a host installation, build from the release commit and install the unit:

```sh
npm ci --no-audit --no-fund
npm run build
sudo install -d -o blud -g blud -m 700 /opt/blud/data /opt/blud/workspace
sudo install -o blud -g blud -m 600 .env /opt/blud/.env
sudo install -m 644 deploy/blud.service /etc/systemd/system/blud.service
sudo systemctl daemon-reload
sudo systemctl enable --now blud.service
curl -fsS http://127.0.0.1:8080/healthz
```

The systemd unit uses a private temporary directory, protects the host
filesystem, and grants write access only to the data and workspace directories.
Place `.env` outside source control and use a reverse proxy for TLS, request
size/rate limits, and any public hostname.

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
  operator endpoints rather than opening the API. Channel senders are not
  yet mapped to accounts (no sender allowlist), so a connected channel still
  acts in the operator scope — do not connect channels you do not control.
- Shell commands run with a scrubbed environment in the account's workspace,
  and `run_code` runs under Node's permission model in a vm context. That is
  capability limitation, not a kernel jail. Use a separate host or stronger
  isolation boundary for untrusted workloads.
- Verify the runtime user owns only its data/workspace paths and cannot write
  source, unit files, or secret directories.

## Export, deletion, backup, and restore

The authenticated operator endpoints are:

- `GET /v1/data/export` exports sessions, scratch state, memories, jobs, and
  channel settings as JSON. Workspace files are intentionally excluded.
- `DELETE /v1/sessions/:id` removes one session and its scratch state.
- `DELETE /v1/data` removes all exported tables and unschedules all jobs. It
  requires `{ "confirmation": "DELETE ALL DATA" }`.

For a consistent file backup, stop the runtime first. Back up both the data
directory and workspace directory, and keep the export beside the backup:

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

Blud does not currently apply automatic retention or deletion policies. The
operator owns retention for sessions, memories, jobs, channel state, logs,
workspace files, exports, and backups. Choose and document periods before
public use, and apply the same periods to backup copies.

The runtime may persist user messages, model replies, tool results, memories,
session metadata, and channel configuration. Publish a deployment-specific
privacy notice describing what is stored, where it is stored, who can access it,
which model/channel providers receive data, and how export/deletion requests are
handled. Publish terms appropriate to the service operator; this repository is
not a hosted service and does not supply legal terms.

## Observability and failure drills

At minimum, monitor `/healthz`, process restarts, disk/inode usage, data and
workspace growth, model latency/errors, failed tool calls, delivery retries,
rate limits, and backup age. Useful checks are:

```sh
systemctl status blud.service
journalctl -u blud.service -n 100 --no-pager
df -h /opt/blud
docker compose ps
docker compose logs --tail=100 blud
```

In staging, exercise restart recovery, scheduler recovery, provider failures,
delivery retries, rate limits, disk-full handling, export, restore, and
deletion. Record expected alerts and the operator responsible for each drill.

## Costs and supported surface

The minimum local smoke configuration uses the `echo` provider and has no model
charge. A real deployment adds model-provider input/output charges, host or
container compute, persistent disk/backups, TLS/proxy service costs, and any
channel-provider fees. Measure one representative workload before setting a
budget.

The supported operator surface is the HTTP/SSE runtime plus explicitly enabled
channel adapters. Optional transports have provider-specific delivery limits and
secrets. The runtime has no end-user UI; accessibility requirements therefore
apply to the operator's proxy, dashboards, and any channel experience.

## Required sign-off

Before public use, record:

- exact commit and passing CI run;
- staging deployment and failure-drill results;
- backup/restore owner and last successful restore;
- export/deletion owner and retention period;
- public hostname/TLS and API-key rotation procedure;
- privacy notice, terms, enabled transports, and cost budget.
