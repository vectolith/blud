#!/usr/bin/env python3
"""OpenAI-compatible chat-completions server for a Blud student model.

Loads a Qwen3 base model plus its LoRA adapter with transformers/peft on CPU
and serves POST /v1/chat/completions, GET /v1/models and GET /health.

    python3 tools/students/serve.py \
        --base ~/work/models/bases/Qwen3-4B-Instruct-2507 \
        --adapter ~/work/colab-artifacts/ash-prime-adapter \
        --model-id ash-prime-beta-2.0.0 --version "beta 2.0.0" --port 8091
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer

STATE: dict[str, object] = {}


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--base", required=True, help="base model directory")
    p.add_argument("--adapter", default=None, help="PEFT adapter directory")
    p.add_argument("--model-id", required=True)
    p.add_argument("--version", default="")
    p.add_argument("--port", type=int, default=8091)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--max-new-tokens", type=int, default=512)
    p.add_argument("--context", type=int, default=4096)
    p.add_argument("--threads", type=int, default=0)
    return p.parse_args()


def load(args: argparse.Namespace) -> None:
    if args.threads > 0:
        torch.set_num_threads(args.threads)
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() or True else torch.float32
    started = time.time()
    tokenizer = AutoTokenizer.from_pretrained(args.base, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(
        args.base,
        dtype=dtype,
        low_cpu_mem_usage=True,
        device_map="cpu",
    )
    if args.adapter:
        model = PeftModel.from_pretrained(model, args.adapter, is_trainable=False)
    model.eval()
    STATE["tokenizer"] = tokenizer
    STATE["model"] = model
    STATE["load_seconds"] = round(time.time() - started, 2)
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
    started = time.time()
    with torch.inference_mode():
        out = model.generate(
            **inputs,
            max_new_tokens=max_new_tokens,
            do_sample=True,
            temperature=0.7,
            top_p=0.8,
            repetition_penalty=1.05,
            pad_token_id=tokenizer.eos_token_id,
        )
    new_tokens = out[0][inputs["input_ids"].shape[1] :]
    text = tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
    return {
        "text": text,
        "seconds": round(time.time() - started, 2),
        "prompt_tokens": int(inputs["input_ids"].shape[1]),
        "completion_tokens": int(new_tokens.shape[0]),
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *a) -> None:  # quiet access log
        sys.stderr.write("http " + (fmt % a) + "\n")

    def _send(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path.rstrip("/") in ("/health", "/v1/health"):
            return self._send(200, {"status": "ok", "model": STATE.get("model_id")})
        if self.path.rstrip("/") == "/v1/models":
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
        if self.path.rstrip("/") != "/v1/chat/completions":
            return self._send(404, {"error": {"message": "not found"}})
        try:
            length = int(self.headers.get("content-length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            messages = body.get("messages") or []
            if not messages:
                return self._send(400, {"error": {"message": "messages required"}})
            result = complete(
                messages,
                int(body.get("max_tokens") or STATE["max_new_tokens"]),
                int(STATE["context"]),
            )
            return self._send(
                200,
                {
                    "id": "chatcmpl-" + str(int(time.time() * 1000)),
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
                    "blud": {
                        "version": STATE.get("version"),
                        "seconds": result["seconds"],
                    },
                },
            )
        except Exception as error:  # noqa: BLE001 - report, never crash the server
            traceback.print_exc()
            return self._send(500, {"error": {"message": str(error)}})


def main() -> int:
    args = parse_args()
    STATE.update(
        {
            "model_id": args.model_id,
            "version": args.version,
            "max_new_tokens": args.max_new_tokens,
            "context": args.context,
        }
    )
    load(args)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(json.dumps({"event": "listening", "url": f"http://{args.host}:{args.port}/v1"}), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
