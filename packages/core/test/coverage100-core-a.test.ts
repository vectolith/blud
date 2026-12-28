/**
 * Coverage-to-100% (group A): the remaining agent/browser/model
 * branches — budget fitting that drops whole tool steps, compaction
 * of orphaned tool history, timeout classification, Retry-After as
 * an HTTP-date, reentrant-turn refusal, store fallbacks without the
 * optional indexed methods, metadata clearing, pacing/retry waits
 * aborted mid-sleep, stored-image pruning, regenerate attachment
 * replacement, dead emit consumers, memory-injection failure,
 * synthesis-step call dropping, shrink-retry schema pruning,
 * content-filter finish, lazy-tool activation on a named call,
 * classified tool failure at step exhaustion, and malformed /
 * oversized tool arguments.
 *
 * Browser: Kernel API-base validation (loopback http allowed,
 * public http / garbage refused), eval-result truncation, the
 * default WebSocket factory (absent global, refused loopback),
 * CdpClient error/timeout/close semantics, screenshot decoded-size
 * cap, Kernel invalid-JSON / unusable-CDP-URL / failing DELETE,
 * all-providers-cooling-down, and a fresh session whose first
 * navigation drops the CDP connection.
 *
 * Model: canonical-args fallback in normalizeCompletion, textual
 * tool-call variants (plain <function>, JSON-string arguments,
 * unparseable wrapper, truncated / bare JSON), ScriptedModel delay
 * + abort, Retry-After seconds/date/abort-during-backoff, stream
 * abort before the next chunk, stream content and total-byte caps,
 * and the model-chain ledger wait (including abort landing before
 * the wait begins).
 *
 * Hermetic: in-memory store, scripted/fake providers, fake CDP
 * socket, injected fetch. The only real socket is a refused
 * loopback connect for the default WebSocket factory.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import {
  Agent,
  classifyModelError,
  compactHistory,
  fitRequestBudget,
  type AgentEvent,
  type SessionRecord
} from "@blud/core/agent.js";
import {
  BrowserManager,
  CdpClient,
  normalizeBrowserConfig,
  type BrowserConfig,
  type BrowserWebSocket,
  type BrowserWebSocketEvent
} from "@blud/core/browser.js";
import { loadConfig, type Config } from "@blud/core/config.js";
import {
  extractTextualToolCalls,
  ModelChain,
  ModelHttpError,
  normalizeCompletion,
  OpenAICompatibleModel,
  ScriptedModel,
  type ChatMessage,
  type Completion,
  type ModelProvider,
  type ModelRequest,
  type StreamingModelProvider
} from "@blud/core/model.js";
import type { Entity, Store } from "@blud/core/store.js";
import { ToolError, ToolRegistry, type Tool, type ToolContext } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";

/* ------------------------------ agent harness ------------------------------ */

/** Store without the optional findSession/listSessionSummaries index
 * methods, so the Agent's list-scan fallbacks are what runs. Values
 * are cloned in and out like the real backends. */
class MemoryStore implements Store {
  private readonly tables = new Map<string, Map<string, Entity>>();
  failMemories = false;

  async init(): Promise<void> {}
  async put<T extends Entity>(table: string, value: T): Promise<T> {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = new Map();
      this.tables.set(table, rows);
    }
    rows.set(value.id, structuredClone(value));
    return structuredClone(value);
  }
  async get<T extends Entity>(table: string, id: string): Promise<T | undefined> {
    const row = this.tables.get(table)?.get(id);
    return row ? (structuredClone(row) as T) : undefined;
  }
  async list<T extends Entity>(table: string): Promise<T[]> {
    if (table === "memories" && this.failMemories) {
      throw new Error("memory table gone");
    }
    return [...(this.tables.get(table)?.values() ?? [])].map(
      (row) => structuredClone(row) as T
    );
  }
  async remove(table: string, id: string): Promise<boolean> {
    return this.tables.get(table)?.delete(id) ?? false;
  }
  async compact(): Promise<number> {
    return 0;
  }
  async drop(table: string): Promise<void> {
    this.tables.delete(table);
  }
  async close(): Promise<void> {}
}

interface AgentHarness {
  agent: Agent;
  store: MemoryStore;
  config: Config;
  logs: string[];
}

function makeAgent(options: {
  provider: ModelProvider;
  tools?: ToolRegistry;
  store?: MemoryStore;
  mutateConfig?: (config: Config) => void;
}): AgentHarness {
  const config = loadConfig({
    BLUD_DATA_DIR: "/tmp/blud-coverage100-a-data",
    BLUD_WORKSPACE_DIR: "/tmp/blud-coverage100-a-ws"
  });
  options.mutateConfig?.(config);
  const store = options.store ?? new MemoryStore();
  const logs: string[] = [];
  const agent = new Agent({
    config,
    store,
    tools: options.tools ?? new ToolRegistry(),
    provider: options.provider,
    skills: new SkillRegistry([]),
    log: (message) => logs.push(message)
  });
  return { agent, store, config, logs };
}

function tool(
  name: string,
  run: Tool["run"],
  extra: Partial<Tool> = {}
): Tool {
  return {
    name,
    description: name + " test tool",
    parameters: { type: "object", properties: {} },
    run,
    ...extra
  };
}

function scripted(script: ConstructorParameters<typeof ScriptedModel>[0]): ScriptedModel {
  return new ScriptedModel(script);
}

const finalText = (events: AgentEvent[]): string => {
  const messages = events.filter(
    (event) => event.type === "message" && event.message.role === "assistant"
  );
  const last = messages.at(-1);
  return last && last.type === "message" ? last.message.content : "";
};

/* --------------------------------- agent --------------------------------- */

