import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { z } from "zod";
import { env } from "@shared/environment";

function providerConfig() {
  const baseURL = env.BLUD_RUNTIME_BASE_URL?.replace(/\/+$/u, "");
  const contextWindow = env.BLUD_RUNTIME_CONTEXT_WINDOW_TOKENS;
  if (!baseURL || !contextWindow) {
    throw new Error(
      "Set BLUD_RUNTIME_BASE_URL and BLUD_RUNTIME_CONTEXT_WINDOW_TOKENS to configure the model provider."
    );
  }
  const url = new URL(baseURL);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The model provider URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      "The model provider URL must not contain credentials, query parameters, or a fragment."
    );
  }
  return { baseURL, contextWindow, apiKey: env.BLUD_RUNTIME_API_KEY };
}

export function selectLanguageModel(modelId: string) {
  const { baseURL, contextWindow, apiKey } = providerConfig();
  const provider = createOpenAICompatible({
    name: "blud",
    baseURL,
    apiKey,
    includeUsage: true,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
  return {
    model: provider(modelId),
    modelContextWindowTokens: contextWindow,
  };
}

const modelListSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1).max(300),
        owned_by: z.string().optional(),
      })
    )
    .max(10_000),
});

export async function listAvailableModels() {
  const { baseURL, apiKey } = providerConfig();
  const headers = new Headers();
  if (apiKey) headers.set("authorization", `Bearer ${apiKey}`);
  const response = await fetch(`${baseURL}/models`, {
    headers,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(
      `Model catalog request failed (${String(response.status)}).`
    );
  }
  const data: unknown = await response.json();
  return modelListSchema.parse(data).data.map((model) => ({
    id: model.id,
    name: model.id,
    ownedBy: model.owned_by ?? "provider",
    pricing: undefined,
  }));
}
