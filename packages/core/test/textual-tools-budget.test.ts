import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, fitRequestBudget, requestTokens, sanitizeHistory } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";
import {
  extractTextualToolCalls,
  ModelHttpError,
  normalizeCompletion,
  stripToolCallMarkupStreaming,
  type ChatMessage,
  type Completion,
  type ModelProvider,
  type ModelRequest,
  type ToolSpec
} from "@blud/core/model.js";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";

/* Exact payload from the live screenshot (Qwen via Groq, textual call). */
const SCREENSHOT_PAYLOAD = [
  "<tool_call>",
  "<function=exec>",
  "<parameter=command>",
  'find / -name "tsc" -type f 2>/dev/null | head -10; which node; node --version 2>&1',
  "</parameter>",
  "<parameter=timeout_ms>",
  "30000.0",
  "</parameter>",
  "</function>",
  "</tool_call>"
].join("\n");

test("textual tool call: exact screenshot payload parses to a real call", () => {
  const { content, toolCalls } = extractTextualToolCalls(SCREENSHOT_PAYLOAD);
  assert.equal(content, "");
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0]?.name, "exec");
  const args = JSON.parse(toolCalls[0]?.arguments ?? "{}") as Record<string, unknown>;
  assert.equal(
    args.command,
    'find / -name "tsc" -type f 2>/dev/null | head -10; which node; node --version 2>&1'
  );
  assert.equal(args.timeout_ms, 30000);
});

test("textual tool call: JSON variant and prose around it", () => {
  const { content, toolCalls } = extractTextualToolCalls(
    'Checking now.\n<tool_call>{"name":"exec","arguments":{"command":"ls"}}</tool_call>'
  );
  assert.equal(content, "Checking now.");
  assert.equal(toolCalls[0]?.name, "exec");
  assert.deepEqual(JSON.parse(toolCalls[0]?.arguments ?? "{}"), { command: "ls" });
});

test("textual tool call: unparseable markup is stripped, never surfaced", () => {
  const { content, toolCalls } = extractTextualToolCalls(
    "Here you go <tool_call>not json at all</tool_call> done </tool_call>"
  );
  assert.equal(toolCalls.length, 0);
  assert.doesNotMatch(content, /tool_call/);
});

test("textual tool call: fenced code example is preserved", () => {
  const example = "Format:\n```\n<tool_call><function=exec></function></tool_call>\n```";
  const { content, toolCalls } = extractTextualToolCalls(example);
  assert.equal(toolCalls.length, 0);
  assert.match(content, /<tool_call>/);
});

test("normalizeCompletion merges textual calls and cleans content", () => {
  const completion = normalizeCompletion({ content: SCREENSHOT_PAYLOAD, toolCalls: [] });
  assert.equal(completion.content, "");
  assert.equal(completion.toolCalls.length, 1);
  assert.equal(completion.toolCalls[0]?.name, "exec");
  assert.ok(completion.toolCalls[0]?.id);
});

test("streaming strip holds back partial and complete markup", () => {
  assert.equal(stripToolCallMarkupStreaming("Hello <tool_c"), "Hello");
  assert.equal(stripToolCallMarkupStreaming("Hello <tool_call><function=exec>"), "Hello");
  assert.equal(stripToolCallMarkupStreaming("Hello world"), "Hello world");
});


test("textual tool call: every markup variant parses or strips, never leaks", () => {
  const variants: [string, string][] = [
    // Orphan closing fragments only (live screenshot tail).
    ["30000.0\n</parameter>\n</function>\n</tool_call>", ""],
    // Bare function/parameter, no wrapper.
    ["<function=exec><parameter=command>ls</parameter></function>", "exec"],
    // function name attribute + parameter name attribute.
    ['<function name="exec"><parameter name="command">ls</parameter></function>', "exec"],
    // Anthropic invoke, bare and wrapped.
    ['<invoke name="exec"><parameter name="command">ls</parameter></invoke>', "exec"],
    ['<function_calls><invoke name="exec"><parameter name="command">ls</parameter></invoke></function_calls>', "exec"],
    ['<antml:function_calls><antml:invoke name="exec"><antml:parameter name="command">ls</antml:parameter></antml:invoke></antml:function_calls>', "exec"],
    // [TOOL_CALL] and <|tool_call|> wrappers.
    ['[TOOL_CALL]{"name":"exec","arguments":{"command":"ls"}}[/TOOL_CALL]', "exec"],
    ['<|tool_call|>{"name":"exec","arguments":{"command":"ls"}}<|/tool_call|>', "exec"],
    // Bare JSON, no wrapper at all.
    ['{"name":"exec","arguments":{"command":"ls"}}', "exec"],
    ['Running it.\n{"tool":"exec","parameters":{"command":"ls"}}', "exec"],
    // Truncated / unclosed markup still parses what arrived.
    ["<tool_call><function=exec><parameter=command>ls", "exec"],
    ["<function=exec><parameter=command>ls</parameter>", "exec"],
    ['<tool_call>{"name":"exec","arguments":{"command":"ls"}}', "exec"],
    // Unparseable markup: stripped, no call.
    ["<tool_call>garbage</tool_call>done", ""]
  ];
  for (const [input, expectedName] of variants) {
    const { content, toolCalls } = extractTextualToolCalls(input, new Set(["exec"]));
    assert.doesNotMatch(
      content,
      /<\/?(?:tool_call|function|invoke|parameter)\b|<function=|<parameter=|\[TOOL_CALL\]/,
      "markup leaked for: " + input
    );
    if (expectedName) {
      assert.equal(toolCalls.length, 1, input);
      assert.equal(toolCalls[0]?.name, expectedName, input);
      assert.equal(
        (JSON.parse(toolCalls[0]?.arguments ?? "{}") as Record<string, unknown>).command,
        "ls",
        input
      );
    } else {
      assert.equal(toolCalls.length, 0, input);
    }
  }
  // Ordinary JSON content is not a tool call.
  const plain = extractTextualToolCalls('{"name":"Ada","age":36}');
  assert.equal(plain.toolCalls.length, 0);
  assert.match(plain.content, /Ada/);
});