test("agent fitRequestBudget: oldest tool step drops whole, latest step kept", () => {
  const prose = "word ".repeat(400); // ~500 tokens each
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "start" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "c1", name: "alpha", arguments: "{}" },
        { id: "c2", name: "beta", arguments: "{}" }
      ]
    },
    { role: "tool", content: "a".repeat(100), toolCallId: "c1", name: "alpha" },
    { role: "tool", content: "b".repeat(100), toolCallId: "c2", name: "beta" },
    ...Array.from({ length: 6 }, (): ChatMessage => ({ role: "assistant", content: prose })),
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c3", name: "gamma", arguments: "{}" }]
    },
    { role: "tool", content: "latest result " + "g".repeat(80), toolCallId: "c3", name: "gamma" },
    { role: "user", content: "continue" }
  ];
  const fitted = fitRequestBudget(messages, [], 1000);
  const stub = fitted.find((message) => message.content.includes("Earlier tool step"));
  assert.ok(stub, "old step replaced by a stub note");
  assert.equal(
    stub.content,
    "[Earlier tool step (alpha, beta) omitted to fit the context budget.]"
  );
  assert.ok(
    !fitted.some((message) => message.toolCallId === "c1" || message.toolCallId === "c2"),
    "old step results are gone with their calls"
  );
  assert.ok(
    fitted.some((message) => message.toolCallId === "c3"),
    "the latest tool step survives budget fitting"
  );
});

test("agent compactHistory: history of only orphaned tool results compacts to summary", () => {
  const orphans: ChatMessage[] = [1, 2, 3].map((n) => ({
    role: "tool",
    content: "orphan result " + n,
    toolCallId: "gone-" + n,
    name: "exec"
  }));
  const compacted = compactHistory(orphans, { tokenBudget: 100_000, maxMessages: 2 });
  assert.equal(compacted.length, 1, "orphans are sanitized away, only the summary remains");
  assert.equal(compacted[0]?.role, "system");
  assert.match(compacted[0]?.content ?? "", /compacted from 3 messages/);
  assert.match(compacted[0]?.content ?? "", /Tools already used: exec/);
});

test("agent classifyModelError: timeouts are retryable reply_timeout", () => {
  for (const message of ["model idle timeout after 120000ms", "request timed out"]) {
    const info = classifyModelError(new Error(message));
    assert.equal(info?.code, "reply_timeout", message);
    assert.equal(info?.retryable, true);
    assert.match(info?.message ?? "", /took too long/);
  }
});

test("agent store fallbacks: summaries scan, sessionFor scan, metadata clearing", async () => {
  const { agent, store } = makeAgent({
    provider: scripted([{ content: "ok", toolCalls: [] }])
  });
  const mine = await agent.createSession("api", undefined, [], "acct-a", { title: "Mine" });
  await agent.createSession("api", undefined, [], "acct-b", { title: "Theirs" });
  const seeded = await agent.getSession(mine.id);
  assert.ok(seeded);
  seeded.messages.push({ role: "user", content: "hello from the seeded history" });
  await store.put("sessions", seeded);

  const summaries = await agent.listSessionSummaries({ accountId: "acct-a", query: "hello" });
  assert.equal(summaries.length, 1, "fallback scan still scopes to the account");
  assert.equal(summaries[0]?.id, mine.id);
  assert.equal(summaries[0]?.searchMatch, true);
  assert.match(summaries[0]?.preview ?? "", /hello from the seeded/);

  // sessionFor without a store index: same thread+owner reuses,
  // a different owner never hijacks the session.
  const first = await agent.sessionFor("whatsapp", "ext-1", [], "acct-a");
  const again = await agent.sessionFor("whatsapp", "ext-1", [], "acct-a");
  const otherAccount = await agent.sessionFor("whatsapp", "ext-1", [], "acct-b");
  const operator = await agent.sessionFor("whatsapp", "ext-1");
  assert.equal(again.id, first.id);
  assert.notEqual(otherAccount.id, first.id);
  assert.notEqual(operator.id, first.id);
  assert.notEqual(operator.id, otherAccount.id);

  // Clearing title/pinned/archived removes the fields entirely.
  await agent.updateSessionMeta(mine.id, { pinned: true, archived: true });
  const cleared = await agent.updateSessionMeta(mine.id, {
    title: null,
    pinned: false,
    archived: false
  });
  assert.equal(cleared.title, undefined);
  assert.equal(cleared.pinned, undefined);
  assert.equal(cleared.archived, undefined);
  const stored = await agent.getSession(mine.id);
  assert.ok(stored && !("title" in stored) && !("pinned" in stored) && !("archived" in stored));
});

test("agent malformed tool arguments fail as tool results, tool never runs", async () => {
  let runs = 0;
  const tools = new ToolRegistry();
  tools.register(
    tool("probe", async () => {
      runs += 1;
      return { ok: true };
    })
  );
  const { agent } = makeAgent({
    tools,
    provider: scripted([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "probe", arguments: " {not json" },
          { id: "c2", name: "probe", arguments: "[1,2]" },
          { id: "c3", name: "probe", arguments: "42" },
          { id: "c4", name: "probe", arguments: "x".repeat(1_048_577) }
        ]
      },
      { content: "handled", toolCalls: [] }
    ])
  });
  const session = await agent.createSession("api");
  const events = await agent.run(session.id, "go", () => undefined);
  const results = events.filter((event) => event.type === "tool_result");
  assert.equal(results.length, 4);
  const texts = results.map((event) => (event.type === "tool_result" ? event.result : ""));
  assert.match(texts[0] ?? "", /invalid tool arguments JSON/);
  assert.equal(texts[1], "tool arguments must be a JSON object");
  assert.equal(texts[2], "tool arguments must be a JSON object");
  assert.equal(texts[3], "tool arguments too large (max 1048576 chars)");
  assert.ok(results.every((event) => event.type === "tool_result" && !event.ok));
  assert.equal(runs, 0);
  assert.equal(finalText(events), "handled");
});

test("agent reentrant turn on the locked session is refused, outer turn completes", async () => {
  const tools = new ToolRegistry();
  let agentRef: Agent | undefined;
  tools.register(
    tool("inner_probe", async (_args, ctx: ToolContext) => {
      try {
        await agentRef?.run(ctx.sessionId as string, "inner", () => undefined);
        return { innerError: "" };
      } catch (error) {
        return { innerError: error instanceof Error ? error.message : String(error) };
      }
    })
  );
  const { agent } = makeAgent({
    tools,
    provider: scripted([
      { content: "", toolCalls: [{ id: "c1", name: "inner_probe", arguments: "{}" }] },
      { content: "outer done", toolCalls: [] }
    ])
  });
  agentRef = agent;
  const session = await agent.createSession("api");
  const events = await agent.run(session.id, "go", () => undefined);
  const result = events.find((event) => event.type === "tool_result");
  assert.ok(result && result.type === "tool_result" && result.ok);
  assert.match(result.result, /reentrant turn on locked session .* refused/);
  assert.equal(finalText(events), "outer done");
});

