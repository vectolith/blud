export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Present when the provider reports prompt cache hits. */
  cachedTokens?: number;
}

export interface Completion {
  content: string;
  toolCalls: ToolCall[];
  usage?: Usage;
  model?: string;
  finishReason?: string;
}

export interface ModelRequest {
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly name: string;
  complete(request: ModelRequest): Promise<Completion>;
}

/** A provider that can also stream text as it arrives. */
export interface StreamingModelProvider extends ModelProvider {
  completeStreaming(request: ModelRequest, onDelta: (text: string) => void): Promise<Completion>;
}

const TAG_NAMES = ["think", "thinking", "reasoning", "scratchpad"];
const TAGS = TAG_NAMES.join("|");
const OPEN_TAGS = TAG_NAMES.map((tag) => "<" + tag + ">");
const PAIRED = new RegExp("<(" + TAGS + ")>[\\s\\S]*?<\\/\\1>", "gi");
const OPEN = new RegExp("<(" + TAGS + ")>[\\s\\S]*$", "i");
const FENCE = String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96);
const FENCED = new RegExp(FENCE + "(?:think|thinking|reasoning)[\\s\\S]*?" + FENCE, "gi");

/**
 * Reasoning models wrap their scratch work in a think block. It is not part of
 * the answer and must never reach a chat message or the history.
 */
export function stripReasoning(text: string): string {
  if (text.length === 0) return text;
  let out = text.replace(PAIRED, "");
  out = out.replace(FENCED, "");
  out = out.replace(OPEN, "");
  return out.trim();
}

/**
 * The streaming variant of stripReasoning. A tag arrives a token at a time, so
 * the opening tag itself is briefly a partial one ("<thi"). It is held back
 * until it either completes (and is stripped) or turns out to be plain text,
 * so no fragment of the scratch work is ever shown while the answer streams.
 */
export function stripReasoningStreaming(text: string): string {
  const out = stripReasoning(text);
  const lastLt = out.lastIndexOf("<");
  if (lastLt === -1) return out;
  const tail = out.slice(lastLt).toLowerCase();
  for (const open of OPEN_TAGS) {
    if (tail.length < open.length && open.startsWith(tail)) return out.slice(0, lastLt).trim();
  }
  return out;
}

/** Rough token count, used only when a provider reports no usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface PriceBook {
  /** US dollars per million input tokens. */
  inputPerMillion: number;
  /** US dollars per million output tokens. */
  outputPerMillion: number;
  /** US dollars per million cached input tokens, when the provider discounts them. */
  cachedPerMillion?: number;
}

/** Prices are configuration, not constants: pass what your provider charges. */
export function costOf(usage: Usage, prices: PriceBook | undefined): number | undefined {
  if (!prices) return undefined;
  const cached = usage.cachedTokens ?? 0;
  const fresh = Math.max(usage.inputTokens - cached, 0);
  return (
    (fresh * prices.inputPerMillion +
      cached * (prices.cachedPerMillion ?? prices.inputPerMillion) +
      usage.outputTokens * prices.outputPerMillion) /
    1000000
  );
}

/** Running totals for one process, so a long-lived agent can say what it costs. */
export class CostMeter {
  inputTokens = 0;
  outputTokens = 0;
  cachedTokens = 0;
  dollars = 0;
  calls = 0;

  constructor(private readonly prices?: PriceBook) {}

  add(usage: Usage | undefined): void {
    this.calls += 1;
    if (!usage) return;
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    this.cachedTokens += usage.cachedTokens ?? 0;
    this.dollars += costOf(usage, this.prices) ?? 0;
  }

  summary(): { calls: number; inputTokens: number; outputTokens: number; cachedTokens: number; dollars: number } {
    return {
      calls: this.calls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cachedTokens: this.cachedTokens,
      dollars: Math.round(this.dollars * 1000000) / 1000000
    };
  }
}

/** Deterministic provider for demo and tests: echoes the last user message. */
export class EchoModel implements ModelProvider {
  readonly name = "echo";

  async complete(request: ModelRequest): Promise<Completion> {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    const content = last ? last.content : "";
    return { content: "blud echo: " + content, toolCalls: [] };
  }
}

/** Test provider: replays a fixed list of completions in order. */
export class ScriptedModel implements ModelProvider {
  readonly name = "scripted";
  private readonly script: Completion[];

  constructor(script: Completion[]) {
    this.script = [...script];
  }

  async complete(): Promise<Completion> {
    const next = this.script.shift();
    if (!next) return { content: "(scripted responses exhausted)", toolCalls: [] };
    return next;
  }
}

interface WireMessage {
  role: string;
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  name?: string;
}

function toWire(message: ChatMessage): WireMessage {
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: message.content.length > 0 ? message.content : null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments }
      }))
    };
  }
  if (message.role === "tool") {
    const wire: WireMessage = { role: "tool", content: message.content, tool_call_id: message.toolCallId ?? "" };
    if (message.name) wire.name = message.name;
    return wire;
  }
  return { role: message.role, content: message.content };
}

export interface OpenAIModelOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  /** Per-attempt request timeout. Default 120s. */
  timeoutMs?: number;
  /** Retries for 429, 5xx and network errors. Default 3. */
  retries?: number;
  /** Base delay for exponential backoff, default 500ms. */
  backoffMs?: number;
  /** Optional extra headers, e.g. OpenRouter attribution. */
  headers?: Record<string, string>;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Honour Retry-After when sent, otherwise exponential with jitter. */
