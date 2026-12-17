"""
Blud runtime + Ash Prime on Modal: one container, one public URL.

The container runs the Node runtime on 0.0.0.0:8080 (the HTTP/SSE API), and Modal
routes the public *.modal.run URL to that port. The model lives wherever
BLUD_MODEL_BASE_URL (a Modal secret, blud-model-url) points:

  http://127.0.0.1:8081/v1  the image's own llama-server on CPU (the fallback)
  https://<tunnel>/v1       an external GPU host serving ash-prime-Q6_K

When it points at a tunnel the container starts no llama-server at all and is a
pure proxy. SQLite state (accounts, sessions, memories) lives on the
blud-ash-prime-data volume at /data; the volume is committed every 10s, on
SIGTERM/SIGINT, and at exit, so scale-to-zero loses at most ~10s of writes
(and normally none, because shutdown commits first). If either child process
dies, the container exits so Modal restarts it instead of serving broken.

    Deploy from the repo root (all four secrets are required):

      modal secret create blud-ash-prime BLUD_API_KEY=<random hex>
      modal secret create blud-smtp \
          BLUD_SMTP_HOST=smtp-relay.brevo.com BLUD_SMTP_PORT=587 \
          BLUD_SMTP_USER=... BLUD_SMTP_PASS=... \
          BLUD_SMTP_FROM="blud <you@example.com>"
      modal secret create blud-github GITHUB_CLIENT_ID=...
      modal secret create blud-model-url \
          BLUD_MODEL_BASE_URL=http://127.0.0.1:8081/v1
      modal deploy deploy/modal/app.py

REPO_SHA pins the commit the image builds from. It cannot point at the
commit that changes it, so the procedure is: land runtime changes on
main, then a follow-up commit bumps REPO_SHA to that head, then deploy.
CI warns when the pin falls more than a few commits behind main.
"""

from __future__ import annotations

import atexit
import os
import signal
import subprocess
import threading
import time
import urllib.request

import modal

REPO = "https://github.com/vectolith/blud.git"
# Includes Batches 1-5 (tenancy, channels, core, account lifecycle).
# Bump to the Batch 6 head in a follow-up commit before deploying it.
REPO_SHA = "7c8d1068563382e4638d51a5925fc3794c01f1ff"

# CPU build (the runtime container is CPU-only). The Ubuntu binaries need glibc
# 2.38+, hence the trixie-slim base image below (bookworm's 2.36 crashes on
# startup with "GLIBC_2.38 not found"). The tarball is verified against the
# SHA-256 digest GitHub publishes for the release asset (checked
# 2026-12-17); when bumping the version, take the new digest from the
# release API in the same commit, never from memory.
LLAMA_URL = (
    "https://github.com/ggml-org/llama.cpp/releases/download/"
    "b13373/llama-b13373-bin-ubuntu-x64.tar.gz"
)
LLAMA_SHA256 = "768a44402d4e9703e71533fd314de9a211e343cfe1663751ec8cc1f40c38636c"

# Pinned to an immutable Hugging Face revision (not resolve/main) with
# the exact byte size asserted at build time. Revision and size checked
# against the HF API on 2026-12-17.
MODEL_REVISION = "4661a53ddbecc462f5df694248d4536581d68733"
MODEL_URL = (
    "https://huggingface.co/vectolith/ash-prime-GGUF/resolve/"
    + MODEL_REVISION
    + "/ash-prime-Q6_K.gguf"
)
MODEL_SIZE = 6725899264
MODEL_PATH = "/models/ash-prime-Q6_K.gguf"
MODEL_ALIAS = "blud"

app = modal.App("blud-ash-prime")

volume = modal.Volume.from_name("blud-ash-prime-data", create_if_missing=True)

image = (
    # Exact patch tag + digest (Docker Hub, checked 2026-12-17).
    modal.Image.from_registry(
        "node:26.0.0-trixie-slim@sha256:ccd1c33b2876c07564b3fae7f6a5815aa42f71163faf07d00a9907e398d48bdc",
        add_python="3.12",
    )
    .apt_install("git", "curl", "ca-certificates", "libgomp1", "bubblewrap")
    .run_commands(
        "mkdir -p /opt/llama /models",
        # Pinned checkout of the public repo: reproducible builds.
        f"git clone {REPO} /app && cd /app && git checkout {REPO_SHA}",
        "cd /app && npm ci --no-audit --no-fund && npm run build",
        # Download, verify, then extract — never pipe an unverified
        # tarball straight into tar.
        f"curl -fsSL -o /tmp/llama.tar.gz {LLAMA_URL}"
        f" && echo '{LLAMA_SHA256}  /tmp/llama.tar.gz' | sha256sum -c -"
        " && tar xz -C /opt/llama --strip-components=1 -f /tmp/llama.tar.gz"
        " && rm /tmp/llama.tar.gz",
        f"curl -fsSL -o {MODEL_PATH} {MODEL_URL}"
        f" && test \"$(stat -c%s {MODEL_PATH})\" = \"{MODEL_SIZE}\"",
    )
)

_children: list[subprocess.Popen] = []
_committing = threading.Lock()


def _commit(reason: str) -> None:
    """Persist volume writes; serialized so loops/signals cannot overlap."""
    with _committing:
        try:
            volume.commit()
        except Exception as exc:  # noqa: BLE001 - log, never kill the server for this
            print(f"volume commit failed ({reason}):", exc, flush=True)