test("agent retry-after HTTP-date in the past retries without waiting", async () => {
  let calls = 0;
  const provider: ModelProvider = {
    name: "dated-429",
    async complete(): Promise<Completion> {
      calls += 1;
      if (calls === 1) {
        throw new ModelHttpError(
          429,
          "slow down",
          new Date(Date.now() - 60_000).toUTCString()
        );
      }
      return { content: "after the date", toolCalls: [] };
    }
  };
  const { agent } = makeAgent({ provider });
  const session = await agent.createSession("api");
  const started = Date.now();
  const events = await agent.run(session.id, "hi", () => undefined);
  assert.equal(calls, 2);
  assert.equal(finalText(events), "after the date");
  assert.ok(Date.now() - started < 2_000, "a past Retry-After date must not delay the retry");
});

test("agent abort during the retry-after wait stops the turn promptly", async () => {
  const controller = new AbortController();
  let calls = 0;
  const provider: ModelProvider = {
    name: "long-429",
    async complete(): Promise<Completion> {
      calls += 1;
      setTimeout(() => controller.abort(), 15);
      throw new ModelHttpError(429, "slow down", "30");
    }
  };
  const { agent } = makeAgent({ provider });
  const session = await agent.createSession("api");
  const started = Date.now();
  const events = await agent.run(session.id, "hi", () => undefined, {
    signal: controller.signal
  });
  assert.equal(calls, 1, "no retry attempt after the abort");
  assert.ok(Date.now() - started < 2_000, "the 30s wait was interrupted");
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.equal(error.code, "stopped");
});

test("agent pacing wait (default sleep) is interrupted by abort", async () => {
  const controller = new AbortController();
  const tools = new ToolRegistry();
  tools.register(
    tool("pace_probe", async () => {
      setTimeout(() => controller.abort(), 15);
      return { ok: true };
    })
  );
  const { agent, logs } = makeAgent({
    tools,
    provider: scripted([
      { content: "", toolCalls: [{ id: "c1", name: "pace_probe", arguments: "{}" }] },
      { content: "never reached", toolCalls: [] }
    ]),
    // A 1-token/minute cap: the first request always goes (empty
    // ledger), the second must pace-wait for the minute window.
    mutateConfig: (config) => {
      config.agent.inputTokensPerMinute = 1;
    }
  });
  const session = await agent.createSession("api");
  const started = Date.now();
  const events = await agent.run(session.id, "go", () => undefined, {
    signal: controller.signal
  });
  assert.ok(Date.now() - started < 2_000, "the pacing wait was interrupted");
  assert.ok(logs.some((line) => line.includes("pacing model call")), logs.join("\n"));
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.equal(error.code, "stopped");
});

test("agent stored-image pruning strips oldest payloads, keeps metadata and newer images", async () => {
  const big = "data:image/png;base64," + "A".repeat(2_100_000);
  const attachment = (id: string) => ({
    id,
    name: id + ".png",
    mime: "image/png",
    kind: "image" as const,
    dataUrl: big
  });
  const { agent, store } = makeAgent({
    provider: scripted([{ content: "seen", toolCalls: [] }])
  });
  const session = await agent.createSession("api");
  const seeded = await agent.getSession(session.id);
  assert.ok(seeded);
  seeded.messages = [
    { role: "user", content: "first pair", attachments: [attachment("a"), attachment("b")] },
    { role: "user", content: "second", attachments: [attachment("c")] }
  ];
  await store.put("sessions", seeded);

  const events = await agent.run(session.id, "and now?", () => undefined);
  assert.equal(finalText(events), "seen");
  const stored = (await agent.getSession(session.id)) as SessionRecord;
  const [first, second] = stored.messages;
  assert.equal(first?.attachments?.[0]?.dataUrl, undefined, "oldest payload stripped");
  assert.equal(first?.attachments?.[0]?.name, "a.png", "metadata survives pruning");
  assert.ok((first?.attachments?.[1]?.dataUrl?.length ?? 0) > 2_000_000, "newer image kept");
  assert.ok((second?.attachments?.[0]?.dataUrl?.length ?? 0) > 2_000_000, "newest image kept");
});

test("agent regenerate replaces and clears the user message attachments", async () => {
  const { agent } = makeAgent({
    provider: scripted([
      { content: "first answer", toolCalls: [] },
      { content: "second answer", toolCalls: [] },
      { content: "third answer", toolCalls: [] }
    ])
  });
  const session = await agent.createSession("api");
  const note = (id: string, text: string) => ({
    id,
    name: id + ".txt",
    mime: "text/plain",
    kind: "text" as const,
    text
  });
  await agent.run(session.id, "summarize", () => undefined, {
    attachments: [note("old", "old contents")]
  });

  const cleared = await agent.regenerate(session.id, () => undefined, { attachments: [] });
  assert.equal(finalText(cleared), "second answer");
  let stored = (await agent.getSession(session.id)) as SessionRecord;
  assert.equal(stored.messages.filter((m) => m.role === "user").length, 1, "no duplicate user message");
  assert.equal(stored.messages[0]?.attachments, undefined, "empty replacement clears attachments");

  const replaced = await agent.regenerate(session.id, () => undefined, {
    attachments: [note("new", "new contents")]
  });
  assert.equal(finalText(replaced), "third answer");
  stored = (await agent.getSession(session.id)) as SessionRecord;
  assert.equal(stored.messages[0]?.attachments?.[0]?.name, "new.txt");
  assert.equal(stored.messages.at(-1)?.content, "third answer");
});

