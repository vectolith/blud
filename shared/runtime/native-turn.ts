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
  runtimeApiKey,
  runtimeBaseUrl,
  runtimeModel,
} from "@shared/runtime/env";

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

export function runtimeConfig() {
  const baseUrl = runtimeBaseUrl();
  const model = runtimeModel();
  if (!baseUrl) {
    throw new NativeRuntimeUnavailableError("BLUD_RUNTIME_BASE_URL is not set");
  }
  if (!model) {
    throw new NativeRuntimeUnavailableError("BLUD_RUNTIME_MODEL is not set");
  }
  return {
    baseUrl: baseUrl.replace(/\/+$/u, ""),
    apiKey: runtimeApiKey(),
    model,
  };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export async function completeChat(messages: ChatMessage[]): Promise<string> {
  const { baseUrl, apiKey, model } = runtimeConfig();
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
      "Native runtime returned " + String(response.status) + suffix
    );
  }
  const parsed = completionResponseSchema.safeParse(
    await response.json().catch(() => null)
  );
  if (!parsed.success) {
    throw new Error("Native runtime returned an unparsable completion");
  }
  const text = parsed.data.choices?.[0]?.message?.content?.trim() ?? "";
  if (text.length === 0) {
    throw new Error("Native runtime returned an empty completion");
  }
  return text;
}

export function nativeTurnExecutor(): TurnExecutor {
  return async (input) => {
    const instructions = await loadInstructions();
    const text = await completeChat([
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
          input.prompt,
      },
    ]);
    return { text };
  };
}

export function resolveTurnExecutor(): TurnExecutor {
  return injected ?? nativeTurnExecutor();
}
