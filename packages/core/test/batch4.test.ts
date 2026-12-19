import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Agent, sanitizeHistory, type SessionRecord } from "@blud/core/agent.js";
import { assertBootConfig, loadConfig } from "@blud/core/config.js";
import {
  ModelHttpError,
  normalizeCompletion,
  OpenAICompatibleModel,
  ScriptedModel,
  type Completion,
  type ModelProvider,
  type ModelRequest
} from "@blud/core/model.js";
import { cronMatches, Scheduler, validateCronExpression } from "@blud/core/scheduler.js";
import { FileStore, type Store } from "@blud/core/store.js";
import { SqliteStore } from "@blud/core/store_sqlite.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerGitHubTools } from "@blud/core/tools/github.js";
import { registerMemoryTools } from "@blud/core/tools/memory.js";
import { registerSkillTools } from "@blud/core/tools/skills-tools.js";
import { SkillRegistry } from "@blud/skills";

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

interface Harness {
  dir: string;
  store: FileStore;
  tools: ToolRegistry;
  agent: Agent;
  cleanup: () => Promise<void>;
}

async function harness(
  provider: ModelProvider,
  options: { env?: Record<string, string>; skills?: SkillRegistry; store?: Store } = {}
): Promise<Harness> {
  const dir = await tempDir("blud-batch4-");
  const store = (options.store as FileStore) ?? new FileStore(join(dir, "store"));
  await store.init();
  const tools = new ToolRegistry();
  const config = loadConfig({
    BLUD_DATA_DIR: dir,
    BLUD_WORKSPACE_DIR: join(dir, "ws"),
    ...(options.env ?? {})
  });
  const agent = new Agent({
    config,
    store,
    tools,
    provider,
    skills: options.skills ?? new SkillRegistry([])
  });
  return {
    dir,
    store,
    tools,
    agent,
    cleanup: async () => {
      await store.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  };
}

/** Provider that replays completions and records every request. */
function recordingProvider(script: (Completion | Error)[]): {
  provider: ModelProvider;
  requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  const queue = [...script];
  return {
    requests,
    provider: {
      name: "recording",
      async complete(request) {
        requests.push(request);
        const next = queue.shift();
        if (!next) return { content: "done", toolCalls: [] };
        if (next instanceof Error) throw next;
        return next;
      }
    }
  };
}

const toolCall = (id: string, name: string, args: unknown): Completion => ({
  content: "",
  toolCalls: [{ id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) }]
});

/* ---------------------------------------------------------- per-session lock */

test("concurrent turns on one session serialize without losing history", async () => {
  let active = 0;
  let maxActive = 0;
  const slow: ModelProvider = {
    name: "slow",
    async complete(request) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      const last = [...request.messages].reverse().find((m) => m.role === "user");
      return { content: "reply to " + last?.content, toolCalls: [] };
    }
  };
  const h = await harness(slow);
  try {
    const session = await h.agent.createSession("api");
    await Promise.all([
      h.agent.run(session.id, "one", () => undefined),
      h.agent.run(session.id, "two", () => undefined),
      h.agent.run(session.id, "three", () => undefined)
    ]);
    assert.equal(maxActive, 1, "same-session turns never overlap");
    const stored = await h.agent.getSession(session.id);
    assert.deepEqual(
      stored?.messages.map((m) => m.content),
      ["one", "reply to one", "two", "reply to two", "three", "reply to three"]
    );
  } finally {
    await h.cleanup();
  }
});

test("turns on different sessions run in parallel", async () => {
  // Deterministic barrier, not a timing window: each completion waits
  // until both are inside (or a generous deadline), so a loaded CI
  // runner scheduling one turn late cannot fake serialization.
  let active = 0;
  let maxActive = 0;
  let release!: () => void;
  const bothInside = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow: ModelProvider = {
    name: "slow",
    async complete() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (active === 2) release();
      await Promise.race([
        bothInside,
        new Promise((resolve) => setTimeout(resolve, 5000))
      ]);
      active -= 1;
      return { content: "ok", toolCalls: [] };
    }
  };
  const h = await harness(slow);
  try {
    const a = await h.agent.createSession("api");
    const b = await h.agent.createSession("api");
    await Promise.all([
      h.agent.run(a.id, "x", () => undefined),
      h.agent.run(b.id, "y", () => undefined)
    ]);
    assert.equal(maxActive, 2);
  } finally {
    await h.cleanup();
  }
});

test("sessionFor is atomic: concurrent first contact creates one session", async () => {
  const h = await harness(new ScriptedModel([]));
  try {
    const [a, b, c] = await Promise.all([
      h.agent.sessionFor("slack", "C1", [], "channel:slack:U1"),
      h.agent.sessionFor("slack", "C1", [], "channel:slack:U1"),
      h.agent.sessionFor("slack", "C1", [], "channel:slack:U2")
    ]);
    assert.equal(a.id, b.id);
    assert.notEqual(a.id, c.id);
    assert.equal((await h.agent.listSessions()).length, 2);
  } finally {
    await h.cleanup();
  }
});

/* ----------------------------------------------------- crash-safe persistence */