test("agent dead emit consumer and memory-store failure do not poison the turn", async () => {
  const store = new MemoryStore();
  store.failMemories = true;
  const { agent, logs } = makeAgent({
    store,
    provider: scripted([{ content: "still answered", toolCalls: [] }])
  });
  const session = await agent.createSession("api");
  const events = await agent.run(session.id, "hello there", () => {
    throw new Error("socket closed");
  });
  assert.equal(finalText(events), "still answered");
  assert.ok(
    logs.some((line) => line.includes("memory auto-injection failed: memory table gone")),
    logs.join("\n")
  );
  const stored = await agent.getSession(session.id);
  assert.equal(stored?.messages.at(-1)?.content, "still answered");
});

test("agent synthesis step drops tool calls; content_filter finish is annotated", async () => {
  let runs = 0;
  const tools = new ToolRegistry();
  tools.register(
    tool("synth_probe", async () => {
      runs += 1;
      return { ok: true };
    })
  );
  const { agent } = makeAgent({
    tools,
    provider: scripted([
      { content: "", toolCalls: [{ id: "c1", name: "synth_probe", arguments: "{}" }] },
      // Synthesis (no tools offered): the model tries to call again.
      {
        content: "synthesis text",
        toolCalls: [{ id: "c2", name: "synth_probe", arguments: "{}" }]
      }
    ]),
    mutateConfig: (config) => {
      config.agent.maxSteps = 1;
    }
  });
  const session = await agent.createSession("api");
  const events = await agent.run(session.id, "go", () => undefined);
  assert.equal(runs, 1, "the synthesis-step call was dropped, not run");
  assert.equal(finalText(events), "synthesis text");

  const filtered = makeAgent({
    provider: scripted([
      { content: "partial reply", toolCalls: [], finishReason: "content_filter" }
    ])
  });
  const filteredSession = await filtered.agent.createSession("api");
  const filteredEvents = await filtered.agent.run(filteredSession.id, "hi", () => undefined);
  assert.match(finalText(filteredEvents), /partial reply/);
  assert.match(finalText(filteredEvents), /cut short by a content filter/);
  const end = filteredEvents.find((event) => event.type === "turn_end");
  assert.ok(end && end.type === "turn_end");
  assert.equal(end.finishReason, "content_filter");
});

test("agent shrink retry prunes grouped schemas to core on the last try", async () => {
  const tools = new ToolRegistry();
  const noop = async () => ({ ok: true });
  tools.register(tool("core_tool", noop, { group: "core" }));
  tools.register(tool("plain_tool", noop));
  tools.register(tool("tool_search", noop, { group: "meta", keywords: ["zebra"] }));
  tools.register(tool("grouped_tool", noop, { group: "special", keywords: ["zebra"] }));
  const attempts: string[][] = [];
  const provider: ModelProvider = {
    name: "too-large-twice",
    async complete(request: ModelRequest): Promise<Completion> {
      attempts.push(request.tools.map((spec) => spec.name));
      if (attempts.length < 3) throw new ModelHttpError(413, "request too large", null);
      return { content: "small enough", toolCalls: [] };
    }
  };
  const { agent } = makeAgent({ tools, provider });
  const session = await agent.createSession("api");
  const events = await agent.run(session.id, "zebra please", () => undefined);
  assert.equal(finalText(events), "small enough");
  assert.deepEqual(attempts[0], ["core_tool", "grouped_tool", "plain_tool", "tool_search"]);
  assert.deepEqual(
    attempts[2],
    ["core_tool", "plain_tool", "tool_search"],
    "last shrink try keeps only core/ungrouped/tool_search schemas"
  );
});

test("agent eligible-but-unoffered lazy tool is activated when the model names it", async () => {
  let runs = 0;
  const tools = new ToolRegistry();
  tools.register(
    tool(
      "special_probe",
      async () => {
        runs += 1;
        return { ran: true };
      },
      { group: "special", keywords: ["unobtainium"] }
    )
  );
  const { agent } = makeAgent({
    tools,
    provider: scripted([
      { content: "", toolCalls: [{ id: "c1", name: "special_probe", arguments: "{}" }] },
      { content: "done", toolCalls: [] }
    ])
  });
  const session = await agent.createSession("api");
  const events = await agent.run(session.id, "do the thing", () => undefined);
  assert.equal(runs, 1);
  const result = events.find((event) => event.type === "tool_result");
  assert.ok(result && result.type === "tool_result" && result.ok);
  assert.match(result.result, /"ran":true/);
});

test("agent classified non-retryable tool failure is the step-limit answer", async () => {
  const tools = new ToolRegistry();
  tools.register(
    tool("reconnect_probe", async () => {
      throw new ToolError("Reconnect the thing in Settings to continue.", {
        code: "thing_reconnect",
        retryable: false
      });
    })
  );
  const { agent } = makeAgent({
    tools,
    provider: scripted([
      { content: "", toolCalls: [{ id: "c1", name: "reconnect_probe", arguments: "{}" }] },
      { content: "", toolCalls: [] } // synthesis comes back empty
    ]),
    mutateConfig: (config) => {
      config.agent.maxSteps = 1;
    }
  });
  const session = await agent.createSession("api");
  const events = await agent.run(session.id, "go", () => undefined);
  assert.equal(finalText(events), "Reconnect the thing in Settings to continue.");
});

/* ------------------------------- browser -------------------------------- */

interface SentCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

