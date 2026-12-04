#!/usr/bin/env python3
"""OpenAI-compatible CPU inference server for a BLUD student adapter.

Example:
    python3 tools/students/serve.py \
        --base ~/work/models/bases/Qwen3-4B-Instruct-2507 \
        --adapter ~/work/colab-artifacts/ash-prime-adapter \
        --model-id ash-prime-beta-2.0.0 --version "beta 2.0.0" --port 8091
"""
from __future__ import annotations

import argparse
import hmac
import ipaddress
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import torch
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer

MAX_REQUEST_BYTES = 1_048_576
STATE: dict[str, object] = {}
GENERATION_LOCK = threading.Lock()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True, help="base model directory")
    parser.add_argument("--adapter", default=None, help="PEFT adapter directory")
    parser.add_argument("--model-id", required=True)
    parser.add_argument("--version", default="")
    parser.add_argument("--port", type=int, default=8091)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--api-key", default=None, help="required when binding beyond loopback")
    parser.add_argument("--max-new-tokens", type=int, default=512)
    parser.add_argument("--context", type=int, default=4096)
    parser.add_argument("--threads", type=int, default=0)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    if args.max_new_tokens < 1 or args.context < 1:
        parser.error("--max-new-tokens and --context must be positive")
    try:
        loopback = ipaddress.ip_address(args.host).is_loopback
    except ValueError:
        loopback = args.host.lower() == "localhost"
    if not loopback and not args.api_key:
        parser.error("--api-key is required when binding to a non-loopback address")
    return args


def load(args: argparse.Namespace) -> None:
    if args.threads > 0:
        torch.set_num_threads(args.threads)
    # This server deliberately loads on CPU; float32 is the portable safe default.
    dtype = torch.float32
    started = time.monotonic()
    tokenizer = AutoTokenizer.from_pretrained(args.base, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(
        args.base,
        torch_dtype=dtype,
        low_cpu_mem_usage=True,
        device_map="cpu",
        trust_remote_code=False,
    )
    if args.adapter:
        model = PeftModel.from_pretrained(model, args.adapter, is_trainable=False)
    model.eval()
    STATE.update(
        {
            "tokenizer": tokenizer,
            "model": model,
            "model_id": args.model_id,
            "version": args.version,
            "max_new_tokens": args.max_new_tokens,
            "context": args.context,
            "api_key": args.api_key,
            "load_seconds": round(time.monotonic() - started, 2),
        }
    )
    print(
        json.dumps(
            {
                "event": "loaded",
                "model_id": args.model_id,
                "version": args.version,
                "base": args.base,
                "adapter": args.adapter,
                "dtype": str(dtype),
                "load_seconds": STATE["load_seconds"],
            }
        ),
        flush=True,
    )


def render(tokenizer, messages: list[dict]) -> str:
    try:
        return tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
    except TypeError:
        return tokenizer.apply_chat_template(
            messages, tokenize=False, add_generation_prompt=True
        )


def complete(messages: list[dict], max_new_tokens: int, context: int) -> dict:
    tokenizer = STATE["tokenizer"]
    model = STATE["model"]
    prompt = render(tokenizer, messages)
    inputs = tokenizer(prompt, return_tensors="pt", truncation=True, max_length=context)
    started = time.monotonic()
    # Most CPU model implementations are not safe for concurrent generate calls.
    with GENERATION_LOCK, torch.inference_mode():
        output = model.generate(
            **inputs,
            max_new_tokens=max_new_tokens,
            do_sample=True,
            temperature=0.7,
            top_p=0.8,
            repetition_penalty=1.05,
            pad_token_id=tokenizer.pad_token_id or tokenizer.eos_token_id,
        )
    generated = output[0][inputs["input_ids"].shape[1] :]
    return {
        "text": tokenizer.decode(generated, skip_special_tokens=True).strip(),
        "seconds": round(time.monotonic() - started, 2),
        "prompt_tokens": int(inputs["input_ids"].shape[1]),
        "completion_tokens": int(generated.shape[0]),
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("http " + (fmt % args) + "\n")

    def _send(self, status: int, payload: dict) -> None:
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(encoded)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(encoded)

    def _authorized(self) -> bool:
        expected = STATE.get("api_key")
        if expected is None:
            return True  # parse_args only permits this on loopback.
        supplied = self.headers.get("authorization", "")
        prefix = "Bearer "
        return supplied.startswith(prefix) and hmac.compare_digest(
            supplied[len(prefix) :], str(expected)
        )

    def do_GET(self) -> None:
        path = urlsplit(self.path).path.rstrip("/")
        if path in ("/health", "/v1/health"):
            return self._send(200, {"status": "ok", "model": STATE.get("model_id")})
        if path == "/v1/models":
            if not self._authorized():
                return self._send(401, {"error": {"message": "unauthorized"}})
            return self._send(
                200,
                {
                    "object": "list",
                    "data": [
                        {
                            "id": STATE.get("model_id"),
                            "object": "model",
                            "owned_by": "vectolith",
                            "version": STATE.get("version"),
                        }
                    ],
                },
            )
        return self._send(404, {"error": {"message": "not found"}})

    def do_POST(self) -> None:
        if urlsplit(self.path).path.rstrip("/") != "/v1/chat/completions":
            return self._send(404, {"error": {"message": "not found"}})
        if not self._authorized():
            return self._send(401, {"error": {"message": "unauthorized"}})
        if self.headers.get("transfer-encoding"):
            return self._send(400, {"error": {"message": "transfer encoding is not supported"}})
        if not self.headers.get("content-type", "").lower().startswith("application/json"):
            return self._send(415, {"error": {"message": "application/json required"}})
        try:
            length = int(self.headers.get("content-length", "0"))
        except ValueError:
            return self._send(400, {"error": {"message": "invalid content length"}})
        if length < 1 or length > MAX_REQUEST_BYTES:
            return self._send(413, {"error": {"message": "request body must be 1 byte to 1 MiB"}})
        try:
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("request must be a JSON object")
            messages = body.get("messages")
            if not isinstance(messages, list) or not messages:
                raise ValueError("messages must be a non-empty array")
            if any(
                not isinstance(message, dict)
                or message.get("role") not in ("system", "user", "assistant")
                or not isinstance(message.get("content"), str)
                for message in messages
            ):
                raise ValueError("each message requires a supported role and string content")
            max_tokens = int(body.get("max_tokens") or STATE["max_new_tokens"])
            if not 1 <= max_tokens <= int(STATE["max_new_tokens"]):
                raise ValueError("max_tokens is outside the configured limit")
            result = complete(messages, max_tokens, int(STATE["context"]))
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError, TypeError) as error:
            return self._send(400, {"error": {"message": str(error)}})
        except Exception:
            self.log_error("inference request failed")
            return self._send(500, {"error": {"message": "inference failed"}})
        return self._send(
            200,
            {
                "id": "chatcmpl-" + str(time.time_ns()),
                "object": "chat.completion",
                "created": int(time.time()),
                "model": STATE.get("model_id"),
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": result["text"]},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": result["prompt_tokens"],
                    "completion_tokens": result["completion_tokens"],
                    "total_tokens": result["prompt_tokens"] + result["completion_tokens"],
                },
                "blud": {"version": STATE.get("version"), "seconds": result["seconds"]},
            },
        )

    def log_error(self, message: str) -> None:
        sys.stderr.write(message + "\n")


def main() -> int:
    args = parse_args()
    load(args)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(
        json.dumps(
            {
                "event": "listening",
                "url": f"http://{args.host}:{args.port}/v1",
                "authentication": "bearer" if args.api_key else "loopback-only",
            }
        ),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
