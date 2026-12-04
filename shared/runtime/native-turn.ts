/**
 * Native (in-repo) turn runner for channel routes that must not import the
 * agent framework. Any OpenAI-compatible chat-completions endpoint works; it is
 * configured entirely through the environment:
 *
 *   BLUD_RUNTIME_BASE_URL   e.g. http://127.0.0.1:11434/v1
 *   BLUD_RUNTIME_API_KEY    bearer token (optional for local servers)
 *   BLUD_RUNTIME_MODEL      model id
 *
 * Tests inject their own executor with setTurnExecutor().
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  formatModelStatuses,
  instructionsFor,
  modelStatuses,
  resolveModelEndpoint,
  selectModel,
  type ModelEndpoint,
} from "@shared/runtime/models";

export interface TurnInput {
  prompt: string;
  channel: string;
  threadTs: string;
  userId: string;
}

export interface TurnResult {
  text: string;
}

export type TurnExecutor = (input: TurnInput) => Promise<TurnResult>;

export class NativeRuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeRuntimeUnavailableError";
  }
}

const completionResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().optional() }).optional(),
      })
    )
    .optional(),
});

let injected: TurnExecutor | null = null;

export function setTurnExecutor(executor: TurnExecutor | null): void {
  injected = executor;
}

let cachedInstructions: string | null = null;

export async function loadInstructions(): Promise<string> {
  if (cachedInstructions) return cachedInstructions;
  try {
    const raw = await readFile(
      join(process.cwd(), "agent", "instructions.md"),
      "utf8"
    );
    cachedInstructions = raw.trim();
  } catch {
    cachedInstructions =
      "You are Blud, a concise assistant replying over Slack.";
  }
  return cachedInstructions;
}

export function runtimeConfig(): ModelEndpoint {
  try {
    return resolveModelEndpoint("default");
  } catch (error) {
    throw new NativeRuntimeUnavailableError(
      error instanceof Error ? error.message : String(error)
    );
  }
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export function isRuntimeConfigured(): boolean {
  return modelStatuses().some((status) => status.configured);
}

export async function completeChat(
  messages: ChatMessage[],
  endpoint: ModelEndpoint
): Promise<string> {
  const { baseUrl, apiKey, model } = endpoint;
  const headers = new Headers({ "content-type": "application/json" });
  if (apiKey) headers.set("authorization", "Bearer " + apiKey);

  const response = await fetch(baseUrl + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model, messages, stream: false }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const suffix = detail.length > 0 ? ": " + detail.slice(0, 300) : "";
    throw new Error(
      endpoint.key + " returned " + String(response.status) + suffix
    );
  }
  const parsed = completionResponseSchema.safeParse(
    await response.json().catch(() => null)
  );
  if (!parsed.success) {
    throw new Error(endpoint.key + " returned an unparsable completion");
  }
  const text = parsed.data.choices?.[0]?.message?.content?.trim() ?? "";
  if (text.length === 0) {
    throw new Error(endpoint.key + " returned an empty completion");
  }
  return text;
}

export function nativeTurnExecutor(): TurnExecutor {
  return async (input) => {
    if (input.prompt.trim().toLowerCase() === "/models") {
      return { text: formatModelStatuses(modelStatuses()) };
    }

    const selection = selectModel(input.prompt);
    let endpoint: ModelEndpoint;
    try {
      endpoint = resolveModelEndpoint(selection.key);
    } catch (error) {
      throw new NativeRuntimeUnavailableError(
        error instanceof Error ? error.message : String(error)
      );
    }

    const instructions = instructionsFor(
      selection.key,
      await loadInstructions()
    );
    const text = await completeChat(
      [
        {
          role: "system",
          content:
            instructions +
            "\n\nReply channel: Slack. Answer the message directly, no preamble.",
        },
        {
          role: "user",
          content:
            "Slack user " +
            input.userId +
            " in " +
            input.channel +
            ": " +
            selection.prompt,
        },
      ],
      endpoint
    );
    return { text };
  };
}

export function resolveTurnExecutor(): TurnExecutor {
  return injected ?? nativeTurnExecutor();
}