test("user message, tool step and each result are durable before the next step", async () => {
  const dir = await tempDir("blud-crash-");
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const seen: string[] = [];
  const tools = new ToolRegistry();
  let sessionId = "";
  tools.register({
    name: "probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    async run() {
      const stored = await store.get<SessionRecord>("sessions", sessionId);
      seen.push("tool sees: " + stored?.messages.map((m) => m.role).join(","));
      return { ok: true };
    }
  });
  const provider: ModelProvider = {
    name: "probe",
    calls: 0,
    async complete() {
      const stored = await store.get<SessionRecord>("sessions", sessionId);
      seen.push("model sees: " + stored?.messages.map((m) => m.role).join(","));
      this.calls += 1;
      return this.calls === 1
        ? toolCall("c1", "probe", {})
        : { content: "finished", toolCalls: [] };
    }
  } as ModelProvider & { calls: number };
  const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
  const agent = new Agent({ config, store, tools, provider, skills: new SkillRegistry([]) });
  try {
    const session = await agent.createSession("api");
    sessionId = session.id;
    await agent.run(session.id, "go", () => undefined);
    assert.deepEqual(seen, [
      "model sees: user",
      "tool sees: user,assistant",
      "model sees: user,assistant,tool"
    ]);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failing store on the error path never throws out of run()", async () => {
  const dir = await tempDir("blud-flaky-");
  const inner = new FileStore(join(dir, "store"));
  await inner.init();
  let puts = 0;
  const flaky: Store = {
    init: () => inner.init(),
    put: async (table, value) => {
      puts += 1;
      // Fail the final-answer persist and the error-path persist.
      if (puts >= 3) throw new Error("disk full");
      return inner.put(table, value);
    },
    get: (table, id) => inner.get(table, id),
    list: (table, options) => inner.list(table, options),
    remove: (table, id) => inner.remove(table, id),
    compact: (table) => inner.compact(table),
    drop: (table) => inner.drop(table),
    close: () => inner.close(),
    findSession: (lookup) => inner.findSession(lookup)
  };
  const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
  const agent = new Agent({
    config,
    store: flaky,
    tools: new ToolRegistry(),
    provider: new ScriptedModel([{ content: "answer", toolCalls: [] }]),
    skills: new SkillRegistry([])
  });
  try {
    const session = await agent.createSession("api"); // put 1
    const events = await agent.run(session.id, "hi", () => undefined); // put 2 user, put 3 fails
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "answer"));
    // The reply already went out: no generic error card stacked on
    // top of it (duplication bug) — the turn just closes, and the
    // raw store failure never reaches chat.
    assert.ok(!events.some((e) => e.type === "error"), "no duplicate error after final reply");
    assert.ok(events.some((e) => e.type === "turn_end" && e.finishReason === "error_after_reply"));
    assert.ok(!JSON.stringify(events).includes("disk full"));
  } finally {
    await inner.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ poisoned repair */

test("normalizeCompletion fixes ids, arguments and nameless calls", () => {
  const normalized = normalizeCompletion({
    content: null as unknown as string,
    toolCalls: [
      { id: "", name: "a", arguments: { x: 1 } as unknown as string },
      { id: "dup", name: "b", arguments: null as unknown as string },
      { id: "dup", name: "c", arguments: "{}" },
      { id: "x", name: "  ", arguments: "{}" }
    ]
  });
  assert.equal(normalized.content, "");
  assert.equal(normalized.toolCalls.length, 3);
  assert.equal(normalized.toolCalls[0]?.arguments, '{"x":1}');
  assert.equal(normalized.toolCalls[1]?.arguments, "{}");
  const ids = normalized.toolCalls.map((c) => c.id);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.every((id) => id.length > 0));
});

test("sanitizeHistory repairs orphans, missing results and duplicate ids", () => {
  const repaired = sanitizeHistory([
    { role: "tool", content: "orphan", toolCallId: "nope", name: "x" },
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "c1", name: "a", arguments: "{}" },
        { id: "c1", name: "b", arguments: "{}" },
        { id: "c2", name: "c", arguments: "{}" }
      ]
    },
    { role: "tool", content: "result a", toolCallId: "c1", name: "a" },
    { role: "tool", content: "result b", toolCallId: "c1", name: "b" }
    // c2 has no result: synthesized error expected.
  ]);
  assert.equal(repaired[0]?.role, "user");
  const assistant = repaired.find((m) => m.role === "assistant");
  const callIds = assistant?.toolCalls?.map((c) => c.id) ?? [];
  assert.equal(new Set(callIds).size, 3);
  const results = repaired.filter((m) => m.role === "tool");
  assert.deepEqual(results.map((r) => r.toolCallId), callIds);
  assert.match(results[2]?.content ?? "", /not recorded/);
});

