import type { readFile } from "node:fs/promises";
import type { fetchPublicWebPage } from "./web-fetch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const files = vi.hoisted(() => ({ read: vi.fn<typeof readFile>() }));
const web = vi.hoisted(() => ({ fetch: vi.fn<typeof fetchPublicWebPage>() }));

vi.mock("node:fs/promises", () => ({ readFile: files.read }));
vi.mock("./web-fetch", () => ({ fetchPublicWebPage: web.fetch }));
vi.mock("@shared/environment", () => ({
  env: {
    BLUD_RUNTIME_BASE_URL: "https://models.example/v1",
    BLUD_RUNTIME_MODEL: "native-model",
    BLUD_RUNTIME_CONTEXT_WINDOW_TOKENS: 64_000,
    BLUD_RUNTIME_API_KEY: "test-key",
  },
}));

import {
  completeChat,
  loadInstructions,
  nativeTurnExecutor,
} from "./native-turn";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("native model calls", () => {
  it("uses the configured provider and refuses credential-bearing redirects", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "completion-1",
        object: "chat.completion",
        created: 1,
        model: "native-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "  hello  " },
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      })
    );

    await expect(completeChat([{ role: "user", content: "hi" }])).resolves.toBe(
      "hello"
    );
    const [url, options] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://models.example/v1/chat/completions");
    expect(options?.redirect).toBe("error");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(options?.headers).get("authorization")).toBe(
      "Bearer test-key"
    );
    expect(JSON.parse(z.string().parse(options?.body))).toMatchObject({
      model: "native-model",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("surfaces provider failures without retrying", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("unavailable", { status: 503 }));

    await expect(
      completeChat([{ role: "user", content: "hi" }])
    ).rejects.toThrow("Native runtime request failed (503).");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("fails closed when the authored instructions cannot be read", async () => {
    files.read.mockRejectedValueOnce(new Error("instructions unavailable"));
    await expect(loadInstructions()).rejects.toThrow(
      "instructions unavailable"
    );
  });

  it("tells the model which capabilities native Slack turns have", async () => {
    files.read.mockResolvedValueOnce("# Core\nDo not disclose secrets.");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id: "completion-1",
        object: "chat.completion",
        created: 1,
        model: "native-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "Please share the URL." },
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      })
    );
    await expect(
      nativeTurnExecutor()({
        prompt: "Fetch this page",
        channel: "channel",
        threadTs: "thread",
        userId: "user",
      })
    ).resolves.toEqual({ text: "Please share the URL." });
    const options = fetchMock.mock.calls[0]?.[1];
    const body = z
      .object({
        messages: z.array(z.object({ role: z.string(), content: z.string() })),
      })
      .parse(JSON.parse(z.string().parse(options?.body)));
    expect(body.messages[0]?.content).toContain(
      "Never claim to have fetched a page or performed an action unless you actually did so."
    );
    expect(body.messages[0]?.content).toContain("You can use web_fetch");
    expect(body.messages[0]?.content).toContain("Do not disclose secrets.");
  });

  it("fetches a requested page through the tool and returns the model response", async () => {
    web.fetch.mockResolvedValueOnce({
      url: "https://example.com/",
      contentType: "text/plain",
      content: "Page content",
      truncated: false,
    });
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock.mockResolvedValueOnce(
      Response.json({
        id: "completion-1",
        object: "chat.completion",
        created: 1,
        model: "native-model",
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
                  function: {
                    name: "web_fetch",
                    arguments: '{"url":"https://example.com/"}',
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      })
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({
        id: "completion-2",
        object: "chat.completion",
        created: 2,
        model: "native-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "Page content" },
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      })
    );

    await expect(
      completeChat([{ role: "user", content: "Fetch https://example.com/" }])
    ).resolves.toBe("Page content");
    expect(web.fetch).toHaveBeenCalledOnce();
    expect(web.fetch.mock.calls[0]?.[0]).toBe("https://example.com/");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = z
      .object({
        messages: z.array(
          z.object({ role: z.string(), content: z.string().nullable() })
        ),
      })
      .parse(JSON.parse(z.string().parse(fetchMock.mock.calls[1]?.[1]?.body)));
    expect(
      secondBody.messages.find((message) => message.role === "tool")?.content
    ).toContain("Page content");
  });
});