class FakeSocket implements BrowserWebSocket {
  static instances: FakeSocket[] = [];
  static screenshotData = Buffer.from("png").toString("base64");
  static navigateCloseOnce = false;
  static evaluateValue: ((expression: string) => unknown) | undefined;
  readonly sent: SentCommand[] = [];
  private readonly listeners = new Map<string, Set<(event: BrowserWebSocketEvent) => void>>();
  closed = false;
  closeAttempts = 0;
  closeThrows = false;
  sendThrows = false;
  autoOpen = true;
  onSend: ((command: SentCommand, socket: FakeSocket) => void) | undefined;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
    setTimeout(() => {
      if (!this.autoOpen) return;
      if (url.includes("fail-provider")) {
        this.emit("error", { message: "upgrade refused" });
        this.emit("close", { code: 1011 });
      } else {
        this.emit("open", {});
      }
    }, 0);
  }

  addEventListener(type: string, listener: (event: BrowserWebSocketEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  emit(type: string, event: BrowserWebSocketEvent): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  close(): void {
    this.closeAttempts += 1;
    if (this.closeThrows) throw new Error("already gone");
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code: 1000 });
  }

  reply(command: SentCommand, result: Record<string, unknown>): void {
    queueMicrotask(() =>
      this.emit("message", { data: JSON.stringify({ id: command.id, result }) })
    );
  }

  replyError(command: SentCommand, error: Record<string, unknown>): void {
    queueMicrotask(() =>
      this.emit("message", { data: JSON.stringify({ id: command.id, error }) })
    );
  }

  send(data: string): void {
    if (this.sendThrows) throw new Error("socket not open");
    const command = JSON.parse(data) as SentCommand;
    this.sent.push(command);
    if (this.onSend) {
      this.onSend(command, this);
      return;
    }
    switch (command.method) {
      case "Target.createTarget":
        this.reply(command, { targetId: "target-1" });
        break;
      case "Target.attachToTarget":
        this.reply(command, { sessionId: "session-1" });
        break;
      case "Page.navigate":
        if (FakeSocket.navigateCloseOnce) {
          FakeSocket.navigateCloseOnce = false;
          queueMicrotask(() => this.emit("close", { code: 1011 }));
          break;
        }
        this.reply(command, { frameId: "frame-1" });
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: "session-1" })
          })
        );
        break;
      case "Page.captureScreenshot":
        this.reply(command, { data: FakeSocket.screenshotData });
        break;
      case "Runtime.evaluate": {
        const expression = String(command.params.expression);
        const value = expression.includes("__bludSnapshot")
          ? { url: "https://example.com/", title: "Example", text: "hi", elements: [] }
          : FakeSocket.evaluateValue?.(expression);
        this.reply(command, { result: { type: "object", value } });
        break;
      }
      default:
        this.reply(command, {});
    }
  }
}

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

const oneProvider: BrowserConfig = {
  chain: [
    { name: "lane-a", endpoint: "wss://lane-a.example/cdp", tokenEnv: "T", token: "tok" }
  ]
};

function browserManager(config: BrowserConfig, extra: object = {}): BrowserManager {
  FakeSocket.instances = [];
  FakeSocket.screenshotData = Buffer.from("png").toString("base64");
  FakeSocket.navigateCloseOnce = false;
  FakeSocket.evaluateValue = undefined;
  return new BrowserManager({
    config,
    webSocketFactory: (url: string) => new FakeSocket(url),
    sleep: async () => undefined,
    lookup: publicLookup,
    env: {},
    loadTimeoutMs: 1_000,
    ...extra
  });
}

test("browser kernel api base: https anywhere, http only on loopback", () => {
  const entry = (name: string, apiBaseUrl: string) => ({
    name,
    endpoint: "api",
    kind: "kernel" as const,
    token: "kernel-key",
    apiBaseUrl
  });
  const normalized = normalizeBrowserConfig(
    {
      chain: [
        entry("loopback-ip", "http://127.0.0.1:8080/"),
        entry("loopback-name", "http://localhost:8080"),
        entry("loopback-v6", "http://[::1]:8080"),
        entry("public-http", "http://kernel.example"),
        entry("garbage", "not a url"),
        entry("ftp", "ftp://kernel.example"),
        entry("https", "https://kernel.example/")
      ]
    },
    {}
  );
  assert.deepEqual(
    normalized.providers.map((provider) => [provider.name, provider.configured, provider.apiBaseUrl]),
    [
      ["loopback-ip", true, "http://127.0.0.1:8080"],
      ["loopback-name", true, "http://localhost:8080"],
      ["loopback-v6", true, "http://[::1]:8080"],
      ["public-http", false, ""],
      ["garbage", false, ""],
      ["ftp", false, ""],
      ["https", true, "https://kernel.example"]
    ]
  );
});

test("browser eval results: objects pass through, oversized objects truncate", async () => {
  const mgr = browserManager(oneProvider);
  try {
    await mgr.open("operator", "https://example.com/");
    FakeSocket.evaluateValue = (expression) =>
      expression.includes("smallObject")
        ? { answer: 42 }
        : expression.includes("listValue")
          ? [1, 2, 3]
          : { blob: "x".repeat(15_000) };
    assert.deepEqual(await mgr.evaluate("operator", "smallObject"), { answer: 42 });
    assert.deepEqual(await mgr.evaluate("operator", "listValue"), [1, 2, 3]);
    const truncated = (await mgr.evaluate("operator", "bigObject")) as {
      truncated: boolean;
      preview: string;
    };
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.preview.length, 12_000);
    assert.match(truncated.preview, /^\{"blob":"x+/);
  } finally {
    await mgr.closeAll();
  }
});

test("browser default websocket factory: missing global and refused loopback", async () => {
  const config: BrowserConfig = {
    chain: [{ name: "local", endpoint: "ws://127.0.0.1:9/cdp", token: "" }]
  };
  const globalRecord = globalThis as { WebSocket?: unknown };
  const original = globalRecord.WebSocket;
  try {
    globalRecord.WebSocket = undefined;
    const noGlobal = new BrowserManager({
      config,
      sleep: async () => undefined,
      lookup: publicLookup,
      env: {},
      connectTimeoutMs: 500
    });
    await assert.rejects(
      () => noGlobal.open("operator", "https://example.com/"),
      /could not start a browser session/
    );
    assert.match(noGlobal.status().providers[0]?.lastFailure ?? "", /no global WebSocket/);
  } finally {
    globalRecord.WebSocket = original;
  }

  // Real global WebSocket against a refused loopback port: the
  // factory constructs it, the connect fails, the lane cools down.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const refused = new BrowserManager({
    config: { chain: [{ name: "local", endpoint: "ws://127.0.0.1:" + port + "/cdp", token: "" }] },
    sleep: async () => undefined,
    lookup: publicLookup,
    env: {},
    connectTimeoutMs: 2_000
  });
  await assert.rejects(
    () => refused.open("operator", "https://example.com/"),
    /could not start a browser session/
  );
  assert.equal(refused.status().providers[0]?.failures, 1);
});