test("a poisoned stored session recovers on the next turn", async () => {
  const { provider, requests } = recordingProvider([{ content: "recovered", toolCalls: [] }]);
  const h = await harness(provider);
  try {
    const session = await h.agent.createSession("api");
    const stored = await h.agent.getSession(session.id);
    assert.ok(stored);
    stored.messages = [
      { role: "user", content: "before" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "exec", arguments: "{}" }]
      }
      // crash: no tool result
    ];
    await h.store.put("sessions", stored);
    const events = await h.agent.run(session.id, "again", () => undefined);
    assert.ok(events.some((e) => e.type === "turn_end"));
    const sent = requests[0]?.messages ?? [];
    const toolMessages = sent.filter((m) => m.role === "tool");
    assert.equal(toolMessages.length, 1);
    assert.match(toolMessages[0]?.content ?? "", /not recorded/);
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------------- dedupe */

test("dedupe: read after write is fresh, failures retry, true loops stop", async () => {
  const files = new Map<string, string>([["a.txt", "old"]]);
  let reads = 0;
  let flakyCalls = 0;
  const { provider, requests } = recordingProvider([
    toolCall("1", "fs_read", { path: "a.txt" }),
    toolCall("2", "fs_write", { path: "a.txt", content: "new" }),
    toolCall("3", "fs_read", { path: "a.txt" }),
    toolCall("4", "flaky", {}),
    toolCall("5", "flaky", {}),
    { content: "done", toolCalls: [] }
  ]);
  const h = await harness(provider);
  try {
    h.tools.register({
      name: "fs_read",
      description: "read",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      async run(args) {
        reads += 1;
        return files.get(String(args.path)) ?? "";
      }
    });
    h.tools.register({
      name: "fs_write",
      description: "write",
      parameters: { type: "object", properties: {} },
      async run(args) {
        files.set(String(args.path), String(args.content));
        return { ok: true };
      }
    });
    h.tools.register({
      name: "flaky",
      description: "fails once",
      parameters: { type: "object", properties: {} },
      async run() {
        flakyCalls += 1;
        if (flakyCalls === 1) throw new Error("boom");
        return { ok: true };
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "go", () => undefined);
    const results = events.filter((e) => e.type === "tool_result");
    assert.equal(reads, 2, "read after write re-executed");
    assert.match(results[2]?.type === "tool_result" ? results[2].result : "", /new/);
    assert.equal(flakyCalls, 2, "failed call was retryable");
    assert.ok(requests.length >= 6);
  } finally {
    await h.cleanup();
  }
});

test("dedupe: identical read-only repeats return cache, then tools disable with honest prompt", async () => {
  let executions = 0;
  const { provider, requests } = recordingProvider([
    toolCall("1", "fs_read", { path: "a.txt" }),
    toolCall("2", "fs_read", '{"path":  "a.txt"}'), // canonical-equal
    toolCall("3", "fs_read", { path: "a.txt" }),
    toolCall("4", "fs_read", { path: "a.txt" }),
    { content: "final answer", toolCalls: [] }
  ]);
  const h = await harness(provider);
  try {
    h.tools.register({
      name: "fs_read",
      description: "read",
      parameters: { type: "object", properties: {} },
      async run() {
        executions += 1;
        return { pong: executions };
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "go", () => undefined);
    assert.equal(executions, 1);
    const results = events.filter((e) => e.type === "tool_result");
    assert.match(results[1]?.type === "tool_result" ? results[1].result : "", /cached result/);
    assert.match(results[1]?.type === "tool_result" ? results[1].result : "", /pong/);
    // After the second repeat, the next step carries no tools and the
    // system prompt says so instead of listing/urging them.
    const disabled = requests.find((r) => r.tools.length === 0);
    assert.ok(disabled, "a no-tools step happened");
    const system = disabled.messages[0]?.content ?? "";
    assert.match(system, /No tools are available/);
    assert.doesNotMatch(system, /Tools you can call/);
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "final answer"));
  } finally {
    await h.cleanup();
  }
});


test("dedupe: identical writes are never deduped and invalidate cached reads", async () => {
  let writes = 0;
  let reads = 0;
  const { provider } = recordingProvider([
    toolCall("1", "fs_read", { path: "a.txt" }),
    toolCall("2", "fs_write", { path: "a.txt", content: "x" }),
    toolCall("3", "fs_write", { path: "a.txt", content: "x" }),
    toolCall("4", "fs_write", { path: "a.txt", content: "x" }),
    toolCall("5", "fs_read", { path: "a.txt" }),
    { content: "done", toolCalls: [] }
  ]);
  const h = await harness(provider);
  try {
    h.tools.register({
      name: "fs_read",
      description: "read",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      async run() {
        reads += 1;
        return { reads };
      }
    });
    h.tools.register({
      name: "fs_write",
      description: "write",
      parameters: { type: "object", properties: {} },
      async run() {
        writes += 1;
        return { writes };
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "go", () => undefined);
    assert.equal(writes, 3, "every identical write executed (a repeat may be intended)");
    assert.equal(reads, 2, "write invalidated the cached read");
    const results = events.filter((e) => e.type === "tool_result");
    assert.ok(
      results.every((e) => e.type !== "tool_result" || !/cached result/.test(e.result)),
      "no result served from cache"
    );
  } finally {
    await h.cleanup();
  }
});

/* --------------------------------------------------------------- compaction */

test("token-budget compaction bounds context and stored history", async () => {
  const { provider, requests } = recordingProvider([{ content: "ok", toolCalls: [] }]);
  const h = await harness(provider, {
    env: { BLUD_MAX_CONTEXT_TOKENS: "2000", BLUD_MAX_CONTEXT_MESSAGES: "40" }
  });
  try {
    const session = await h.agent.createSession("api");
    const stored = await h.agent.getSession(session.id);
    assert.ok(stored);
    stored.messages = Array.from({ length: 120 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: "message " + i + " " + "x".repeat(400)
    }));
    await h.store.put("sessions", stored);
    await h.agent.run(session.id, "latest question", () => undefined);
    const sent = requests[0]?.messages ?? [];
    const sentChars = sent.reduce((sum, m) => sum + m.content.length, 0);
    assert.ok(sentChars < 2000 * 4 + 4000, "sent context bounded, got " + sentChars);
    assert.ok(sent.some((m) => m.content.startsWith("Earlier in this conversation")));
    const after = await h.agent.getSession(session.id);
    assert.ok((after?.messages.length ?? 999) < 120, "stored history pruned");
    assert.ok(after?.messages.some((m) => m.content.startsWith("Earlier in this conversation")));
  } finally {
    await h.cleanup();
  }
});

test("provider context-overflow retries once at half budget", async () => {
  const { provider, requests } = recordingProvider([
    new Error("model request failed: 400 maximum context length exceeded"),
    { content: "shrunk ok", toolCalls: [] }
  ]);
  const h = await harness(provider);
  try {
    const session = await h.agent.createSession("api");
    const stored = await h.agent.getSession(session.id);
    assert.ok(stored);
    stored.messages = Array.from({ length: 60 }, (_, i) => ({
      role: "user" as const,
      content: "m" + i + " " + "y".repeat(2000)
    }));
    await h.store.put("sessions", stored);
    const events = await h.agent.run(session.id, "hi", () => undefined);
    assert.equal(requests.length, 2);
    const firstChars = (requests[0]?.messages ?? []).reduce((s, m) => s + m.content.length, 0);
    const secondChars = (requests[1]?.messages ?? []).reduce((s, m) => s + m.content.length, 0);
    assert.ok(secondChars < firstChars, "retry sent a smaller context");
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "shrunk ok"));
  } finally {
    await h.cleanup();
  }
});

test("Groq 413 ITPM rejection retries once compacted, second request smaller", async () => {
  const groq413 = new ModelHttpError(
    413,
    '{"error":{"message":"Request too large for model `qwen/qwen3.8-27b` on input tokens per minute (ITPM): Limit 7000, Requested 7923","type":"tokens","code":"rate_limit_exceeded"}}',
    null
  );
  const { provider, requests } = recordingProvider([groq413, { content: "shrunk ok", toolCalls: [] }]);
  const h = await harness(provider, { env: { BLUD_MAX_CONTEXT_TOKENS: "3000" } });
  try {
    const session = await h.agent.createSession("api");
    const stored = await h.agent.getSession(session.id);
    assert.ok(stored);
    stored.messages = Array.from({ length: 40 }, (_, i) => ({
      role: "user" as const,
      content: "m" + i + " " + "y".repeat(1500)
    }));
    await h.store.put("sessions", stored);
    const events = await h.agent.run(session.id, "hi", () => undefined);
    assert.equal(requests.length, 2);
    const chars = (r: ModelRequest) => r.messages.reduce((sum, m) => sum + m.content.length, 0);
    assert.ok(chars(requests[1] as ModelRequest) < chars(requests[0] as ModelRequest));
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "shrunk ok"));
    assert.ok(!events.some((e) => e.type === "error"));
  } finally {
    await h.cleanup();
  }
});

