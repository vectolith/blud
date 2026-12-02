import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

describe("evaluation judge", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv(
      "DATABASE_URL",
      "postgresql://user:password@example.com/database"
    );
    vi.stubEnv("KERNEL_API_KEY", "test-kernel-key");
    vi.stubEnv("BLUD_EVAL_JUDGE_BASE_URL", "http://127.0.0.1:8000/v1");
    vi.stubEnv("BLUD_EVAL_JUDGE_MODEL", "judge-model");
    vi.stubEnv("BLUD_EVAL_JUDGE_API_KEY", "local-key");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses the configured Decisions API and returns the judge answer", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        model: "judge-model",
        answers: [{ type: "predicate", name: "quality", probability: 0.9 }],
      })
    );
    const { default: config } = await import("./evals.config");
    const { decide } = await import("eve/ai");

    const result = await decide({
      model: config.judge?.model,
      state: "An answer to evaluate",
      questions: {
        quality: { type: "boolean", instructions: "Is the answer helpful?" },
      },
      maxRetries: 0,
    });

    expect(result.answers.quality.probability).toBe(0.9);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:8000/v1/decisions");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).get("authorization")).toBe(
      "Bearer local-key"
    );
    expect(JSON.parse(z.string().parse(options?.body))).toMatchObject({
      model: "judge-model",
      questions: [{ type: "predicate", name: "quality" }],
    });
  });

  it("fails explicitly without judge configuration", async () => {
    vi.stubEnv("BLUD_EVAL_JUDGE_MODEL", "");
    const { default: config } = await import("./evals.config");
    const { decide } = await import("eve/ai");

    await expect(
      decide({
        model: config.judge?.model,
        state: "test",
        questions: { quality: { type: "boolean", instructions: "Test" } },
        maxRetries: 0,
      })
    ).rejects.toThrow("Set BLUD_EVAL_JUDGE_BASE_URL");
  });

  it("rejects a judge URL containing credentials", async () => {
    vi.stubEnv("BLUD_EVAL_JUDGE_BASE_URL", "https://user:password@example.com");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const { default: config } = await import("./evals.config");
    const { decide } = await import("eve/ai");

    await expect(
      decide({
        model: config.judge?.model,
        state: "test",
        questions: { quality: { type: "boolean", instructions: "Test" } },
        maxRetries: 0,
      })
    ).rejects.toThrow("The judge URL must use HTTP or HTTPS");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
