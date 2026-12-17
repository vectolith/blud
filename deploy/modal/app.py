"""
Blud runtime + Ash Prime on Modal: one container, one public URL.

The container runs two processes:

  llama-server  127.0.0.1:8081  serving ash-prime-Q6_K with llama.cpp on a T4 GPU
  node          0.0.0.0:8080    packages/runtime/dist/src/main.js (the HTTP/SSE API)

Modal routes the public *.modal.run URL to port 8080. The model is baked into the
image, so a cold container only has to load it from disk. SQLite state (accounts,
sessions, memories) lives on the blud-ash-prime-data volume at /data.

    Deploy from the repo root:

      modal secret create blud-ash-prime BLUD_API_KEY=<random hex>
      modal secret create blud-smtp \
          BLUD_SMTP_HOST=smtp-relay.brevo.com BLUD_SMTP_PORT=587 \
          BLUD_SMTP_USER=... BLUD_SMTP_PASS=... \
          BLUD_SMTP_FROM="blud <you@example.com>"
      modal deploy deploy/modal/app.py
"""

from __future__ import annotations

import os
import subprocess
import threading
import time
import urllib.request

import modal

REPO = "https://github.com/vectolith/blud.git"
REPO_SHA = "f5470d16ed071974a7848336f076727a9e67c6ad"

# CUDA 12.8 build plus its bundled CUDA runtime libraries (libggml and friends
# sit beside llama-server in /opt/llama, found through its $ORIGIN rpath).
LLAMA_URL = (
    "https://github.com/ggml-org/llama.cpp/releases/download/"
    "b13373/llama-b13373-bin-ubuntu-cuda-12.8-x64.tar.gz"
)
CUDART_URL = (
    "https://github.com/ggml-org/llama.cpp/releases/download/"
    "b13373/cudart-llama-b13373-bin-ubuntu-cuda-12.8-x64.tar.gz"
)
MODEL_URL = (
    "https://huggingface.co/vectolith/ash-prime-GGUF/resolve/main/"
    "ash-prime-Q6_K.gguf"
)
MODEL_PATH = "/models/ash-prime-Q6_K.gguf"
MODEL_ALIAS = "ash-prime-Q6_K"

app = modal.App("blud-ash-prime")

volume = modal.Volume.from_name("blud-ash-prime-data", create_if_missing=True)

image = (
    modal.Image.from_registry("node:26-bookworm-slim", add_python="3.12")
    .apt_install("git", "curl", "ca-certificates", "libgomp1")
    .run_commands(
        "mkdir -p /opt/llama /models",
        # Pinned checkout of the public repo: reproducible builds.
        f"git clone {REPO} /app && cd /app && git checkout {REPO_SHA}",
        "cd /app && npm ci --no-audit --no-fund && npm run build",
        f"curl -fsSL {LLAMA_URL} | tar xz -C /opt/llama --strip-components=1",
        f"curl -fsSL {CUDART_URL} | tar xz -C /opt/llama --strip-components=1",
        f"curl -fsSL -o {MODEL_PATH} {MODEL_URL}",
    )
)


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


def _commit_loop() -> None:
    """Persist SQLite writes to the Modal volume while the container is up."""
    while True:
        time.sleep(30)
        try:
            volume.commit()
        except Exception as exc:  # noqa: BLE001 - a failed commit must not kill the server
            print("volume commit failed:", exc, flush=True)


@app.function(
    image=image,
    gpu="T4",
    cpu=2.0,
    memory=12288,
    volumes={"/data": volume},
    secrets=[
        modal.Secret.from_name("blud-ash-prime"),
        modal.Secret.from_name("blud-smtp"),
    ],
    timeout=3600,
    scaledown_window=60,
    max_containers=1,
)
@modal.concurrent(max_inputs=8)
@modal.web_server(8080, startup_timeout=600)
def serve() -> None:
    os.makedirs("/data/workspace", exist_ok=True)

    env = os.environ.copy()
    env.update(
        {
            "BLUD_HOST": "0.0.0.0",
            "BLUD_PORT": "8080",
            "BLUD_DATA_DIR": "/data",
            "BLUD_WORKSPACE_DIR": "/data/workspace",
            "BLUD_DB_PATH": "/data/blud.db",
            "BLUD_MODEL_PROVIDER": "openai",
            "BLUD_MODEL_BASE_URL": "http://127.0.0.1:8081/v1",
            "BLUD_MODEL_API_KEY": "",
            "BLUD_MODEL": MODEL_ALIAS,
            "BLUD_MODEL_TIMEOUT_MS": "300000",
        }
    )

    threads = str(os.cpu_count() or 2)
    llama = subprocess.Popen(
        [
            "/opt/llama/llama-server",
            "-m",
            MODEL_PATH,
            # Every layer on the T4; the rest is a CPU fallback.
            "-ngl",
            "99",
            # 8 parallel slots, each with its own 4096-token window, so eight
            # people can stream at once. Flash attention + a q8_0 KV cache keep
            # the cache at ~72 KB/token (~2.4 GB for all 32768 tokens), which
            # fits the 16 GB T4 beside the 6.73 GB of Q6_K weights.
            "-c",
            "32768",
            "-np",
            "8",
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
    _wait_llama(llama)

    # The runtime is the process Modal's port 8080 routes to.
    subprocess.Popen(
        ["node", "packages/runtime/dist/src/main.js"],
        cwd="/app",
        env=env,
    )

    threading.Thread(target=_commit_loop, daemon=True).start()