test("persistent 413 surfaces friendly error, not raw provider JSON", async () => {
  const groq413 = () =>
    new ModelHttpError(413, '{"error":{"code":"rate_limit_exceeded","message":"Request too large"}}', null);
  const { provider, requests } = recordingProvider([groq413(), groq413(), groq413()]);
  const h = await harness(provider);
  try {
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "hi", () => undefined);
    assert.equal(requests.length, 3, "initial + half-budget + quarter-budget retries");
    const error = events.find((e) => e.type === "error");
    assert.ok(error && error.type === "error");
    assert.match(error.message, /too large to process/);
    assert.doesNotMatch(error.message, /rate_limit_exceeded|\{"error"/);
  } finally {
    await h.cleanup();
  }
});

test("429 with retry-after 0 retries compacted and succeeds", async () => {
  const { provider, requests } = recordingProvider([
    new ModelHttpError(429, '{"error":{"message":"rate limit"}}', "0"),
    { content: "after wait ok", toolCalls: [] }
  ]);
  const h = await harness(provider);
  try {
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "hi", () => undefined);
    assert.equal(requests.length, 2);
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "after wait ok"));
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------- model client */

function sseResponse(frames: string[]): Response {
  return new Response(frames.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

const modelOptions = {
  baseUrl: "http://127.0.0.1:9/v1",
  apiKey: "k",
  model: "m",
  maxTokens: 100,
  retries: 2,
  backoffMs: 1
};

test("streaming: multi-line data, unindexed fragments stay separate calls", async () => {
  const fetchFn = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n',
      // Pretty-printed JSON split across data: lines.
      'data: {"choices":[{"delta":\ndata: {"content":"lo"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"a","function":{"name":"one","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"b","function":{"name":"two","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
      "data: [DONE]\n\n"
    ]);
  const model = new OpenAICompatibleModel({ ...modelOptions, fetchFn: fetchFn as typeof fetch });
  const deltas: string[] = [];
  const completion = await model.completeStreaming(
    { messages: [{ role: "user", content: "hi" }], tools: [] },
    (text) => deltas.push(text)
  );
  assert.equal(completion.content, "hello");
  assert.deepEqual(deltas, ["hel", "hello"], "deltas are cumulative");
  assert.deepEqual(
    completion.toolCalls.map((c) => c.name),
    ["one", "two"]
  );
});

test("streaming: error chunk and empty stream throw instead of blank success", async () => {
  const errorModel = new OpenAICompatibleModel({
    ...modelOptions,
    fetchFn: (async () =>
      sseResponse(['data: {"error":{"message":"overloaded"}}\n\n'])) as typeof fetch
  });
  await assert.rejects(
    errorModel.completeStreaming({ messages: [], tools: [] }, () => undefined),
    /overloaded/
  );
  const emptyModel = new OpenAICompatibleModel({
    ...modelOptions,
    fetchFn: (async () => sseResponse(["data: [DONE]\n\n"])) as typeof fetch
  });
  await assert.rejects(
    emptyModel.completeStreaming({ messages: [], tools: [] }, () => undefined),
    /without any choices/
  );
});

