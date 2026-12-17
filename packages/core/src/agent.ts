import type { Config } from "./config.js";
import type { Store } from "./store.js";
import type { ToolContext, ToolRegistry } from "./tools.js";
import type { ChatMessage, CostMeter, ModelProvider, StreamingModelProvider, ToolCall, ToolSpec } from "./model.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { SkillRegistry } from "@blud/skills";
import { newId, nowIso } from "./ids.js";

export const SESSIONS = "sessions";

export interface SessionRecord {
  id: string;
  channel: string;
  externalId?: string;
  /**
   * Account that owns this session. Absent on operator and legacy
   * (pre-tenancy) sessions. Channel-originated sessions carry a synthetic
   * "channel:<channel>:<senderId>" scope instead of an account id, so
   * their workspace/memories are isolated per sender without granting
   * account privileges. Neither kind is ever visible to, or reusable by,
   * a signed-in account.
   */
  accountId?: string;
  skills: string[];
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

export type AgentEvent =
  | { type: "turn_start"; sessionId: string }
  | { type: "message"; sessionId: string; message: ChatMessage }
  | { type: "tool_call"; sessionId: string; id: string; name: string; arguments: string }
  | { type: "tool_result"; sessionId: string; id: string; name: string; ok: boolean; result: string }
  | { type: "delta"; sessionId: string; text: string }
  | { type: "turn_end"; sessionId: string; steps: number; usage?: { inputTokens: number; outputTokens: number } }
  | { type: "error"; sessionId: string; message: string };

export interface AgentDeps {
  config: Config;
  store: Store;
  tools: ToolRegistry;
  provider: ModelProvider;
  skills: SkillRegistry;
  /** Optional process-wide token and cost totals. */
  meter?: CostMeter;
}

const TOOL_RESULT_CAP = 8000;

function normalizeToolArgs(raw: string): string {
  if (!raw.trim()) return "{}";
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return raw.trim();
  }
}

function cap(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit) + "\n[truncated " + (text.length - limit) + " chars]";
}

export class Agent {
  private readonly deps: AgentDeps;

  constructor(deps: AgentDeps) {
    this.deps = deps;
  }

  async listSessions(): Promise<SessionRecord[]> {
    const sessions = await this.deps.store.list<SessionRecord>(SESSIONS);
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    return this.deps.store.get<SessionRecord>(SESSIONS, id);
  }

  async createSession(
    channel: string,
    externalId?: string,
    skills: string[] = [],
    accountId?: string
  ): Promise<SessionRecord> {
    const session: SessionRecord = {
      id: newId("sess"),
      channel,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      skills,
      messages: []
    };
    if (externalId) session.externalId = externalId;
    if (accountId) session.accountId = accountId;
    return this.deps.store.put(SESSIONS, session);
  }

  /**
   * Resolve the session bound to a channel thread, creating it on first
   * contact. Ownership is part of the match: an account session is never
   * reused for an operator/channel turn with the same channel + externalId,
   * and vice versa.
   */
  async sessionFor(
    channel: string,
    externalId: string | undefined,
    skills: string[] = [],
    accountId?: string
  ): Promise<SessionRecord> {
    const sessions = await this.deps.store.list<SessionRecord>(SESSIONS);
    const existing = sessions.find(
      (session) =>
        session.channel === channel &&
        session.externalId === externalId &&
        (session.accountId ?? undefined) === (accountId ?? undefined)
    );
    if (existing) return existing;
    return this.createSession(channel, externalId, skills, accountId);
  }

  /**
   * Workspace for a session owner: accounts get an isolated directory under
   * <workspaceDir>/accounts/<accountId>; operator/legacy/channel sessions
   * keep the workspace root. Account ids are generated (hex), but validate
   * before using one as a path component anyway — anything unexpected is
   * hex-encoded so it can never traverse or collide with a plain id.
   */
  workspaceDirFor(accountId?: string): string {
    if (!accountId) return this.deps.config.workspaceDir;
    const component = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(accountId)
      ? accountId
      : "id-" + Buffer.from(accountId, "utf8").toString("hex");
    return join(this.deps.config.workspaceDir, "accounts", component);
  }

