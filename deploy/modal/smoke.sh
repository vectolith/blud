#!/usr/bin/env bash
# Asserting smoke test against the live Modal deployment. Every check
# must pass or the script exits non-zero; nothing here is print-only.
#
# Default run creates NO account and sends NO chat (registration now
# requires an emailed verification code, so a throwaway sign-up can
# neither complete nor be cleaned up). It checks deep health, the
# console, and that unauthenticated API access is refused.
#
# Deep health is operator-only, so the operator key is required:
#   BLUD_SMOKE_BASE=https://... BLUD_API_KEY=... bash deploy/modal/smoke.sh
# (BLUD_API_KEY = the deployment's operator key; never commit a real one.)
#
# Optional, with a pre-verified throwaway account:
#   BLUD_SMOKE_EMAIL=... BLUD_SMOKE_PASSWORD=... bash deploy/modal/smoke.sh
# adds login + me + one chat turn + logout. Add BLUD_SMOKE_DELETE=1 to
# also delete that account afterwards (destructive; throwaway only).
set -euo pipefail

BASE="${BLUD_SMOKE_BASE:?set BLUD_SMOKE_BASE to your deployment URL, e.g. https://<workspace>--blud-ash-prime-serve.modal.run}"
BASE="${BASE%/}"
: "${BLUD_API_KEY:?set BLUD_API_KEY to the deployment operator key (deep health is operator-only; without it /healthz?deep=1 answers 403)}"


fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

# status <method> <path> [curl args...] -> prints "code<TAB>body-file"
BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT
request() {
  local method="$1" path="$2"; shift 2
  curl -sS -m 120 -o "$BODY_FILE" -w '%{http_code}' -X "$method" "$BASE$path" "$@"
}

echo "== deep health (store + model, operator key required)"
code="$(request GET '/healthz?deep=1' -H "x-blud-key: $BLUD_API_KEY")"
[ "$code" = "200" ] || fail "GET /healthz?deep=1 -> $code: $(cat "$BODY_FILE")"
grep -q '"ok":true' "$BODY_FILE" || fail "deep health not ok: $(cat "$BODY_FILE")"
pass "deep health"

echo "== console"
code="$(request GET /)"
[ "$code" = "200" ] || fail "GET / -> $code"
grep -qi '<title>blud' "$BODY_FILE" || fail "console HTML missing blud title"
pass "console"

echo "== unauthenticated API is refused"
code="$(request POST /v1/chat -H 'content-type: application/json' -d '{"text":"hi"}')"
[ "$code" = "401" ] || fail "POST /v1/chat without token -> $code (want 401)"
code="$(request GET /v1/metrics)"
[ "$code" = "401" ] || fail "GET /v1/metrics without token -> $code (want 401)"
pass "unauthenticated refusal"

if [ -z "${BLUD_SMOKE_EMAIL:-}" ] || [ -z "${BLUD_SMOKE_PASSWORD:-}" ]; then
  echo "smoke passed (no account checks: set BLUD_SMOKE_EMAIL/BLUD_SMOKE_PASSWORD to include them)"
  exit 0
fi

echo "== login + me + chat (pre-verified throwaway account)"
code="$(request POST /v1/auth/login -H 'content-type: application/json' \
  -d "{\"email\":\"$BLUD_SMOKE_EMAIL\",\"password\":\"$BLUD_SMOKE_PASSWORD\"}")"
[ "$code" = "200" ] || fail "login -> $code: $(cat "$BODY_FILE")"
TOKEN="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token||""))' < "$BODY_FILE")"
[ -n "$TOKEN" ] || fail "login returned no token"

code="$(request GET /v1/auth/me -H "authorization: Bearer $TOKEN")"
[ "$code" = "200" ] || fail "me -> $code"

T0=$(date +%s)
code="$(curl -sS -m 400 -o "$BODY_FILE" -w '%{http_code}' -X POST "$BASE/v1/chat" \
  -H 'content-type: application/json' -H "authorization: Bearer $TOKEN" \
  -d '{"text":"Say hello in five words."}')"
T1=$(date +%s)
[ "$code" = "200" ] || fail "chat -> $code: $(cat "$BODY_FILE")"
grep -q '"reply":"[^"]' "$BODY_FILE" || fail "chat reply empty: $(cat "$BODY_FILE")"
pass "login/me/chat ($((T1-T0))s)"

if [ "${BLUD_SMOKE_DELETE:-0}" = "1" ]; then
  echo "== delete throwaway account"
  code="$(request DELETE /v1/account -H 'content-type: application/json' \
    -H "authorization: Bearer $TOKEN" \
    -d "{\"password\":\"$BLUD_SMOKE_PASSWORD\",\"confirmation\":\"DELETE\"}")"
  [ "$code" = "200" ] || fail "account delete -> $code: $(cat "$BODY_FILE")"
  pass "account deleted"
else
  code="$(request POST /v1/auth/logout -H "authorization: Bearer $TOKEN")"
  [ "$code" = "204" ] || fail "logout -> $code"
  code="$(request GET /v1/auth/me -H "authorization: Bearer $TOKEN")"
  [ "$code" = "401" ] || fail "me after logout -> $code (want 401)"
  pass "logout revokes token"
fi

echo "smoke passed"