test("streaming: retry before any delta, never after", async () => {
  let calls = 0;
  const flaky = new OpenAICompatibleModel({
    ...modelOptions,
    fetchFn: (async () => {
      calls += 1;
      if (calls === 1) return new Response("busy", { status: 503 });
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ]);
    }) as typeof fetch
  });
  const completion = await flaky.completeStreaming({ messages: [], tools: [] }, () => undefined);
  assert.equal(completion.content, "ok");
  assert.equal(calls, 2);

  let callsAfterDelta = 0;
  const midFail = new OpenAICompatibleModel({
    ...modelOptions,
    fetchFn: (async () => {
      callsAfterDelta += 1;
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
        'data: {"error":{"message":"died mid-stream"}}\n\n'
      ]);
    }) as typeof fetch
  });
  await assert.rejects(
    midFail.completeStreaming({ messages: [], tools: [] }, () => undefined),
    /died mid-stream/
  );
  assert.equal(callsAfterDelta, 1, "no retry after a delta was emitted");
});

test("non-streaming: error payload and missing choices throw", async () => {
  const errorModel = new OpenAICompatibleModel({
    ...modelOptions,
    fetchFn: (async () =>
      new Response(JSON.stringify({ error: { message: "bad model" } }), { status: 200 })) as typeof fetch
  });
  await assert.rejects(errorModel.complete({ messages: [], tools: [] }), /bad model/);
  const emptyModel = new OpenAICompatibleModel({
    ...modelOptions,
    fetchFn: (async () => new Response(JSON.stringify({ choices: [] }), { status: 200 })) as typeof fetch
  });
  await assert.rejects(emptyModel.complete({ messages: [], tools: [] }), /no choices/);
});

test("model timeouts: first-byte and idle are separate", async () => {
  const hang = (async (_url: string, init: { signal: AbortSignal }) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    })) as unknown as typeof fetch;
  const firstByte = new OpenAICompatibleModel({
    ...modelOptions,
    retries: 0,
    firstByteTimeoutMs: 30,
    timeoutMs: 60000,
    fetchFn: hang
  });
  await assert.rejects(firstByte.complete({ messages: [], tools: [] }), /first-byte timeout/);

  const stallStream = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')
          );
          // Then silence: idle timeout must fire.
        }
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    )) as typeof fetch;
  const idle = new OpenAICompatibleModel({
    ...modelOptions,
    retries: 0,
    firstByteTimeoutMs: 60000,
    timeoutMs: 30,
    fetchFn: stallStream
  });
  await assert.rejects(
    idle.completeStreaming({ messages: [], tools: [] }, () => undefined),
    /idle timeout/
  );
});

test("finishReason length appends a truncation notice and rides turn_end", async () => {
  const { provider } = recordingProvider([
    { content: "partial answer", toolCalls: [], finishReason: "length" }
  ]);
  const h = await harness(provider);
  try {
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "hi", () => undefined);
    const message = events.find((e) => e.type === "message" && e.message.role === "assistant");
    assert.match(message?.type === "message" ? message.message.content : "", /length limit/);
    const end = events.find((e) => e.type === "turn_end");
    assert.equal(end?.type === "turn_end" ? end.finishReason : "", "length");
  } finally {
    await h.cleanup();
  }
});

test("usage accumulates across steps into turn_end", async () => {
  const { provider } = recordingProvider([
    {
      ...toolCall("1", "ping", {}),
      usage: { inputTokens: 100, outputTokens: 10 }
    },
    { content: "done", toolCalls: [], usage: { inputTokens: 150, outputTokens: 20 } }
  ]);
  const h = await harness(provider);
  try {
    h.tools.register({
      name: "fs_read",
      description: "read",
      parameters: { type: "object", properties: {} },
      async run() {
        return { pong: true };
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "go", () => undefined);
    const end = events.find((e) => e.type === "turn_end");
    assert.deepEqual(end?.type === "turn_end" ? end.usage : undefined, {
      inputTokens: 250,
      outputTokens: 30
    });
  } finally {
    await h.cleanup();
  }
});

test("maxSteps exhaustion synthesizes a final answer", async () => {
  const { provider, requests } = recordingProvider([
    toolCall("1", "ping", {}),
    { content: "synthesized from results", toolCalls: [] }
  ]);
  const h = await harness(provider, { env: { BLUD_MAX_STEPS: "1" } });
  try {
    h.tools.register({
      name: "fs_read",
      description: "read",
      parameters: { type: "object", properties: {} },
      async run() {
        return { pong: true };
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "go", () => undefined);
    assert.ok(
      events.some((e) => e.type === "message" && e.message.content === "synthesized from results")
    );
    assert.equal(requests[1]?.tools.length, 0, "synthesis step has no tools");
  } finally {
    await h.cleanup();
  }
});

test("turn deadline aborts a hung provider with a clear error", async () => {
  const hanging: ModelProvider = {
    name: "hanging",
    complete(request) {
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true
        });
      });
    }
  };
  const h = await harness(hanging, { env: { BLUD_TURN_TIMEOUT_MS: "50" } });
  try {
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "hi", () => undefined);
    assert.ok(events.some((e) => e.type === "error" && /took too long, so I stopped it/.test(e.message)));
  } finally {
    await h.cleanup();
  }
});

test("system prompt: stable prefix, timestamp last, always-loaded skills active", async () => {
  const skills = new SkillRegistry([
    {
      name: "always-skill",
      description: "always on",
      instructions: "ALWAYS INSTRUCTIONS",
      functions: [],
      loadWhen: "always"
    }
  ]);
  const { provider, requests } = recordingProvider([{ content: "ok", toolCalls: [] }]);
  const h = await harness(provider, { skills });
  try {
    const session = await h.agent.createSession("api");
    await h.agent.run(session.id, "hi", () => undefined);
    const system = requests[0]?.messages[0]?.content ?? "";
    assert.match(system, /ALWAYS INSTRUCTIONS/);
    assert.ok(system.indexOf("Current time") > system.indexOf("ALWAYS INSTRUCTIONS"));
    assert.ok(system.trimEnd().match(/Current time \(UTC\): \S+$/));
  } finally {
    await h.cleanup();
  }
});

