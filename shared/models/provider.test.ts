import { generateText, tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { listAvailableModels, selectLanguageModel } from "./provider";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OpenAI-compatible model provider", () => {
  it("sends tools to the configured endpoint and returns tool calls", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "completion-1",
        object: "chat.completion",
        created: 1,
        model: "test-model",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call-1",
                  type: "function",
                  function: { name: "lookup", arguments: '{"query":"hello"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      })
    );

    const result = await generateText({
      model: selectLanguageModel("test-model").model,
      prompt: "Look up hello.",
      tools: {
        lookup: tool({
          description: "Look up a query.",
          inputSchema: z.object({ query: z.string() }),
        }),
      },
    });

    expect(result.toolCalls).toMatchObject([
      { toolName: "lookup", input: { query: "hello" } },
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:9/v1/chat/completions");
    expect(options?.redirect).toBe("error");
    expect(JSON.parse(z.string().parse(options?.body))).toMatchObject({
      model: "test-model",
      tools: [{ type: "function", function: { name: "lookup" } }],
    });
  });

  it("surfaces model catalog failures", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("unavailable", { status: 503 })
    );
    await expect(listAvailableModels()).rejects.toThrow(
      "Model catalog request failed (503)."
    );
  });
});