  systemPrompt(session: SessionRecord, specs: ToolSpec[] = this.deps.tools.specs()): string {
    const config = this.deps.config;
    const parts = [
      config.agent.identity,
      "",
      "Current time (UTC): " + nowIso(),
      "Workspace directory: " + this.workspaceDirFor(session.accountId),
      "Session channel: " + session.channel,
      "",
      "Skills available:",
      this.deps.skills.catalog()
    ];

    if (session.skills.length > 0) {
      const activation = this.deps.skills.activation(session.skills);
      if (activation.length > 0) parts.push("", "Active skill instructions:", activation);
    }

    if (specs.length === 0) {
      parts.push("", "No tools are available for this request. Answer from what you already know.");
    } else {
      parts.push(
        "",
        "Tools you can call. Call them yourself whenever the user's request needs one - the user will describe what they want in plain words, not by tool name, and you must never write a tool name or tool-call syntax in a reply:",
        ...specs.map((spec) => "- " + spec.name + ": " + spec.description.split("\n")[0].slice(0, 200)),
        "",
        "Rules: if the user asks for something a tool above does (for example \"list my repos\" or \"what are my GitHub repos\"), call that tool directly instead of asking how. Call each tool at most once per request with the same arguments; when you already have a tool result, use it and give the user a normal plain-text answer."
      );
    }
    return parts.join("\n");
  }

  /**
   * Older turns are folded into one summary message instead of being dropped:
   * a tool call whose result was cut off leaves a dangling tool message, which
   * the provider rejects, and a summary keeps what the user already decided.
   */
  private compact(messages: ChatMessage[], keep: number): ChatMessage[] {
    if (messages.length <= keep) return messages;
    const cut = messages.length - keep;
    const older = messages.slice(0, cut);
    const asks = older
      .filter((message) => message.role === "user")
      .map((message) => "- " + message.content.replace(/\s+/g, " ").slice(0, 160));
    const tools = older.filter((message) => message.role === "tool").map((message) => message.name ?? "tool");
    const summary = [
      "Earlier in this conversation (compacted from " + older.length + " messages):",
      asks.length > 0 ? "Requests so far:\n" + asks.join("\n") : "No earlier requests recorded.",
      tools.length > 0 ? "Tools already used: " + [...new Set(tools)].join(", ") + "." : ""
    ]
      .filter(Boolean)
      .join("\n");

    let rest = messages.slice(cut);
    // Never start the kept window mid tool-call: a tool message needs its call.
    while (rest.length > 0 && rest[0].role === "tool") rest = rest.slice(1);
    return [{ role: "system", content: summary }, ...rest];
  }

  private context(session: SessionRecord, specs?: ToolSpec[]): ChatMessage[] {
    const limit = this.deps.config.agent.maxContextMessages;
    const history = this.compact(session.messages, limit);
    return [{ role: "system", content: this.systemPrompt(session, specs) }, ...history];
  }

  async run(
    sessionId: string,
    text: string,
    emit: (event: AgentEvent) => void,
    options: {
      signal?: AbortSignal;
      connectionToken?: (provider: string) => Promise<string | undefined>;
      /** Tools withheld from this turn entirely (e.g. schedule_create on channel turns). */
      excludeTools?: string[];
    } = {}
  ): Promise<AgentEvent[]> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error("unknown session: " + sessionId);

    const events: AgentEvent[] = [];
    const send = (event: AgentEvent) => {
      events.push(event);
      emit(event);
    };

    const userMessage: ChatMessage = { role: "user", content: text };
    session.messages.push(userMessage);
    send({ type: "message", sessionId, message: userMessage });
    send({ type: "turn_start", sessionId });

    const workspaceDir = this.workspaceDirFor(session.accountId);
    await mkdir(workspaceDir, { recursive: true });
    const ctx: ToolContext = {
      workspaceDir,
      store: this.deps.store,
      config: this.deps.config,
      sessionId,
      ...(session.accountId ? { accountId: session.accountId } : {}),
      signal: options.signal,
      ...(options.connectionToken ? { connectionToken: options.connectionToken } : {})
    };

    // GitHub tools are only offered when this account has GitHub connected,
    // so the model never tries to call a connection that does not exist.
    let githubConnected = false;
    if (options.connectionToken) {
      try {
        githubConnected = Boolean(await options.connectionToken("github"));
      } catch {
        githubConnected = false;
      }
    }
    const excluded = new Set(options.excludeTools ?? []);
    const specs = this.deps.tools
      .specs()
      .filter((spec) => !excluded.has(spec.name))
      .filter((spec) => !spec.name.startsWith("github_") || githubConnected);