/* ---------------------------------------------------------------- scheduler */

test("cron validation rejects bad expressions in every field", () => {
  for (const bad of [
    "0 25 * * *",
    "0 8 * * monx",
    "0 8 32 * *",
    "0 8 * 13 *",
    "0 8 * * 8",
    "*/0 * * * *",
    "5-2 * * * *",
    "0 8 * *",
    "0 8 * * * extra",
    "0 8 * FOO *",
    "1/2/3 * * * *",
    ", * * * *"
  ]) {
    assert.throws(() => validateCronExpression(bad), Error, bad);
    const scheduler = new Scheduler();
    assert.throws(() => scheduler.schedule("j", bad, async () => undefined), Error, bad);
  }
  for (const good of ["0 8 * * MON-FRI", "0 8 1 JAN *", "2/5 * * * *", "0 8 * * 5-7", "0 8 * * */7"]) {
    validateCronExpression(good);
  }
});

test("cron day-of-week 7 folds correctly in ranges and steps; names work", () => {
  const friday = new Date("2026-03-06T12:00:00"); // Friday
  const saturday = new Date("2026-03-07T12:00:00");
  const sunday = new Date("2026-03-08T12:00:00");
  const monday = new Date("2026-03-09T12:00:00");
  assert.equal(cronMatches("0 12 * * 5-7", friday), true);
  assert.equal(cronMatches("0 12 * * 5-7", saturday), true);
  assert.equal(cronMatches("0 12 * * 5-7", sunday), true);
  assert.equal(cronMatches("0 12 * * 5-7", monday), false);
  assert.equal(cronMatches("0 12 * * 0-7", monday), true);
  assert.equal(cronMatches("0 12 * * */7", sunday), true);
  assert.equal(cronMatches("0 12 * * */7", monday), false);
  assert.equal(cronMatches("0 12 * * MON-FRI", monday), true);
  assert.equal(cronMatches("0 12 * JAN *", new Date("2026-01-15T12:00:00")), true);
  assert.equal(cronMatches("2/5 * * * *", new Date("2026-03-04T10:07:00")), true);
  assert.equal(cronMatches("2/5 * * * *", new Date("2026-03-04T10:08:00")), false);
  // */1 day-of-month must not flip dom/dow into OR mode.
  assert.equal(cronMatches("0 12 */1 * 1", sunday), false);
  assert.equal(cronMatches("0 12 */1 * 1", monday), true);
});

test("cron timezone: BLUD_TZ wall clock, DST repeated hour fires once", async () => {
  // 2026-03-04T14:00Z is 09:00 in New York (EST).
  const instant = new Date("2026-03-04T14:00:00Z");
  assert.equal(cronMatches("0 9 * * *", instant, "America/New_York"), true);
  assert.equal(cronMatches("0 14 * * *", instant, "America/New_York"), false);
  assert.throws(() => new Scheduler({ timeZone: "Not/AZone" }), /invalid scheduler timezone/);

  let fires = 0;
  const scheduler = new Scheduler({ timeZone: "America/New_York" });
  scheduler.schedule("j", "30 1 * * *", async () => {
    fires += 1;
  });
  // Fall-back 2026-11-01: 01:30 occurs twice (EDT then EST).
  scheduler.tick(new Date("2026-11-01T05:30:00Z"));
  scheduler.tick(new Date("2026-11-01T06:30:00Z"));
  assert.equal(fires, 1);
});

test("scheduler missed-run policy: no catch-up, no creation-minute fire, lastRunAt dedupes", () => {
  let fires = 0;
  const fire = async () => {
    fires += 1;
  };
  const scheduler = new Scheduler();
  scheduler.schedule("new", "0 8 * * *", fire, {
    skipCurrentMinute: true,
    now: new Date("2026-03-04T08:00:30")
  });
  scheduler.tick(new Date("2026-03-04T08:00:45"));
  assert.equal(fires, 0, "no fire in creation minute");
  scheduler.tick(new Date("2026-03-04T09:00:00"));
  assert.equal(fires, 0, "missed minute is not caught up");
  scheduler.tick(new Date("2026-03-05T08:00:10"));
  assert.equal(fires, 1);

  const restarted = new Scheduler();
  restarted.schedule("old", "0 8 * * *", fire, { lastRunAt: "2026-03-05T08:00:05" });
  restarted.tick(new Date("2026-03-05T08:00:40"));
  assert.equal(fires, 1, "restart in firing minute does not double-fire");
});

/* -------------------------------------------------------------------- stores */