test("browser CdpClient: errors, malformed frames, timeouts and close semantics", async () => {
  FakeSocket.instances = [];
  const client = await CdpClient.connect(
    "ws://provider.example/cdp",
    (url) => new FakeSocket(url),
    1_000,
    1_000
  );
  const socket = FakeSocket.instances[0] as FakeSocket;

  // A throwing event handler does not stop later handlers.
  const seen: Record<string, unknown>[] = [];
  client.on("Page.boom", () => {
    throw new Error("handler bug");
  });
  client.on("Page.boom", (params) => seen.push(params));
  socket.emit("message", {
    data: JSON.stringify({ method: "Page.boom", params: { n: 1 }, sessionId: "s1" })
  });
  assert.deepEqual(seen, [{ n: 1 }]);

  // Malformed frames and socket errors are ignored; the client lives.
  socket.emit("message", { data: "not json{" });
  socket.emit("message", { data: 123 });
  socket.emit("error", { message: "transient" });
  assert.equal(client.closed, false);
  assert.deepEqual(await client.send("Target.createTarget"), { targetId: "target-1" });

  // CDP error responses reject with the provider detail (or a default).
  socket.onSend = (command, sock) => sock.replyError(command, { message: "no such target" });
  await assert.rejects(() => client.send("Bad.method"), /Bad\.method failed: no such target/);
  socket.onSend = (command, sock) => sock.replyError(command, { code: -32000 });
  await assert.rejects(() => client.send("Bad2.method"), /Bad2\.method failed: CDP error/);

  // A socket that throws on send rejects the command, not the process.
  socket.onSend = undefined;
  socket.sendThrows = true;
  await assert.rejects(
    () => client.send("Target.createTarget"),
    /failed to send browser command: Target\.createTarget/
  );
  socket.sendThrows = false;

  // Command timeout; the late reply afterwards is ignored.
  socket.onSend = () => undefined;
  await assert.rejects(
    () => client.send("Hang.method", {}, undefined, 20),
    /browser command timed out: Hang\.method/
  );
  const lateId = socket.sent.at(-1)?.id;
  socket.emit("message", { data: JSON.stringify({ id: lateId, result: { late: true } }) });

  // Close rejects pending commands; a throwing close handler is ignored.
  const pending = client.send("Pending.method");
  const pendingAssertion = assert.rejects(pending, /connection closed \(code 1011\)/);
  let closeSeen = false;
  client.onClose(() => {
    throw new Error("close handler bug");
  });
  client.onClose(() => {
    closeSeen = true;
  });
  socket.emit("close", { code: 1011 });
  await pendingAssertion;
  assert.equal(closeSeen, true);
  assert.equal(client.closed, true);
  await assert.rejects(() => client.send("Target.createTarget"), /connection closed \(code 1011\)/);

  // close() tolerates a socket whose close() throws.
  FakeSocket.instances = [];
  const client2 = await CdpClient.connect(
    "ws://provider.example/cdp",
    (url) => new FakeSocket(url),
    1_000,
    1_000
  );
  const socket2 = FakeSocket.instances[0] as FakeSocket;
  socket2.closeThrows = true;
  client2.close();
  assert.equal(socket2.closeAttempts, 1);
  assert.equal(client2.closed, true);
  await assert.rejects(() => client2.send("Target.createTarget"), /connection closed/);

  // Connect timeout closes the socket (tolerating a throwing close).
  FakeSocket.instances = [];
  const connectAssertion = assert.rejects(
    CdpClient.connect(
      "ws://provider.example/cdp",
      (url) => {
        const sock = new FakeSocket(url);
        sock.autoOpen = false;
        sock.closeThrows = true;
        return sock;
      },
      20,
      1_000
    ),
    /timed out connecting to browser provider/
  );
  await connectAssertion;
  assert.equal(FakeSocket.instances[0]?.closeAttempts, 1);
});

test("browser screenshot: decoded payload over the 5MB cap is refused", async () => {
  const mgr = browserManager(oneProvider);
  try {
    await mgr.open("operator", "https://example.com/");
    // Encoded length sits inside the pre-decode allowance, but the
    // decoded bytes land one past the 5MB cap.
    FakeSocket.screenshotData = "A".repeat(6_990_508);
    await assert.rejects(
      () => mgr.screenshot("operator"),
      /browser_screenshot: image exceeds the 5MB cap; not saved/
    );
  } finally {
    await mgr.closeAll();
  }
});

const kernelChain: BrowserConfig = {
  chain: [
    { name: "kernel", endpoint: "api", kind: "kernel", tokenEnv: "KERNEL_API_KEY", token: "kernel-key" }
  ]
};

test("browser kernel: invalid JSON, unusable CDP URL, failing DELETE on close", async () => {
  // Invalid JSON create response.
  const badJsonCalls: string[] = [];
  const badJson = browserManager(kernelChain, {
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      badJsonCalls.push((init?.method ?? "GET") + " " + String(input));
      return new Response("not json{", { status: 200 });
    }) as typeof fetch
  });
  await assert.rejects(
    () => badJson.open("operator", "https://example.com/"),
    /could not start a browser session/
  );
  assert.match(
    badJson.status().providers[0]?.lastFailure ?? "",
    /Kernel session creation returned an invalid response/
  );
  assert.deepEqual(badJsonCalls, ["POST https://api.onkernel.com/browsers"]);

  // CDP URL that does not parse: the created session is deleted.
  const badUrlCalls: string[] = [];
  const badUrl = browserManager(kernelChain, {
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      badUrlCalls.push((init?.method ?? "GET") + " " + String(input));
      if ((init?.method ?? "GET") === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ id: "sess-bad-url", cdp_ws_url: "::not a url::" });
    }) as typeof fetch
  });
  await assert.rejects(
    () => badUrl.open("operator", "https://example.com/"),
    /could not start a browser session/
  );
  assert.deepEqual(badUrlCalls, [
    "POST https://api.onkernel.com/browsers",
    "DELETE https://api.onkernel.com/browsers/sess-bad-url"
  ]);
  assert.match(badUrl.status().providers[0]?.lastFailure ?? "", /usable CDP websocket URL/);

  // DELETE that throws during close: close still succeeds (best effort).
  const deleteCalls: string[] = [];
  const failingDelete = browserManager(kernelChain, {
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      deleteCalls.push((init?.method ?? "GET") + " " + String(input));
      if ((init?.method ?? "GET") === "DELETE") throw new Error("network down");
      return Response.json({ id: "sess-del", cdp_ws_url: "wss://kernel.example/cdp" });
    }) as typeof fetch
  });
  const opened = await failingDelete.open("operator", "https://example.com/");
  assert.equal(opened.provider, "kernel");
  assert.equal(await failingDelete.closeSession("operator"), true);
  assert.deepEqual(deleteCalls, [
    "POST https://api.onkernel.com/browsers",
    "DELETE https://api.onkernel.com/browsers/sess-del"
  ]);
  assert.equal(failingDelete.status().sessions, 0);
});

