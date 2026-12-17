import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, registerMemoryTools } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

async function harness(env: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "blud-batch6-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL_PROVIDER: "echo",
      ...env
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const logs: string[] = [];
  const sent: { email: string; code: string }[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: (message) => logs.push(message),
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    base,
    logs,
    sent,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

const operator = { authorization: "Bearer operator-key" };

test("metrics is operator-only and counts turns", async () => {
  const h = await harness();
  try {
    assert.equal((await fetch(h.base + "/v1/metrics")).status, 401);

    // A signed-in account is not the operator.
    const register = await fetch(h.base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "metrics@example.com", password: "correct horse battery" })
    });
    assert.equal(register.status, 202);
    const verify = await fetch(h.base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "metrics@example.com", code: h.sent.at(-1)?.code ?? "" })
    });
    assert.equal(verify.status, 200);
    const { token } = (await verify.json()) as { token: string };
    assert.equal(
      (await fetch(h.base + "/v1/metrics", { headers: { authorization: "Bearer " + token } })).status,
      403
    );

    const chat = await fetch(h.base + "/v1/chat", {
      method: "POST",
      headers: { ...operator, "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" })
    });
    assert.equal(chat.status, 200, await chat.clone().text());

    const res = await fetch(h.base + "/v1/metrics", { headers: operator });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.accounts, 1);
    assert.equal(body.turns, 1);
    assert.equal(body.turnErrors, 0);
    assert.ok(Number(body.requests) >= 4);
    assert.ok(Number(body.sessions) >= 1);
    assert.equal(typeof body.uptimeSeconds, "number");
  } finally {
    await h.close();
  }
});

test("request id is propagated, minted, and sanitized", async () => {
  const h = await harness();
  try {
    const supplied = await fetch(h.base + "/healthz", { headers: { "x-request-id": "trace-123.abc" } });
    assert.equal(supplied.headers.get("x-request-id"), "trace-123.abc");

    const minted = await fetch(h.base + "/healthz");
    assert.match(minted.headers.get("x-request-id") ?? "", /^req_/);

    const hostile = await fetch(h.base + "/healthz", {
      headers: { "x-request-id": "bad id with spaces" }
    });
    assert.match(hostile.headers.get("x-request-id") ?? "", /^req_/);
  } finally {
    await h.close();
  }
});

test("deep health probes store and model; shallow stays dependency-free", async () => {
  const ok = await harness();
  try {
    const shallow = await fetch(ok.base + "/healthz");
    assert.equal(shallow.status, 200);
    assert.equal(((await shallow.json()) as { checks?: unknown }).checks, undefined);

    const deep = await fetch(ok.base + "/healthz?deep=1");
    assert.equal(deep.status, 200);
    const body = (await deep.json()) as {
      ok: boolean; model?: string;
      checks: { store: { ok: boolean; detail?: string }; model: { ok: boolean; detail?: string }; backup: { ok: boolean } };
    };
    assert.equal(body.ok, true);
    assert.equal(body.checks.store.ok, true);
    assert.equal(body.checks.model.ok, true);
    assert.equal(body.checks.backup.ok, true);
    // Public deep health: ok booleans only, no model/detail leak.
    assert.equal(body.model, undefined);
    assert.equal(body.checks.store.detail, undefined);
    assert.equal(body.checks.model.detail, undefined);
    const op = (await (await fetch(ok.base + "/healthz?deep=1", {
      headers: { authorization: "Bearer operator-key" }
    })).json()) as { model?: string; checks: { model: { detail?: string } } };
    assert.equal(typeof op.model, "string");
    assert.equal(typeof op.checks.model.detail, "string");
  } finally {
    await ok.close();
  }

  // Model endpoint down: deep health is 503, shallow is still 200.
  const down = await harness({
    BLUD_MODEL_PROVIDER: "openai",
    BLUD_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
    BLUD_MODEL: "unreachable"
  });
  try {
    assert.equal((await fetch(down.base + "/healthz")).status, 200);
    const deep = await fetch(down.base + "/healthz?deep=1");
    assert.equal(deep.status, 503);
    const body = (await deep.json()) as { ok: boolean; checks: { model: { ok: boolean } } };
    assert.equal(body.ok, false);
    assert.equal(body.checks.model.ok, false);
  } finally {
    await down.close();
  }
});

test("BLUD_LOG_FORMAT=json emits structured request lines without bodies", async () => {
  const h = await harness({ BLUD_LOG_FORMAT: "json" });
  try {
    const res = await fetch(h.base + "/healthz?deep=1", { headers: { "x-request-id": "json-1" } });
    assert.equal(res.status, 200);
    await res.text();
    // The finish handler logs after the response flushes; give it a tick.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const line = h.logs.find((entry) => entry.includes('"requestId":"json-1"'));
    assert.ok(line, "expected a structured request log line, got: " + h.logs.join(" | "));
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed.msg, "request");
    assert.equal(parsed.method, "GET");
    assert.equal(parsed.path, "/healthz");
    assert.equal(parsed.status, 200);
    assert.equal(typeof parsed.ms, "number");
  } finally {
    await h.close();
  }
});