test("FileStore: concurrent writes, copy isolation, pagination, torn-tail repair", async () => {
  const dir = await tempDir("blud-filestore-");
  try {
    const store = new FileStore(dir);
    await store.init();
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => store.put("things", { id: "t" + i, n: i }))
    );
    assert.equal((await store.list("things")).length, 30);
    assert.deepEqual(
      (await store.list<{ id: string }>("things", { limit: 2, offset: 1 })).map((r) => r.id),
      ["t1", "t2"]
    );

    const value = { id: "copy", nested: { n: 1 } };
    await store.put("things", value);
    value.nested.n = 99;
    const read = await store.get<{ id: string; nested: { n: number } }>("things", "copy");
    assert.equal(read?.nested.n, 1, "put copies in");
    if (read) read.nested.n = 42;
    const reread = await store.get<{ id: string; nested: { n: number } }>("things", "copy");
    assert.equal(reread?.nested.n, 1, "get copies out");
    await store.close();

    // Torn tail: repair on load, next append survives a reopen.
    await appendFile(join(dir, "things", "log.jsonl"), '{"op":"put","id":"torn","value":{"id":"to');
    const reopened = new FileStore(dir);
    await reopened.init();
    await reopened.put("things", { id: "after-torn", n: 1 });
    await reopened.close();
    const again = new FileStore(dir);
    await again.init();
    assert.ok(await again.get("things", "after-torn"));
    assert.equal(await again.get("things", "torn"), undefined);
    await again.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteStore: corrupt row quarantined, findSession indexed, compact keeps rows", async () => {
  const dir = await tempDir("blud-sqlite4-");
  const logs: string[] = [];
  try {
    const path = join(dir, "store.db");
    const store = new SqliteStore(path, (m) => logs.push(m));
    await store.init();
    await store.put("sessions", {
      id: "s1",
      channel: "slack",
      externalId: "C1",
      accountId: "channel:slack:U1",
      messages: []
    });
    await store.put("sessions", { id: "s2", channel: "api", messages: [] });
    const found = await store.findSession<{ id: string }>({
      channel: "slack",
      externalId: "C1",
      accountId: "channel:slack:U1"
    });
    assert.equal(found?.id, "s1");
    assert.equal(
      await store.findSession({ channel: "slack", externalId: "C1", accountId: "other" }),
      undefined
    );

    // Corrupt one row directly; list must skip it, not die.
    const db = new DatabaseSync(path);
    db.prepare("insert into entities (table_name, id, value, updated_at) values (?, ?, ?, ?)").run(
      "sessions",
      "corrupt",
      "{not json",
      new Date().toISOString()
    );
    db.close();
    const listed = await store.list<{ id: string }>("sessions");
    assert.deepEqual(listed.map((r) => r.id).sort(), ["s1", "s2"]);
    assert.ok(logs.some((l) => /corrupt row/.test(l)));
    assert.deepEqual(
      (await store.list<{ id: string }>("sessions", { limit: 1 })).length,
      1
    );

    assert.equal(await store.compact("sessions"), 3, "compact counts rows, deletes nothing");
    await store.drop("sessions");
    await store.vacuum();
    assert.equal((await store.list("sessions")).length, 0);
    await store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------- config */

test("config validation: invalid enums/numbers fail, empty counts as unset", () => {
  assert.throws(() => loadConfig({ BLUD_MODEL_PROVIDER: "anthropic" }), /BLUD_MODEL_PROVIDER/);
  assert.throws(() => loadConfig({ BLUD_STORE: "postgres" }), /BLUD_STORE/);
  assert.throws(() => loadConfig({ BLUD_TZ: "Mars/Olympus" }), /BLUD_TZ/);
  assert.throws(() => loadConfig({ BLUD_PORT: "eighty" }), /BLUD_PORT/);
  // PaaS port injection: PORT is honored when BLUD_PORT is unset,
  // BLUD_PORT wins when both are set, garbage PORT fails loudly.
  assert.equal(loadConfig({}).port, 8080);
  assert.equal(loadConfig({ PORT: "10000" }).port, 10000);
  assert.equal(loadConfig({ BLUD_PORT: "9090", PORT: "10000" }).port, 9090);
  assert.equal(loadConfig({ BLUD_PORT: "", PORT: "10000" }).port, 10000);
  assert.throws(() => loadConfig({ PORT: "eighty" }), /PORT/);
  const config = loadConfig({ BLUD_MODEL_PROVIDER: "  ", BLUD_STORE: "", BLUD_API_KEY: "" });
  assert.equal(config.model.provider, "openai");
  assert.equal(config.store.kind, "sqlite");
  assert.equal(config.agent.maxContextTokens, 24000);
  // Strings are trimmed; numeric settings have per-setting ceilings.
  assert.equal(loadConfig({ BLUD_MODEL: "  model-x  " }).model.model, "model-x");
  assert.throws(() => loadConfig({ BLUD_MAX_STEPS: "999999" }), /BLUD_MAX_STEPS must be at most/);
  assert.throws(() => loadConfig({ BLUD_PORT: "65536" }), /BLUD_PORT must be at most 65535/);
  assert.throws(() => loadConfig({ BLUD_EXEC_MAX_BYTES: "999999999999" }), /BLUD_EXEC_MAX_BYTES/);
  // Timers clamp (with a warning) instead of overflowing setTimeout.
  assert.equal(
    loadConfig({ BLUD_MODEL_TIMEOUT_MS: "999999999999" }).model.timeoutMs,
    3_600_000
  );
  assert.ok(loadConfig({ BLUD_TURN_TIMEOUT_MS: "999999999999" }).agent.turnTimeoutMs <= 2_147_483_647);
  // Cross-field: exec default timeout clamps to its ceiling.
  const exec = loadConfig({ BLUD_EXEC_MAX_TIMEOUT_MS: "150" }).exec;
  assert.equal(exec.timeoutMs, 150);
  assert.equal(exec.maxTimeoutMs, 150);
});

test("assertBootConfig: key required for remote models, loopback and echo exempt", () => {
  assert.throws(() => assertBootConfig(loadConfig({})), /BLUD_MODEL_API_KEY is required/);
  assertBootConfig(loadConfig({ BLUD_MODEL_API_KEY: "k" }));
  assertBootConfig(loadConfig({ BLUD_MODEL_BASE_URL: "http://127.0.0.1:8081/v1" }));
  assertBootConfig(loadConfig({ BLUD_MODEL_BASE_URL: "http://localhost:11434/v1" }));
  assertBootConfig(loadConfig({ BLUD_MODEL_PROVIDER: "echo" }));
  assert.throws(
    () => assertBootConfig(loadConfig({ BLUD_MODEL_BASE_URL: "not a url" })),
    /not a valid URL/
  );
});

/* -------------------------------------------------------------- tool mediums */

function toolCtx(store: Store): ToolContext {
  return {
    workspaceDir: "/tmp",
    store,
    config: loadConfig({}),
    sessionId: "sess_test"
  } as ToolContext;
}

test("memory search ignores stopwords; stash caps; skill arg coercion errors", async () => {
  const dir = await tempDir("blud-tools4-");
  const store = new FileStore(join(dir, "store"));
  await store.init();
  try {
    const tools = new ToolRegistry();
    registerMemoryTools(tools);
    const skills = new SkillRegistry([]);
    registerSkillTools(tools, skills);
    const ctx = toolCtx(store);
    await tools.call("memory_save", { text: "the deploy uses modal volumes" }, ctx);
    await tools.call("memory_save", { text: "the cat is on the mat" }, ctx);
    const results = (await tools.call(
      "memory_search",
      { query: "what is the deploy" },
      ctx
    )) as { text: string }[];
    assert.equal(results.length, 1);
    assert.match(results[0]?.text ?? "", /modal/);

    await assert.rejects(
      tools.call("stash", { key: "big", value: "x".repeat(1100 * 1024) }, ctx),
      /per-value cap/
    );
    await tools.call("stash", { key: "small", value: { ok: true } }, ctx);
    const recalled = (await tools.call("recall", { key: "small" }, ctx)) as { value: unknown };
    assert.deepEqual(recalled.value, { ok: true });

    await assert.rejects(
      tools.call("call_skill_function", { name: "x", arguments: "not-an-object" }, ctx),
      /must be an object/
    );
    await assert.rejects(tools.call("run_code", { code: "1", skills: "nope" }, ctx), /array of strings/);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("malformed skill files are skipped with a log, declared tools carried", async () => {
  const dir = await tempDir("blud-skills4-");
  try {
    await writeFile(
      join(dir, "good.md"),
      "---\nname: good\ndescription: fine\ntools: exec, nope_tool\n---\nDo things.\n"
    );
    await writeFile(join(dir, "bad.md"), "---\nname: Bad Name!\n---\nBroken.\n");
    const logs: string[] = [];
    const registry = await SkillRegistry.fromDirectory(dir, [], (m) => logs.push(m));
    assert.deepEqual(registry.names(), ["good"]);
    assert.deepEqual(registry.declaredTools("good"), ["exec", "nope_tool"]);
    assert.ok(logs.some((l) => /skipping/.test(l)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("github tools: pagination note, latest comments, 422 detail, rate limit, body cap", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const ctx = {
    workspaceDir: "/tmp",
    store: undefined,
    config: loadConfig({}),
    connectionToken: async () => "token"
  } as unknown as ToolContext;

  const originalFetch = globalThis.fetch;
  try {
    // List with a next page.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          {
            full_name: "o/r",
            private: false,
            description: null,
            default_branch: "main",
            html_url: "https://github.com/o/r",
            updated_at: "2026-01-01"
          }
        ]),
        { status: 200, headers: { link: '<https://api.github.com/user/repos?page=2>; rel="next"' } }
      )) as typeof fetch;
    const listed = (await tools.call("github_list_repos", {}, ctx)) as {
      items: unknown[];
      truncated: boolean;
      note?: string;
    };
    assert.equal(listed.items.length, 1);
    assert.equal(listed.truncated, true);
    assert.match(listed.note ?? "", /More repositories/);

    // Latest comments: newest-first request, chronological presentation.
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      if (String(url).includes("/comments")) {
        return new Response(
          JSON.stringify([
            { user: { login: "b" }, body: "newest", created_at: "2026-01-02" },
            { user: { login: "a" }, body: "older", created_at: "2026-01-01" }
          ]),
          { status: 200, headers: { link: '<x>; rel="next"' } }
        );
      }
      return new Response(
        JSON.stringify({
          number: 1,
          title: "t",
          state: "open",
          body: "b",
          html_url: "u",
          user: { login: "a" },
          labels: []
        }),
        { status: 200 }
      );
    }) as typeof fetch;
    const issue = (await tools.call("github_get_issue", { repo: "o/r", number: 1 }, ctx)) as {
      comments: { body: string }[];
      commentsTruncated: boolean;
    };
    assert.ok(urls.some((u) => u.includes("direction=desc")));
    assert.deepEqual(
      issue.comments.map((c) => c.body),
      ["older", "newest"]
    );
    assert.equal(issue.commentsTruncated, true);

    // 422 errors[] surfaced.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          message: "Validation Failed",
          errors: [{ resource: "Issue", field: "title", code: "missing_field" }]
        }),
        { status: 422 }
      )) as typeof fetch;
    await assert.rejects(
      tools.call("github_create_issue", { repo: "o/r", title: "x" }, ctx),
      /Validation Failed \(Issue title missing_field\)/
    );

    // Rate limit with reset time.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600)
        }
      })) as typeof fetch;
    await assert.rejects(tools.call("github_whoami", {}, ctx), /rate limit hit.*resets at/);

    // Oversized body refused by declared length.
    globalThis.fetch = (async () =>
      new Response("{}", {
        status: 200,
        headers: { "content-length": String(50 * 1024 * 1024) }
      })) as typeof fetch;
    await assert.rejects(tools.call("github_whoami", {}, ctx), /too large/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