test("streaming strip: split chunks never emit partial markup", () => {
  const full =
    'Checking.\n<tool_call>\n<function=exec>\n<parameter=command>ls</parameter>\n' +
    "<parameter=timeout_ms>30000.0</parameter>\n</function>\n</tool_call>\nDone.";
  // Every possible split point, cumulative like the real stream.
  for (let i = 1; i <= full.length; i += 1) {
    const visible = stripToolCallMarkupStreaming(full.slice(0, i));
    assert.doesNotMatch(
      visible,
      /<\/?(?:tool_call|function|invoke|parameter)\b|<function=|<parameter=|30000/,
      "leaked at split " + i + ": " + JSON.stringify(visible)
    );
  }
  assert.equal(stripToolCallMarkupStreaming(full), "Checking.\n\nDone.");
  // Partial markers of every flavour are held back.
  for (const partial of ["<", "<t", "<tool_c", "<fun", "<function", "<inv", "<par", "</par", "[TOOL_", "<|tool_"]) {
    assert.equal(stripToolCallMarkupStreaming("Hi " + partial), "Hi", partial);
  }
  // Bare JSON call arriving in chunks is held, then extracted.
  assert.equal(stripToolCallMarkupStreaming('{"na'), "");
  assert.equal(stripToolCallMarkupStreaming('{"name":"exec","arguments":{"command":"ls"}}'), "");
  // Orphan fragment stream.
  assert.equal(stripToolCallMarkupStreaming("30000.0\n</parameter>"), "");
});

test("sanitizeHistory strips legacy markup from stored assistant content", () => {
  const out = sanitizeHistory([{ role: "assistant", content: SCREENSHOT_PAYLOAD }]);
  assert.equal(out[0]?.content, "");
});

/* ------------------------------------------------------------ harness */

async function harness(
  provider: ModelProvider,
  options: { env?: Record<string, string>; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), "blud-textual-"));
  const store = new FileStore(join(dir, "store"));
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
    skills: new SkillRegistry([]),
    ...(options.now ? { now: options.now } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {})
  });
  return {
    store,
    tools,
    agent,
    cleanup: async () => {
      await store.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  };
}

function recordingProvider(script: (Completion | Error)[]) {
  const requests: ModelRequest[] = [];
  const queue = [...script];
  const provider: ModelProvider = {
    name: "recording",
    async complete(request) {
      requests.push(request);
      const next = queue.shift();
      if (!next) return { content: "done", toolCalls: [] };
      if (next instanceof Error) throw next;
      return next;
    }
  };
  return { provider, requests };
}

test("agent executes a textual tool call; markup never reaches events or history", async () => {
  const { provider } = recordingProvider([
    { content: SCREENSHOT_PAYLOAD, toolCalls: [] },
    { content: "node is available", toolCalls: [] }
  ]);
  const h = await harness(provider);
  try {
    const seen: Record<string, unknown>[] = [];
    h.tools.register({
      name: "exec",
      description: "run a command",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      async run(args) {
        seen.push(args);
        return "exit 0";
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "check tsc", () => undefined);
    assert.equal(seen.length, 1, "textual call executed as a real tool call");
    assert.match(String(seen[0]?.command), /find \/ -name "tsc"/);
    assert.ok(events.some((e) => e.type === "tool_call" && e.name === "exec"));
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "node is available"));
    for (const event of events) {
      assert.doesNotMatch(JSON.stringify(event), /<tool_call>|<function=|<parameter=/);
    }
    const stored = await h.agent.getSession(session.id);
    assert.doesNotMatch(JSON.stringify(stored?.messages), /<tool_call>|<function=|<parameter=/);
  } finally {
    await h.cleanup();
  }
});