def _commit_loop() -> None:
    """Persist SQLite writes to the Modal volume while the container is up."""
    while True:
        time.sleep(10)
        _commit("interval")


def _shutdown(signum: int, _frame: object) -> None:
    print(f"received signal {signum}; committing volume and stopping children", flush=True)
    for child in _children:
        if child.poll() is None:
            child.terminate()
    _commit("shutdown")
    raise SystemExit(0)


def _supervise() -> None:
    """If a child dies, exit the container so Modal restarts it.

    Serving with a dead runtime or dead model behind a green URL is
    worse than a restart: /healthz cannot answer for a dead Node, and
    a dead llama-server turns every chat into an error.
    """
    while True:
        time.sleep(2)
        for child in _children:
            code = child.poll()
            if code is not None:
                print(f"child process exited with code {code}; restarting container", flush=True)
                _commit("child-exit")
                os._exit(1)


def _wait_llama(proc: subprocess.Popen, timeout: float = 300.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        code = proc.poll()
        if code is not None:
            print("llama-server exited with code", code, flush=True)
            return False
        try:
            with urllib.request.urlopen("http://127.0.0.1:8081/health", timeout=2):
                return True
        except Exception:
            time.sleep(1)
    print("llama-server did not become healthy in time", flush=True)
    return False


@app.function(
    image=image,
    cpu=2.0,
    memory=12288,
    volumes={"/data": volume},
    secrets=[
        modal.Secret.from_name("blud-ash-prime"),
        modal.Secret.from_name("blud-smtp"),
        modal.Secret.from_name("blud-github"),
        # BLUD_MODEL_BASE_URL: the loopback URL means the local llama-server;
        # a tunnel URL means serve the model from an external GPU instead.
        modal.Secret.from_name("blud-model-url"),
    ],
    timeout=3600,
    scaledown_window=60,
    max_containers=1,
)
# 4 concurrent inputs against 2 llama slots: extra turns queue in the
# runtime's turn gate (also capped at 4 below) instead of piling onto
# a single-slot model. Static/console requests share the same budget,
# which is the honest limit of one 2-core container.
@modal.concurrent(max_inputs=4)
@modal.web_server(8080, startup_timeout=600)
def serve() -> None:
    os.makedirs("/data/workspace", exist_ok=True)

    model_url = os.environ.get("BLUD_MODEL_BASE_URL", "").strip().rstrip("/")
    use_local = model_url == "" or model_url.startswith("http://127.0.0.1")
    if use_local:
        model_url = "http://127.0.0.1:8081/v1"
    # Never log the tunnel URL itself: an unauthenticated model
    # endpoint URL is a bearer capability.
    print("blud model:", "local llama-server" if use_local else "external tunnel", flush=True)

    env = os.environ.copy()
    env.update(
        {
            "BLUD_HOST": "0.0.0.0",
            "BLUD_PORT": "8080",
            "BLUD_DATA_DIR": "/data",
            "BLUD_WORKSPACE_DIR": "/data/workspace",
            "BLUD_DB_PATH": "/data/blud.db",
            "BLUD_MODEL_PROVIDER": "openai",
            "BLUD_MODEL_BASE_URL": model_url,
            "BLUD_MODEL_API_KEY": "",
            "BLUD_MODEL": MODEL_ALIAS,
            "BLUD_MODEL_TIMEOUT_MS": "300000",
            "BLUD_MAX_CONCURRENT_TURNS": "4",
            "BLUD_LOG_FORMAT": "json",
        }
    )

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
    atexit.register(lambda: _commit("exit"))

    if use_local:
        llama = _start_local_llama(env)
        _children.append(llama)
        if not _wait_llama(llama):
            # Fail the container rather than serve chats that error.
            raise RuntimeError("llama-server did not become healthy")

    # The runtime is the process Modal's port 8080 routes to.
    runtime = subprocess.Popen(
        ["node", "packages/runtime/dist/src/main.js"],
        cwd="/app",
        env=env,
    )
    _children.append(runtime)

    threading.Thread(target=_commit_loop, daemon=True).start()
    threading.Thread(target=_supervise, daemon=True).start()


def _start_local_llama(env: dict[str, str]) -> subprocess.Popen:
    """CPU fallback: the image's llama-server on the Q6_K it was built with."""
    threads = str(os.cpu_count() or 2)
    return subprocess.Popen(
        [
            "/opt/llama/llama-server",
            "-m",
            MODEL_PATH,
            # Offloaded to the GPU when there is one; on CPU the flag is ignored.
            "-ngl",
            "99",
            # 2 slots of 16384 tokens (a 32768 total), flash attention and a q8_0
            # KV cache. Eight 4096-token slots overflowed on one chat once a tool
            # result was in the prompt.
            "-c",
            "32768",
            "-np",
            "2",
            "-fa",
            "on",
            "-ctk",
            "q8_0",
            "-ctv",
            "q8_0",
            "--cont-batching",
            "-t",
            threads,
            "-rea",
            "off",
            "--host",
            "127.0.0.1",
            "--port",
            "8081",
            "--alias",
            MODEL_ALIAS,
        ],
        env=env,
    )
