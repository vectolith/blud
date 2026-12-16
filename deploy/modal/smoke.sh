#!/usr/bin/env bash
set -euo pipefail
BASE=https://ganiyusail101--blud-ash-prime-serve.us-east.modal.run
EMAIL="smoke-$(date +%s)@blud.test"
PW="smoke-test-pw-123456"

echo "== register"
REG=$(curl -s -m 400 -w '\n%{http_code}' -X POST "$BASE/v1/auth/register" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}")
echo "$REG" | tail -1
BODY=$(echo "$REG" | sed '$d')
echo "$BODY" | head -c 300; echo
TOKEN=$(echo "$BODY" | jq -r '.token // empty')
echo "token length: ${#TOKEN}"

echo "== me"
curl -s -m 60 -w '\n%{http_code}\n' "$BASE/v1/auth/me" -H "authorization: Bearer $TOKEN" | head -c 400; echo

echo "== login"
curl -s -m 60 -o /dev/null -w '%{http_code}\n' -X POST "$BASE/v1/auth/login" -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}"

echo "== chat (cpu, may be slow)"
T0=$(date +%s)
curl -s -m 400 -w '\n%{http_code}' -X POST "$BASE/v1/chat" -H 'content-type: application/json' -H "authorization: Bearer $TOKEN" -d '{"text":"Say hello in five words."}' > /tmp/chat.out || true
T1=$(date +%s)
echo "took $((T1-T0))s"
tail -1 /tmp/chat.out
sed '$d' /tmp/chat.out | head -c 1200; echo

echo "== chat without token (should be 401)"
curl -s -m 60 -o /dev/null -w '%{http_code}\n' -X POST "$BASE/v1/chat" -H 'content-type: application/json' -d '{"text":"hi"}'

echo "== logout"
curl -s -m 60 -o /dev/null -w '%{http_code}\n' -X POST "$BASE/v1/auth/logout" -H "authorization: Bearer $TOKEN"
echo "== me after logout (should be 401)"
curl -s -m 60 -o /dev/null -w '%{http_code}\n' "$BASE/v1/auth/me" -H "authorization: Bearer $TOKEN"
echo EMAIL=$EMAIL