test("textual call to a withheld tool is refused, not executed", async () => {
  const { provider } = recordingProvider([
    { content: "<tool_call><function=exec><parameter=command>id</parameter></function></tool_call>", toolCalls: [] },
    { content: "cannot run that here", toolCalls: [] }
  ]);
  const h = await harness(provider);
  try {
    let ran = false;
    h.tools.register({
      name: "exec",
      description: "run",
      parameters: { type: "object", properties: {} },
      async run() {
        ran = true;
        return "x";
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "run id", () => undefined, {
      excludeTools: ["exec"]
    });
    assert.equal(ran, false);
    assert.ok(
      events.some(
        (e) => e.type === "tool_result" && !e.ok && /not available/.test(e.result)
      )
    );
  } finally {
    await h.cleanup();
  }
});

/* ------------------------------------------------------------- budget */

test("fitRequestBudget bounds many large tool results, latest stays usable", () => {
  const specs: ToolSpec[] = [
    { name: "exec", description: "x".repeat(400), parameters: { type: "object" } }
  ];
  const messages: ChatMessage[] = [
    { role: "system", content: "s".repeat(2000) },
    { role: "user", content: "do the thing" }
  ];
  for (let i = 0; i < 8; i += 1) {
    messages.push({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c" + i, name: "exec", arguments: '{"command":"ls"}' }]
    });
    messages.push({
      role: "tool",
      content: ("result" + i + " ").repeat(600),
      toolCallId: "c" + i,
      name: "exec"
    });
  }
  const fitted = fitRequestBudget(messages, specs, 3000);
  assert.ok(requestTokens(fitted, specs) <= 3000, "fitted under budget");
  const toolMsgs = fitted.filter((m) => m.role === "tool");
  const latest = toolMsgs[toolMsgs.length - 1];
  assert.ok(latest && latest.content.includes("result7"), "latest result preserved");
  // No orphaned tool results / dangling calls.
  const sanitized = sanitizeHistory(fitted.filter((m) => m.role !== "system"));
  assert.equal(sanitized.filter((m) => m.role === "tool").length, toolMsgs.length);
});

test("intra-turn: every model request fits budget across 8 large tool steps", async () => {
  const script: Completion[] = [];
  for (let i = 0; i < 8; i += 1) {
    script.push({
      content: "",
      toolCalls: [{ id: "c" + i, name: "exec", arguments: JSON.stringify({ command: "step" + i }) }]
    });
  }
  script.push({ content: "all done", toolCalls: [] });
  const { provider, requests } = recordingProvider(script);
  const h = await harness(provider, {
    env: { BLUD_MAX_CONTEXT_TOKENS: "3000", BLUD_MAX_STEPS: "12" }
  });
  try {
    h.tools.register({
      name: "exec",
      description: "run a command and return lots of output",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      async run() {
        return "output ".repeat(2000); // 14k chars, capped per-result
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "run the full check", () => undefined);
    assert.ok(!events.some((e) => e.type === "error"));
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "all done"));
    assert.equal(requests.length, 9);
    for (const [index, request] of requests.entries()) {
      const tokens = requestTokens(request.messages, request.tools);
      assert.ok(tokens <= 3000, "request " + index + " estimated " + tokens + " <= 3000");
    }
  } finally {
    await h.cleanup();
  }
});

test("413 mid-turn retries verifiably smaller and succeeds", async () => {
  const groq413 = new ModelHttpError(
    413,
    '{"error":{"message":"Request too large on input tokens per minute (ITPM): Limit 7000, Requested 7923","code":"rate_limit_exceeded"}}',
    null
  );
  const { provider, requests } = recordingProvider([
    {
      content: "",
      toolCalls: [{ id: "c1", name: "exec", arguments: '{"command":"ls"}' }]
    },
    groq413,
    { content: "recovered answer", toolCalls: [] }
  ]);
  const h = await harness(provider, { env: { BLUD_MAX_CONTEXT_TOKENS: "3000" } });
  try {
    h.tools.register({
      name: "exec",
      description: "run",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      async run() {
        return "listing ".repeat(1000);
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "check it", () => undefined);
    assert.equal(requests.length, 3);
    const rejected = requestTokens(
      (requests[1] as ModelRequest).messages,
      (requests[1] as ModelRequest).tools
    );
    const retried = requestTokens(
      (requests[2] as ModelRequest).messages,
      (requests[2] as ModelRequest).tools
    );
    assert.ok(retried < rejected, "retry " + retried + " < rejected " + rejected);
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "recovered answer"));
    assert.ok(!events.some((e) => e.type === "error"));
  } finally {
    await h.cleanup();
  }
});

test("pacing: calls wait for the per-minute input window instead of 413ing", async () => {
  let clock = 1_000_000;
  const waits: number[] = [];
  const script: Completion[] = [
    { content: "", toolCalls: [{ id: "c1", name: "exec", arguments: '{"command":"a"}' }] },
    { content: "", toolCalls: [{ id: "c2", name: "exec", arguments: '{"command":"b"}' }] },
    { content: "paced done", toolCalls: [] }
  ];
  const { provider, requests } = recordingProvider(script);
  const h = await harness(provider, {
    // Tiny cap so the second/third requests must wait for the window.
    env: { BLUD_MAX_CONTEXT_TOKENS: "3000", BLUD_INPUT_TOKENS_PER_MINUTE: "1200" },
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    }
  });
  try {
    h.tools.register({
      name: "exec",
      description: "run",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      async run() {
        return "ok";
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "two steps", () => undefined);
    assert.equal(requests.length, 3);
    assert.ok(waits.length >= 1, "paced at least once, waits=" + waits.join(","));
    assert.ok(events.some((e) => e.type === "message" && e.message.content === "paced done"));
    assert.ok(!events.some((e) => e.type === "error"));
  } finally {
    await h.cleanup();
  }
});

test("step limit wraps up gracefully even if synthesis is rejected", async () => {
  const groq413 = () =>
    new ModelHttpError(413, '{"error":{"code":"rate_limit_exceeded","message":"Request too large"}}', null);
  const script: (Completion | Error)[] = [];
  for (let i = 0; i < 3; i += 1) {
    script.push({
      content: "",
      toolCalls: [{ id: "c" + i, name: "exec", arguments: JSON.stringify({ command: "s" + i }) }]
    });
  }
  script.push(groq413(), groq413(), groq413());
  const { provider } = recordingProvider(script);
  const h = await harness(provider, { env: { BLUD_MAX_STEPS: "3" } });
  try {
    h.tools.register({
      name: "exec",
      description: "run",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      async run(args) {
        return "did " + String(args.command);
      }
    });
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "keep going", () => undefined);
    assert.ok(!events.some((e) => e.type === "error"), "no error event");
    const final = events.filter((e) => e.type === "message").pop();
    assert.ok(final && final.type === "message");
    assert.match(final.message.content, /need to pause here/);
    // Latest results keep their tool name so the summary is readable.
    assert.match(final.message.content, /- exec: did s2/);
  } finally {
    await h.cleanup();
  }
});

test("fitRequestBudget truncates attachment text oldest-first, newest last, sent copy only", () => {
  const oldText = "o".repeat(60_000);
  const newText = "n".repeat(60_000);
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: "old upload",
      attachments: [{ id: "a1", name: "old.txt", mime: "text/plain", kind: "text", text: oldText }]
    },
    { role: "assistant", content: "seen" },
    {
      role: "user",
      content: "new upload",
      attachments: [{ id: "a2", name: "new.txt", mime: "text/plain", kind: "text", text: newText }]
    }
  ];
  // Room for roughly one attachment: the older one truncates, the
  // newest stays whole.
  const fitted = fitRequestBudget(messages, [], 20_000);
  assert.ok(requestTokens(fitted, []) <= 20_000, "fitted under budget");
  const fittedOld = fitted[1]?.attachments?.[0]?.text ?? "";
  const fittedNew = fitted[3]?.attachments?.[0]?.text ?? "";
  assert.ok(fittedOld.length < oldText.length, "oldest attachment truncated");
  assert.match(fittedOld, /\[truncated: attachment text shortened/);
  assert.equal(fittedNew, newText, "newest attachment preserved longest");
  // Stored/original messages are untouched.
  assert.equal(messages[1]?.attachments?.[0]?.text, oldText);
  assert.equal(messages[3]?.attachments?.[0]?.text, newText);

  // A shrink retry at a much smaller budget actually shrinks the
  // newest attachment too, instead of resending it at full size.
  const shrunk = fitRequestBudget(messages, [], 2_000);
  assert.ok(requestTokens(shrunk, []) <= 2_000, "shrink retry fits");
  const shrunkNew = shrunk[3]?.attachments?.[0]?.text ?? "";
  assert.ok(shrunkNew.length < newText.length, "newest truncates when nothing else can");
  assert.match(shrunkNew, /\[truncated: attachment text shortened/);
  assert.equal(messages[3]?.attachments?.[0]?.text, newText, "original still intact");
});