    // A tool already called in this turn is not called again: a repeat gets a
    // "you already have the result" reply, and the next step is sent without
    // tools so the model has to answer in plain text instead of looping.
    const seenCalls = new Map<string, string>();
    let toolsDisabled = false;

    let steps = 0;
    try {
      for (; steps < this.deps.config.agent.maxSteps; steps += 1) {
        const request = {
          messages: this.context(session, specs),
          tools: toolsDisabled ? [] : specs,
          signal: options.signal
        };
        const streaming = this.deps.provider as Partial<StreamingModelProvider>;
        const completion =
          typeof streaming.completeStreaming === "function"
            ? await streaming.completeStreaming(request, (text) => send({ type: "delta", sessionId, text }))
            : await this.deps.provider.complete(request);
        this.deps.meter?.add(completion.usage);

        if (completion.toolCalls.length === 0) {
          const assistant: ChatMessage = { role: "assistant", content: completion.content };
          session.messages.push(assistant);
          send({ type: "message", sessionId, message: assistant });
          await this.persist(session);
          send({ type: "turn_end", sessionId, steps: steps + 1, usage: completion.usage });
          return events;
        }

        const assistant: ChatMessage = {
          role: "assistant",
          content: completion.content,
          toolCalls: completion.toolCalls
        };
        session.messages.push(assistant);
        send({ type: "message", sessionId, message: assistant });

        let repeated = false;
        for (const call of completion.toolCalls) {
          const key = call.name + "|" + normalizeToolArgs(call.arguments);
          const previous = seenCalls.get(key);
          if (previous !== undefined) {
            repeated = true;
            const already = "You already called " + call.name + " with these arguments in this turn. Its result is above; do not call it again. Answer the user in plain text.";
            send({ type: "tool_call", sessionId, id: call.id, name: call.name, arguments: call.arguments });
            send({ type: "tool_result", sessionId, id: call.id, name: call.name, ok: true, result: already });
            session.messages.push({ role: "tool", content: already, toolCallId: call.id, name: call.name });
            continue;
          }
          send({ type: "tool_call", sessionId, id: call.id, name: call.name, arguments: call.arguments });
          // Withheld tools stay withheld even if the model names one anyway.
          const outcome = excluded.has(call.name)
            ? { ok: false, text: "tool " + call.name + " is not available in this conversation" }
            : await this.invokeTool(call, ctx);
          seenCalls.set(key, outcome.text);
          send({
            type: "tool_result",
            sessionId,
            id: call.id,
            name: call.name,
            ok: outcome.ok,
            result: outcome.text
          });
          session.messages.push({
            role: "tool",
            content: outcome.text,
            toolCallId: call.id,
            name: call.name
          });
        }
        // On a repeat, or as soon as the same step already had a repeated
        // call, the next completion goes out without tools so it must answer.
        if (repeated) toolsDisabled = true;
        await this.persist(session);
      }

      const notice: ChatMessage = {
        role: "assistant",
        content: "(stopped after " + this.deps.config.agent.maxSteps + " tool steps to avoid a loop)"
      };
      session.messages.push(notice);
      send({ type: "message", sessionId, message: notice });
      await this.persist(session);
      send({ type: "turn_end", sessionId, steps });
      return events;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send({ type: "error", sessionId, message });
      await this.persist(session);
      return events;
    }
  }

  private async invokeTool(call: ToolCall, ctx: ToolContext): Promise<{ ok: boolean; text: string }> {
    let args: Record<string, unknown> = {};
    if (call.arguments.trim().length > 0) {
      try {
        const parsed = JSON.parse(call.arguments) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          return { ok: false, text: "tool arguments must be a JSON object" };
        }
      } catch (error) {
        return { ok: false, text: "invalid tool arguments JSON: " + (error as Error).message };
      }
    }

    try {
      const result = await this.deps.tools.call(call.name, args, ctx);
      const text = typeof result === "string" ? result : JSON.stringify(result);
      return { ok: true, text: cap(text, TOOL_RESULT_CAP) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, text: "tool failed: " + message };
    }
  }

  private async persist(session: SessionRecord): Promise<void> {
    session.updatedAt = nowIso();
    await this.deps.store.put(SESSIONS, session);
  }
}
