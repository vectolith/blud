#!/usr/bin/env bash
# Bring the whole blud stack up on one box: local model, runtime, public tunnel.
# Idempotent: run it again after a reboot. Prints the public URL at the end.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

MODEL="${BLUD_LOCAL_MODEL:-$HOME/models/ash-prime-Q4_K_M.gguf}"
LLAMA="${LLAMA_SERVER:-$HOME/work/llama.cpp/build/bin/llama-server}"
MODEL_PORT="${BLUD_MODEL_PORT:-8081}"
PORT="${BLUD_PORT:-8080}"

say() { printf '\033[36m%s\033[0m\n' "$*"; }

command -v node >/dev/null || { echo "node is required"; exit 1; }

# A scalar ggml build (AVX/AVX2 off) is ~50x slower than an optimized one:
# 0.06 tok/s versus 5 tok/s for the same 8B Q4_K_M model. Warn loudly, because
# the model looks "broken" otherwise - slow, and it times out mid-reply.
CACHE="$(dirname "$(dirname "$LLAMA")")/CMakeCache.txt"
if [ -f "$CACHE" ] && grep -q 'GGML_AVX2:BOOL=OFF' "$CACHE" 2>/dev/null; then
  echo "WARNING: $LLAMA was built without AVX2 (GGML_AVX2=OFF)."
  echo "         Rebuild: cmake -B build -DGGML_NATIVE=ON -DGGML_AVX2=ON && cmake --build build -j\$(nproc)"
fi

say "== runtime =="
[ -d node_modules ] || npm ci
if [ ! -f packages/runtime/dist/src/main.js ]; then
  say "building"
  npm run build
fi

if [ -f "$MODEL" ] && [ -x "$LLAMA" ]; then
  if ! curl -sf -m 2 -o /dev/null "http://127.0.0.1:$MODEL_PORT/health"; then
    say "starting local model on :$MODEL_PORT"
    pkill -f "llama-server.*$MODEL_PORT" 2>/dev/null || true
    # -rea off: Qwen3-style reasoning models spend the token budget inside
    # reasoning_content first, which leaves the visible reply empty when the
    # box is slow. Turn thinking off for serving.
    nohup "$LLAMA" -m "$MODEL" -c 6144 -np 1 -t "$(nproc)" -rea off \
      --host 127.0.0.1 --port "$MODEL_PORT" --alias "$(basename "$MODEL" .gguf)" \
      > /tmp/blud-model.log 2>&1 &
    for _ in $(seq 1 150); do
      curl -sf -m 2 -o /dev/null "http://127.0.0.1:$MODEL_PORT/health" && break
      sleep 2
    done
  fi
else
  echo "no local model at $MODEL - set BLUD_MODEL_BASE_URL to a remote endpoint"
fi

if ! curl -sf -m 2 -o /dev/null "http://127.0.0.1:$PORT/healthz"; then
  say "starting runtime on :$PORT"
  pkill -f "packages/runtime/dist/src/main.js" 2>/dev/null || true
  sleep 1
  set -a; [ -f .env ] && . ./.env; set +a
  nohup node packages/runtime/dist/src/main.js >> /tmp/blud-runtime.log 2>&1 &
  for _ in $(seq 1 30); do
    curl -sf -m 2 -o /dev/null "http://127.0.0.1:$PORT/healthz" && break
    sleep 1
  done
fi

say "== health =="
curl -s -m 5 "http://127.0.0.1:$PORT/healthz" || echo "runtime not answering"
echo

if [ "${BLUD_TUNNEL:-1}" = "1" ] && [ -x "$HOME/work/cf" ]; then
  if ! pgrep -f "cloudflared|/cf tunnel" >/dev/null; then
    say "opening tunnel"
    : > /tmp/blud-tunnel.log
    nohup "$HOME/work/cf" tunnel --config /dev/null --no-autoupdate \
      --url "http://127.0.0.1:$PORT" > /tmp/blud-tunnel.log 2>&1 &
    for _ in $(seq 1 20); do
      URL=$(grep -ho 'https://[a-z0-9-]*\.trycloudflare\.com' /tmp/blud-tunnel.log 2>/dev/null | head -1 || true)
      [ -n "$URL" ] && break
      sleep 2
    done
  fi
fi

URL=$(grep -ho 'https://[a-z0-9-]*\.trycloudflare\.com' /tmp/blud-tunnel.log 2>/dev/null | head -1 || true)

# Fallback: cloudflare quick tunnels are rate limited (HTTP 429 on burst).
if [ -z "$URL" ]; then
  say "cloudflare tunnel unavailable, falling back to localhost.run"
  pkill -f 'ssh .*localhost\.run' 2>/dev/null || true
  : > /tmp/blud-lhr.log
  nohup ssh -o StrictHostKeyChecking=no -o ServerAliveInterval=30 \
    -R 80:127.0.0.1:"$PORT" nokey@localhost.run > /tmp/blud-lhr.log 2>&1 &
  for _ in $(seq 1 20); do
    URL=$(grep -ho 'https://[a-z0-9-]*\(\.app\)\?\.lhr\.life' /tmp/blud-lhr.log 2>/dev/null | head -1 || true)
    [ -n "$URL" ] && break
    sleep 2
  done
fi

if [ -n "$URL" ]; then
  say "public: $URL"
  curl -sf -m 10 -o /dev/null "$URL/healthz" && say "public health: ok" || echo "public health: unreachable"
else
  echo "no tunnel url (see /tmp/blud-tunnel.log and /tmp/blud-lhr.log)"
fi