test("browser all providers cooling down reports the retry delay", async () => {
  const now = 1_700_000_000_000;
  const mgr = browserManager(
    { chain: [{ name: "lane-a", endpoint: "wss://fail-provider.example/cdp", token: "" }] },
    { now: () => now }
  );
  await assert.rejects(
    () => mgr.open("operator", "https://example.com/"),
    /could not start a browser session/
  );
  await assert.rejects(
    () => mgr.open("operator", "https://example.com/"),
    /the browser is recovering from errors; retry in about 60s/
  );
  assert.equal(mgr.status().providers[0]?.cooldownRemainingMs, 60_000);
});

test("browser fresh session navigation drop discards the session, retry works", async () => {
  const mgr = browserManager(oneProvider);
  try {
    FakeSocket.navigateCloseOnce = true;
    await assert.rejects(
      () => mgr.open("operator", "https://example.com/"),
      /connection closed \(code 1011\)/
    );
    assert.equal(mgr.status().sessions, 0, "the dropped session was discarded");
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "lane-a");
    assert.equal(opened.title, "Example");
  } finally {
    await mgr.closeAll();
  }
});

/* --------------------------------- model --------------------------------- */

test("model normalizeCompletion: unparseable structured args never dedupe textual calls", () => {
  const textual = '<tool_call>{"name":"exec","arguments":{"command":"ls"}}</tool_call>';
  const invalid = normalizeCompletion({
    content: textual,
    toolCalls: [{ id: "c1", name: "exec", arguments: " {oops " }]
  });
  assert.equal(invalid.toolCalls.length, 2, "both calls kept: args cannot be proven identical");
  assert.equal(invalid.toolCalls[0]?.arguments, " {oops ", "structured args preserved verbatim");
  assert.equal(invalid.toolCalls[1]?.arguments, '{"command":"ls"}');

  const bigintArgs = normalizeCompletion({
    content: textual,
    toolCalls: [
      { id: "c1", name: "exec", arguments: 10n as unknown as string }
    ]
  });
  assert.equal(bigintArgs.toolCalls.length, 2);
  assert.equal(bigintArgs.toolCalls[0]?.arguments, "{}", "non-string unserializable args become {}");
});

test("model textual tool calls: plain function, JSON-string args, unparseable, truncated", () => {
  const plain = extractTextualToolCalls(
    "<tool_call><function>exec<parameter=command>ls -la</parameter></function></tool_call>"
  );
  assert.equal(plain.content, "");
  assert.deepEqual(
    plain.toolCalls.map((call) => [call.name, call.arguments]),
    [["exec", '{"command":"ls -la"}']]
  );

  const jsonStringArgs = extractTextualToolCalls(
    "<tool_call>" +
      JSON.stringify({ name: "exec", arguments: JSON.stringify({ command: "pwd" }) }) +
      "</tool_call>"
  );
  assert.deepEqual(
    jsonStringArgs.toolCalls.map((call) => [call.name, call.arguments]),
    [["exec", '{"command":"pwd"}']]
  );

  const badJsonStringArgs = extractTextualToolCalls(
    "<tool_call>" +
      JSON.stringify({ name: "exec", arguments: "oops{" }) +
      "</tool_call>"
  );
  assert.deepEqual(
    badJsonStringArgs.toolCalls.map((call) => [call.name, call.arguments]),
    [["exec", "{}"]],
    "unparseable arguments string degrades to empty args, call still runs"
  );

  const unparseable = extractTextualToolCalls(
    '<tool_call>{"name":"exec", broken}</tool_call>hello'
  );
  assert.equal(unparseable.content, "hello", "markup stripped, prose kept");
  assert.deepEqual(unparseable.toolCalls, []);

  const truncated = extractTextualToolCalls(
    'Working on it {"name":"exec","arguments":{"command":"ls"}',
    new Set(["exec"])
  );
  assert.equal(truncated.content, "Working on it", "truncated JSON call never surfaces");
  assert.deepEqual(truncated.toolCalls, []);

  const bareStringArgs = extractTextualToolCalls(
    JSON.stringify({ name: "exec", arguments: JSON.stringify({ command: "pwd" }) }),
    new Set(["exec"])
  );
  assert.deepEqual(
    bareStringArgs.toolCalls.map((call) => [call.name, call.arguments]),
    [["exec", '{"command":"pwd"}']]
  );

  const bareBadArgs = extractTextualToolCalls(
    JSON.stringify({ name: "exec", arguments: "oops{" }),
    new Set(["exec"])
  );
  assert.deepEqual(
    bareBadArgs.toolCalls.map((call) => [call.name, call.arguments]),
    [["exec", "{}"]]
  );
});

test("model ScriptedModel delay resolves, and abort interrupts the delay", async () => {
  const delayed = new ScriptedModel([{ content: "slow hello", toolCalls: [], delayMs: 15 }]);
  const completion = await delayed.complete({ messages: [], tools: [] });
  assert.equal(completion.content, "slow hello");
  assert.ok(!("delayMs" in completion), "delayMs is not part of the completion");

  const controller = new AbortController();
  const hanging = new ScriptedModel([{ content: "never", toolCalls: [], delayMs: 5_000 }]);
  const started = Date.now();
  const pending = hanging.complete({ messages: [], tools: [], signal: controller.signal });
  const assertion = assert.rejects(pending, /aborted/);
  setTimeout(() => controller.abort(), 15);
  await assertion;
  assert.ok(Date.now() - started < 2_000);
});

