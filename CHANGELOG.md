# Changelog

All notable changes to blud. Format follows Keep a Changelog; versions
follow SemVer once the first release is tagged (see docs/RELEASING.md).
Until then everything is pre-release: version `0.0.0`, deploy exact
commits, and expect breaking changes between any two of them.

## Unreleased

### Added
- Operator metrics (`GET /v1/metrics`), deep readiness health
  (`GET /healthz?deep=1`), request ids (`x-request-id`) and optional
  structured JSON logging (`BLUD_LOG_FORMAT=json`).
- Automated consistent backups (`scripts/backup.sh`, SQLite
  `VACUUM INTO`, SHA-256 manifest, retention, optional encryption hook)
  and restore verification (`scripts/restore-verify.sh`).
- Docker image now includes the web console and skills, pins Node 26
  by tag + digest, and is smoke-tested in CI; Compose binds loopback
  by default and requires an explicit model provider.
- CI gates: console/shell syntax, root dependency audit, coverage
  report, Modal pin-freshness warning; mobile/native workflows run on
  pull requests; release jobs fail loudly when signing secrets are
  missing (opt-in per dispatch).

### Changed
- Modal deployment: volume commits every 10s and on shutdown, child
  supervision (container restarts instead of serving broken),
  checksum-verified llama.cpp, revision-pinned model, concurrency
  matched to model slots, asserting smoke test that creates no account.
- systemd unit runs as the unprivileged `blud` user with the start
  limit in `[Unit]`; `scripts/stack.sh` tunnel is opt-in only.
- All GitHub Actions pinned to commit SHAs; least-privilege workflow
  permissions and job timeouts throughout.

### Security (audit batches 1–5, landed before this changelog started)
- Tenancy: sessions/memories/jobs/workspaces scoped per account;
  operator-only export/delete/channel toggles; fail-closed auth
  (empty API key authorizes no one; webhooks authenticated by adapter
  signature, not the operator key).
- Tool isolation: scrubbed exec environment, per-account workspaces
  outside the data dir, `run_code` under Node's permission model,
  SSRF and symlink defenses.
- Channel sender trust: per-sender isolated scopes, sender allowlists,
  account-linking fixes (Google pre-hijack, bound GitHub device flow,
  minimal scopes), abuse/cost rate limits.
- Channels: ack-first dispatch with dedupe, adapter repairs across
  Slack/Discord/Teams/WhatsApp/Twilio/Linear/iMessage/Sendblue.
- Core: per-session locking, crash-safe persistence, token-budget
  compaction, scheduler validation, store locking/repair.
- Account lifecycle: password reset, account deletion cascade,
  opt-in chat sharing, local-first mobile history.
