#!/usr/bin/env bash
# Consistent backup of blud state: data dir + workspace, safe to run
# while the runtime is up. SQLite databases are copied with
# VACUUM INTO (a transactionally consistent snapshot, WAL included),
# never by copying live .db/-wal files. Everything else is copied
# as-is. The archive carries a SHA-256 manifest that
# scripts/restore-verify.sh checks before anyone trusts it.
#
#   scripts/backup.sh
#   BLUD_DATA_DIR=/opt/blud/data BLUD_WORKSPACE_DIR=/opt/blud/workspace \
#     BLUD_BACKUP_DIR=/var/backups/blud scripts/backup.sh
#
# Environment:
#   BLUD_DATA_DIR       default ./data
#   BLUD_WORKSPACE_DIR  default ./workspace
#   BLUD_BACKUP_DIR     default ./backups
#   BLUD_BACKUP_KEEP    archives to retain, default 14 (oldest pruned)
#   BLUD_BACKUP_ENCRYPT_CMD
#                       optional command that reads the tar.gz on stdin
#                       and writes ciphertext on stdout, e.g.
#                       "gpg --batch --yes --encrypt -r you@example.com"
#                       or "age -r age1...". The archive is stored as
#                       .tar.gz.enc and the manifest inside still
#                       verifies after decryption. Test your restore
#                       path before relying on this.
#
# Schedule it (cron/systemd timer) and copy archives off the box;
# a backup on the same disk is a snapshot, not a backup. See
# docs/GO-LIVE.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${BLUD_DATA_DIR:-$ROOT/data}"
WORKSPACE_DIR="${BLUD_WORKSPACE_DIR:-$ROOT/workspace}"
BACKUP_DIR="${BLUD_BACKUP_DIR:-$ROOT/backups}"
KEEP="${BLUD_BACKUP_KEEP:-14}"

command -v node >/dev/null || { echo "error: node is required (Node 26)" >&2; exit 1; }
[ -d "$DATA_DIR" ] || { echo "error: data dir not found: $DATA_DIR" >&2; exit 1; }
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/data" "$STAGE/workspace"

# SQLite snapshots first: every *.db in the data dir (blud.db,
# accounts.db, connections.db). VACUUM INTO refuses to overwrite, so
# the target must not exist — the staging dir guarantees that.
for db in "$DATA_DIR"/*.db; do
  [ -e "$db" ] || continue
  name="$(basename "$db")"
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    const [src, dest] = process.argv.slice(1);
    const db = new DatabaseSync(src, { readOnly: true });
    db.prepare("VACUUM INTO ?").run(dest);
    db.close();
  ' "$db" "$STAGE/data/$name"
done

# The rest of the data dir (training shares, file store, …), minus the
# live database files and their WAL sidecars, which the snapshots
# above replace.
( cd "$DATA_DIR" && tar cf - --exclude='*.db' --exclude='*.db-wal' --exclude='*.db-shm' . ) \
  | ( cd "$STAGE/data" && tar xf - )

if [ -d "$WORKSPACE_DIR" ]; then
  ( cd "$WORKSPACE_DIR" && tar cf - . ) | ( cd "$STAGE/workspace" && tar xf - )
fi

{
  echo "created: $STAMP"
  echo "dataDir: $DATA_DIR"
  echo "workspaceDir: $WORKSPACE_DIR"
  if git -C "$ROOT" rev-parse HEAD >/dev/null 2>&1; then
    echo "git: $(git -C "$ROOT" rev-parse HEAD)"
  fi
} > "$STAGE/MANIFEST.txt"
( cd "$STAGE" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS )

ARCHIVE="$BACKUP_DIR/blud-backup-$STAMP.tar.gz"
if [ -n "${BLUD_BACKUP_ENCRYPT_CMD:-}" ]; then
  # Operator-supplied encryption hook: stdin tar.gz, stdout ciphertext.
  tar -czf - -C "$STAGE" . | eval "$BLUD_BACKUP_ENCRYPT_CMD" > "$ARCHIVE.enc.tmp"
  mv "$ARCHIVE.enc.tmp" "$ARCHIVE.enc"
  ARCHIVE="$ARCHIVE.enc"
else
  tar -czf "$ARCHIVE.tmp" -C "$STAGE" .
  mv "$ARCHIVE.tmp" "$ARCHIVE"
fi
chmod 600 "$ARCHIVE"
echo "backup: $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"

# Retention: keep the newest $KEEP archives, prune the rest.
( shopt -s nullglob
  archives=( "$BACKUP_DIR"/blud-backup-*.tar.gz "$BACKUP_DIR"/blud-backup-*.tar.gz.enc )
  [ "${#archives[@]}" -gt 0 ] && ls -1t "${archives[@]}" ) \
  | tail -n "+$((KEEP + 1))" \
  | while IFS= read -r old; do
      echo "pruning: $old"
      rm -f "$old"
    done
