#!/usr/bin/env bash
# Bring the blud stack up on one box: local model + runtime.
# Idempotent: run it again after a reboot.
#
# The public tunnel is OPT-IN: pass --tunnel (or BLUD_TUNNEL=1) only
# when you deliberately want this box reachable from the internet.
# Without it, nothing here exposes anything beyond loopback.
#
# Processes are tracked by pidfile under ${BLUD_STACK_DIR:-/tmp/blud-stack};
# a restart stops only the exact pid this script started (verified
# against /proc cmdline), never a pattern-matched stranger.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TUNNEL="${BLUD_TUNNEL:-0}"
for arg in "$@"; do
  case "$arg" in
    --tunnel) TUNNEL=1 ;;
    --no-tunnel) TUNNEL=0 ;;
    -h|--help)
      echo "usage: scripts/stack.sh [--tunnel|--no-tunnel]"
      echo "  --tunnel   also open a public tunnel (cloudflared, else localhost.run)"
      echo "             equivalent to BLUD_TUNNEL=1; default is no tunnel"
      exit 0
      ;;
    *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
  esac
done

MODEL="${BLUD_LOCAL_MODEL:-$HOME/models/ash-prime-Q4_K_M.gguf}"
LLAMA="${LLAMA_SERVER:-$HOME/work/llama.cpp/build/bin/llama-server}"
MODEL_PORT="${BLUD_MODEL_PORT:-8081}"
PORT="${BLUD_PORT:-8080}"
STACK_DIR="${BLUD_STACK_DIR:-/tmp/blud-stack}"
mkdir -p "$STACK_DIR"

say() { printf '\033[36m%s\033[0m\n' "$*"; }
die() { echo "error: $*" >&2; exit 1; }

command -v node >/dev/null || die "node is required (Node 26; see package.json engines)"
command -v curl >/dev/null || die "curl is required"

# Stop the process recorded in a pidfile, but only if it is still the
# process we started (cmdline contains the marker). A stale or reused
# pid is left alone.
stop_recorded() {
  local pidfile="$1" marker="$2" pid=""
  [ -f "$pidfile" ] || return 0
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  rm -f "$pidfile"
  [ -n "$pid" ] || return 0
  if [ -r "/proc/$pid/cmdline" ] && tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$marker"; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    kill -9 "$pid" 2>/dev/null || true
  fi
}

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
    stop_recorded "$STACK_DIR/model.pid" "llama-server"
    # -rea off: Qwen3-style reasoning models spend the token budget inside
    # reasoning_content first, which leaves the visible reply empty when the
    # box is slow. Turn thinking off for serving.
    nohup "$LLAMA" -m "$MODEL" -c 6144 -np 1 -t "$(nproc)" -rea off \
      --host 127.0.0.1 --port "$MODEL_PORT" --alias "$(basename "$MODEL" .gguf)" \
      > "$STACK_DIR/model.log" 2>&1 &
    echo $! > "$STACK_DIR/model.pid"
    healthy=0
    for _ in $(seq 1 150); do
      if curl -sf -m 2 -o /dev/null "http://127.0.0.1:$MODEL_PORT/health"; then healthy=1; break; fi
      sleep 2
    done
    [ "$healthy" = "1" ] || die "local model did not become healthy; see $STACK_DIR/model.log"
  fi
else
  echo "no local model at $MODEL - set BLUD_MODEL_BASE_URL to a remote endpoint"
fi

if ! curl -sf -m 2 -o /dev/null "http://127.0.0.1:$PORT/healthz"; then
  say "starting runtime on :$PORT"
  stop_recorded "$STACK_DIR/runtime.pid" "packages/runtime/dist/src/main.js"
  set -a; [ -f .env ] && . ./.env; set +a
  nohup node packages/runtime/dist/src/main.js >> "$STACK_DIR/runtime.log" 2>&1 &
  echo $! > "$STACK_DIR/runtime.pid"
  healthy=0
  for _ in $(seq 1 30); do
    if curl -sf -m 2 -o /dev/null "http://127.0.0.1:$PORT/healthz"; then healthy=1; break; fi
    sleep 1
  done
  [ "$healthy" = "1" ] || die "runtime did not become healthy; see $STACK_DIR/runtime.log"
fi

say "== health =="
curl -sf -m 5 "http://127.0.0.1:$PORT/healthz" || die "runtime not answering on :$PORT"
echo
say "local: http://127.0.0.1:$PORT"

if [ "$TUNNEL" != "1" ]; then
  echo "tunnel: off (pass --tunnel or BLUD_TUNNEL=1 to expose publicly)"
  exit 0
fi

say "== tunnel (opted in) =="
URL=""
if [ -x "$HOME/work/cf" ]; then
  if [ ! -f "$STACK_DIR/tunnel.pid" ] || ! kill -0 "$(cat "$STACK_DIR/tunnel.pid" 2>/dev/null)" 2>/dev/null; then
    say "opening cloudflare tunnel"
    : > "$STACK_DIR/tunnel.log"
    nohup "$HOME/work/cf" tunnel --config /dev/null --no-autoupdate \
      --url "http://127.0.0.1:$PORT" > "$STACK_DIR/tunnel.log" 2>&1 &
    echo $! > "$STACK_DIR/tunnel.pid"
  fi
  for _ in $(seq 1 20); do
    URL=$(grep -ho 'https://[a-z0-9-]*\.trycloudflare\.com' "$STACK_DIR/tunnel.log" 2>/dev/null | head -1 || true)
    [ -n "$URL" ] && break
    sleep 2
  done
fi

# Fallback: cloudflare quick tunnels are rate limited (HTTP 429 on burst).
if [ -z "$URL" ]; then
  say "cloudflare tunnel unavailable, falling back to localhost.run"
  stop_recorded "$STACK_DIR/lhr.pid" "localhost.run"
  : > "$STACK_DIR/lhr.log"
  # accept-new: trust on first use, refuse a changed host key. Never
  # StrictHostKeyChecking=no, which accepts a MITM silently.
  nohup ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 \
    -R 80:127.0.0.1:"$PORT" nokey@localhost.run > "$STACK_DIR/lhr.log" 2>&1 &
  echo $! > "$STACK_DIR/lhr.pid"
  for _ in $(seq 1 20); do
    URL=$(grep -ho 'https://[a-z0-9-]*\(\.app\)\?\.lhr\.life' "$STACK_DIR/lhr.log" 2>/dev/null | head -1 || true)
    [ -n "$URL" ] && break
    sleep 2
  done
fi

if [ -n "$URL" ]; then
  say "public: $URL"
  curl -sf -m 10 -o /dev/null "$URL/healthz" && say "public health: ok" || die "public health unreachable at $URL/healthz"
else
  die "no tunnel url (see $STACK_DIR/tunnel.log and $STACK_DIR/lhr.log)"
fi
