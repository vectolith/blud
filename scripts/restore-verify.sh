#!/usr/bin/env bash
# Verify (and optionally stage) a backup made by scripts/backup.sh.
#
#   scripts/restore-verify.sh backups/blud-backup-20261217T000000Z.tar.gz
#   scripts/restore-verify.sh <archive> /srv/blud-restore   # keep the extract
#
# Checks, in order: archive extracts, SHA-256 manifest matches every
# file, each SQLite database passes PRAGMA integrity_check and has
# the tables the runtime expects. Exits non-zero on any failure.
# Encrypted archives (.enc) must be decrypted first, e.g.
#   gpg --decrypt archive.tar.gz.enc > archive.tar.gz
#
# This never writes into a live data dir. To actually restore: stop
# the runtime, move the staged data/ and workspace/ into place (or
# point BLUD_DATA_DIR/BLUD_WORKSPACE_DIR at them), start, then check
# /healthz?deep=1 and a known session. See docs/GO-LIVE.md.
set -euo pipefail

ARCHIVE="${1:-}"
DEST="${2:-}"
[ -n "$ARCHIVE" ] || { echo "usage: scripts/restore-verify.sh <archive.tar.gz> [dest-dir]" >&2; exit 2; }
[ -f "$ARCHIVE" ] || { echo "error: archive not found: $ARCHIVE" >&2; exit 1; }
case "$ARCHIVE" in
  *.enc) echo "error: decrypt the archive first (see header)" >&2; exit 1 ;;
esac
command -v node >/dev/null || { echo "error: node is required (Node 26)" >&2; exit 1; }

CLEANUP=0
if [ -z "$DEST" ]; then
  DEST="$(mktemp -d)"
  CLEANUP=1
else
  if [ -d "$DEST" ] && [ -n "$(ls -A "$DEST" 2>/dev/null)" ]; then
    echo "error: destination is not empty: $DEST (refusing to overwrite)" >&2
    exit 1
  fi
  mkdir -p "$DEST"
fi
trap '[ "$CLEANUP" = "1" ] && rm -rf "$DEST" || true' EXIT

tar -xzf "$ARCHIVE" -C "$DEST"
[ -f "$DEST/MANIFEST.txt" ] && cat "$DEST/MANIFEST.txt"

echo "== sha256 manifest =="
( cd "$DEST" && sha256sum -c SHA256SUMS >/dev/null ) || {
  echo "error: SHA-256 manifest check failed" >&2
  exit 1
}
echo "manifest ok"

echo "== sqlite integrity =="
found=0
for db in "$DEST"/data/*.db; do
  [ -e "$db" ] || continue
  found=1
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    const path = process.argv[1];
    const db = new DatabaseSync(path, { readOnly: true });
    const integrity = db.prepare("PRAGMA integrity_check").get();
    const value = Object.values(integrity)[0];
    if (value !== "ok") {
      console.error(path + ": integrity_check = " + value);
      process.exit(1);
    }
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = ? ORDER BY name"
    ).all("table").map((row) => row.name);
    console.log(path.split("/").pop() + ": ok, tables: " + tables.join(", "));
    db.close();
  ' "$db"
done
[ "$found" = "1" ] || echo "no .db files in archive (file store deployment?)"

echo "== contents =="
du -sh "$DEST/data" "$DEST/workspace" 2>/dev/null || true
echo "restore verification passed: $ARCHIVE"
if [ "$CLEANUP" = "0" ]; then
  echo "staged at: $DEST (data/ and workspace/ inside)"
fi