function openAiModel(fetchFn: typeof fetch, retries = 2): OpenAICompatibleModel {
  return new OpenAICompatibleModel({
    baseUrl: "https://api.example.com/v1",
    apiKey: "test-key",
    model: "test-model",
    maxTokens: 100,
    retries,
    backoffMs: 1,
    fetchFn
  });
}

const okCompletion = () =>
  Response.json({
    choices: [{ message: { content: "recovered" }, finish_reason: "stop" }]
  });

const modelRequest = (signal?: AbortSignal): ModelRequest => ({
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  ...(signal ? { signal } : {})
});

test("model retry-after seconds and HTTP-date are honoured before retrying", async () => {
  for (const retryAfter of ["0.01", new Date(Date.now() - 60_000).toUTCString()]) {
    let calls = 0;
    const model = openAiModel(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": retryAfter }
        });
      }
      return okCompletion();
    });
    const started = Date.now();
    const completion = await model.complete(modelRequest());
    assert.equal(completion.content, "recovered", retryAfter);
    assert.equal(calls, 2);
    assert.ok(Date.now() - started < 2_000, "short/past Retry-After does not stall: " + retryAfter);
  }
});

test("model abort during retry backoff stops immediately", async () => {
  const controller = new AbortController();
  let calls = 0;
  const model = openAiModel(async () => {
    calls += 1;
    setTimeout(() => controller.abort(), 15);
    return new Response("slow down", {
      status: 429,
      headers: { "retry-after": "30" }
    });
  });
  const started = Date.now();
  await assert.rejects(() => model.complete(modelRequest(controller.signal)), /aborted/);
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 2_000, "the 30s backoff was interrupted");
});

function sseResponse(chunks: string[], onCancel?: () => void): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel() {
      onCancel?.();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

const sseFrame = (payload: unknown) => "data: " + JSON.stringify(payload) + "\n\n";

test("model stream abort in the delta callback cancels before the next chunk", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const model = openAiModel(
    async () =>
      sseResponse(
        [
          sseFrame({ choices: [{ delta: { content: "hi" } }] }),
          sseFrame({ choices: [{ delta: { content: " there" }, finish_reason: "stop" }] }),
          "data: [DONE]\n\n"
        ],
        () => {
          cancelled = true;
        }
      ),
    0
  );
  const deltas: string[] = [];
  await assert.rejects(
    () =>
      model.completeStreaming(modelRequest(controller.signal), (text) => {
        deltas.push(text);
        controller.abort(new Error("user stopped"));
      }),
    /user stopped/
  );
  assert.deepEqual(deltas, ["hi"]);
  assert.equal(cancelled, true, "the response body reader was cancelled");
});

test("model stream content cap and total byte cap refuse runaway streams", async () => {
  const bigDelta = "x".repeat(2_200_000);
  const contentModel = openAiModel(
    async () =>
      sseResponse([
        sseFrame({ choices: [{ delta: { content: bigDelta } }] }),
        sseFrame({ choices: [{ delta: { content: bigDelta }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n"
      ]),
    0
  );
  const deltaLengths: number[] = [];
  await assert.rejects(
    () =>
      contentModel.completeStreaming(modelRequest(), (text) => deltaLengths.push(text.length)),
    /model stream exceeded 4194304 chars/
  );
  assert.deepEqual(deltaLengths, [2_200_000], "first delta emitted, cap hit on the second");

  // Keepalive comment frames: no content, but unbounded bytes.
  const commentChunk = ":" + "x".repeat(999_997) + "\n\n";
  let fetches = 0;
  const byteModel = openAiModel(async () => {
    fetches += 1;
    return sseResponse(Array.from({ length: 9 }, () => commentChunk));
  });
  await assert.rejects(
    () => byteModel.completeStreaming(modelRequest(), () => undefined),
    /model stream exceeded total byte cap/
  );
  assert.equal(fetches, 1, "a capped stream is not retried");
});

function chainProvider(
  complete: (request: ModelRequest) => Promise<Completion>
): StreamingModelProvider {
  return {
    name: "chain-fake",
    complete,
    completeStreaming: async (request, onDelta) => {
      const completion = await complete(request);
      if (completion.content) onDelta(completion.content);
      return completion;
    }
  };
}

test("model chain wait cap: minute-window wait fails honestly, no pacing", async () => {
  let now = 1_700_000_000_000;
  const waits: number[] = [];
  let calls = 0;
  const chain = new ModelChain(
    [
      {
        label: "capped",
        tokensPerMinute: 5,
        provider: chainProvider(async () => {
          calls += 1;
          return { content: "served " + calls, toolCalls: [] };
        })
      }
    ],
    {
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      }
    }
  );
  assert.equal((await chain.complete(modelRequest())).content, "served 1");
  // The ledger entry ages out in 60s, past the ~30s total wait cap:
  // the second request fails honestly instead of pacing.
  await assert.rejects(chain.complete(modelRequest()), /model chain exhausted/);
  assert.deepEqual(waits, []);
  assert.equal(calls, 1);
});

test("model chain abort landing before the ledger wait rejects instead of waiting", async () => {
  const controller = new AbortController();
  const logs: string[] = [];
  let calls = 0;
  let nowRef = 1_700_000_000_000;
  const chain = new ModelChain(
    [
      {
        label: "capped",
        tokensPerMinute: 5,
        provider: chainProvider(async () => {
          calls += 1;
          return { content: "served", toolCalls: [] };
        })
      }
    ],
    {
      now: () => nowRef,
      log: (message) => {
        logs.push(message);
        if (message.includes("all entries exhausted")) controller.abort();
      }
    }
  );
  assert.equal((await chain.complete(modelRequest())).content, "served");
  nowRef += 40_000; // 20s of window left: inside the wait cap
  const started = Date.now();
  await assert.rejects(() => chain.complete(modelRequest(controller.signal)), /aborted/);
  assert.ok(Date.now() - started < 2_000, "did not sit out the minute window");
  assert.equal(calls, 1);
  assert.ok(logs.some((line) => line.includes("all entries exhausted")));
});