function retryDelay(attempt: number, backoffMs: number, header: string | null): number {
  const seconds = header ? Number.parseFloat(header) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30000);
  const base = backoffMs * Math.pow(2, attempt);
  return Math.min(base + Math.random() * base * 0.25, 30000);
}

/**
 * Any endpoint that speaks OpenAI chat completions: OpenAI, Groq, vLLM, Ollama,
 * OpenRouter, Together, DeepInfra. The only model boundary in the runtime, so
 * changing provider is a base URL and a key, never a code change.
 */
export class OpenAICompatibleModel implements StreamingModelProvider {
  readonly name = "openai-compatible";
  private readonly options: OpenAIModelOptions;

  constructor(options: OpenAIModelOptions) {
    this.options = options;
  }

  private body(request: ModelRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: request.messages.map(toWire),
      max_tokens: this.options.maxTokens,
      stream
    };
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function" as const,
        function: { name: tool.name, description: tool.description, parameters: tool.parameters }
      }));
      body.tool_choice = "auto";
    }
    if (stream) body.stream_options = { include_usage: true };
    return body;
  }

  private headers(): Record<string, string> {
    const base: Record<string, string> = {
      "content-type": "application/json",
      authorization: "Bearer " + this.options.apiKey
    };
    return { ...base, ...(this.options.headers ?? {}) };
  }

  private async send(request: ModelRequest, stream: boolean): Promise<Response> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 120000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    return fetch(this.options.baseUrl + "/chat/completions", {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(this.body(request, stream)),
      signal
    });
  }

  private async request(request: ModelRequest, stream: boolean): Promise<Response> {
    const retries = this.options.retries ?? 3;
    const backoffMs = this.options.backoffMs ?? 500;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (request.signal?.aborted) throw new Error("aborted");
      try {
        const response = await this.send(request, stream);
        if (response.ok) return response;
        const detail = await response.text().catch(() => "");
        lastError = new Error("model request failed: " + response.status + " " + detail.slice(0, 400));
        if (!RETRYABLE_STATUS.has(response.status) || attempt === retries) throw lastError;
        await sleep(retryDelay(attempt, backoffMs, response.headers.get("retry-after")), request.signal);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        lastError = failure;
        if (request.signal?.aborted) throw failure;
        if (/model request failed: 4\d\d/.test(failure.message) && !RETRYABLE_STATUS.has(400)) {
          const status = Number.parseInt(failure.message.slice(22, 25), 10);
          if (!RETRYABLE_STATUS.has(status)) throw failure;
        }
        if (attempt === retries) throw failure;
        await sleep(retryDelay(attempt, backoffMs, null), request.signal);
      }
    }
    throw lastError ?? new Error("model request failed");
  }

  private parse(payload: unknown): Completion {
    const data = payload as {
      model?: string;
      choices?: {
        finish_reason?: string;
        message?: {
          content?: string | null;
          tool_calls?: { id: string; function: { name: string; arguments: string } }[];
        };
      }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const choice = data.choices?.[0];
    const message = choice?.message;
    const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments
    }));
    const usage = data.usage
      ? {
          inputTokens: data.usage.prompt_tokens ?? 0,
          outputTokens: data.usage.completion_tokens ?? 0,
          cachedTokens: data.usage.prompt_tokens_details?.cached_tokens
        }
      : undefined;
    return {
      content: stripReasoning(message?.content ?? ""),
      toolCalls,
      usage,
      model: data.model,
      finishReason: choice?.finish_reason
    };
  }

  async complete(request: ModelRequest): Promise<Completion> {
    const response = await this.request(request, false);
    return this.parse(await response.json());
  }

  /**
   * Server-sent events as the provider emits them. Tool-call fragments arrive as
   * deltas keyed by index and are stitched back together; text is forwarded as it
   * lands. onDelta receives the full visible text so far, not just the increment,
   * so a caller can replace a message instead of appending to it.
   */
  async completeStreaming(request: ModelRequest, onDelta: (text: string) => void): Promise<Completion> {
    const response = await this.request(request, true);
    if (!response.body) return this.complete(request);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let emitted = "";
    let model: string | undefined;
    let finishReason: string | undefined;
    let usage: Usage | undefined;
    const calls = new Map<number, { id: string; name: string; arguments: string }>();

    const handle = (payload: string) => {
      if (payload === "[DONE]") return;
      let chunk: {
        model?: string;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
        };
        choices?: {
          finish_reason?: string;
          delta?: {
            content?: string | null;
            tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
          };
        }[];
      };
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens
        };
      }
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (delta?.content) {
        content += delta.content;
        const visible = stripReasoningStreaming(content);
        if (visible.length > 0 && visible !== emitted) {
          emitted = visible;
          onDelta(visible);
        }
      }
      for (const fragment of delta?.tool_calls ?? []) {
        const index = fragment.index ?? 0;
        const existing = calls.get(index) ?? { id: "", name: "", arguments: "" };
        if (fragment.id) existing.id = fragment.id;
        if (fragment.function?.name) existing.name += fragment.function.name;
        if (fragment.function?.arguments) existing.arguments += fragment.function.arguments;
        calls.set(index, existing);
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        handle(trimmed.slice(5).trim());
      }
    }
    if (buffer.trim().startsWith("data:")) handle(buffer.trim().slice(5).trim());

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => ({
        id: call.id || "call_" + Math.random().toString(36).slice(2, 10),
        name: call.name,
        arguments: call.arguments
      }))
      .filter((call) => call.name.length > 0);

    return { content: stripReasoning(content), toolCalls, usage, model, finishReason };
  }
}
