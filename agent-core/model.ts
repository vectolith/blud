/* oxlint-disable typescript/no-unnecessary-condition -- every field is read off an HTTP payload that is only structurally typed. */
import type { ModelToolSpec } from "./json-schema";

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface ModelMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly toolCalls?: readonly ModelToolCall[];
  readonly toolCallId?: string;
}

export interface ModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ModelToolSpec[];
  readonly signal?: AbortSignal;
}

export interface ModelUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface ModelResponse {
  readonly text: string | null;
  readonly toolCalls: readonly ModelToolCall[];
  readonly usage?: ModelUsage;
}

export interface ModelClient {
  readonly model: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
}

interface WireToolCall {
  readonly id?: string;
  readonly function?: { readonly name?: string; readonly arguments?: string };
}

interface WireMessage {
  readonly role: string;
  readonly content: string | null;
  readonly tool_calls?: readonly {
    readonly id: string;
    readonly type: "function";
    readonly function: { readonly name: string; readonly arguments: string };
  }[];
  readonly tool_call_id?: string;
}

interface CompletionChoice {
  readonly message?: {
    readonly content?: string | null;
    readonly tool_calls?: readonly WireToolCall[];
  };
}

interface CompletionBody {
  readonly choices?: readonly CompletionChoice[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
  };
}

interface ChatRequestBody {
  readonly model: string;
  readonly messages: readonly WireMessage[];
  readonly tools?: readonly ModelToolSpec[];
}

function toWireMessage(message: ModelMessage): WireMessage {
  if (message.role === "tool") {
    const wire: WireMessage = {
      role: "tool",
      content: message.content ?? "",
      tool_call_id: message.toolCallId ?? "",
    };
    return wire;
  }
  if (
    message.role === "assistant" &&
    message.toolCalls &&
    message.toolCalls.length > 0
  ) {
    const wire: WireMessage = {
      role: "assistant",
      content: message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments },
      })),
    };
    return wire;
  }
  const wire: WireMessage = {
    role: message.role,
    content: message.content ?? "",
  };
  return wire;
}

/**
 * Minimal client for any OpenAI-compatible /chat/completions endpoint: the
 * Blud gateway, a students seat, or a local vLLM/Ollama server.
 */
export function openAICompatibleClient(options: {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: Readonly<Record<string, string>>;
}): ModelClient {
  const doFetch = options.fetchImpl ?? fetch;
  const url = options.baseUrl.replace(/\/+$/u, "") + "/chat/completions";

  return {
    model: options.model,
    async complete(request) {
      const body: ChatRequestBody =
        request.tools.length > 0
          ? {
              model: options.model,
              messages: request.messages.map(toWireMessage),
              tools: request.tools,
            }
          : {
              model: options.model,
              messages: request.messages.map(toWireMessage),
            };

      // SAFETY: every header value is a string; the extra keys come from a Readonly<Record<string, string>>.
      // oxlint-disable-next-line anti-slop/no-known-value-widening -- header map is built incrementally.
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      for (const [key, value] of Object.entries(options.headers ?? {}))
        headers[key] = value;
      if (options.apiKey) headers.authorization = "Bearer " + options.apiKey;

      const init: RequestInit = {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      };
      if (request.signal) init.signal = request.signal;

      const response = await doFetch(url, init);
      if (!response.ok) {
        const detail = await response.text();
        throw new Error(
          "Model request failed with " +
            String(response.status) +
            ": " +
            detail.slice(0, 500)
        );
      }

      const raw: unknown = await response.json();
      // SAFETY: /chat/completions is an OpenAI-compatible contract; every field read below is optional.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY note above.
      const payload = raw as CompletionBody;
      const choice = payload.choices?.[0];
      const toolCalls: ModelToolCall[] = [];
      for (const [index, call] of (
        choice?.message?.tool_calls ?? []
      ).entries()) {
        const name = call.function?.name;
        if (!name) continue;
        toolCalls.push({
          id: call.id ?? "call_" + String(index),
          name,
          arguments: call.function?.arguments ?? "{}",
        });
      }

      return {
        text: choice?.message?.content ?? null,
        toolCalls,
        usage: {
          inputTokens: payload.usage?.prompt_tokens,
          outputTokens: payload.usage?.completion_tokens,
        },
      };
    },
  };
}
