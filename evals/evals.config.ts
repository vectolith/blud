import { createOpenAI } from "@ai-sdk/openai";
import { defineEvalConfig } from "eve/evals";

const judgeModel: ReturnType<ReturnType<typeof createOpenAI>["decisionModel"]> =
  {
    specificationVersion: "v4",
    provider: "blud.openai",
    get modelId() {
      // The eval list command does not need runtime credentials.
      // oxlint-disable-next-line eslint/no-restricted-properties, turbo/no-undeclared-env-vars
      return process.env.BLUD_EVAL_JUDGE_MODEL?.trim() ?? "unconfigured";
    },
    supportedQuestionTypes: ["choice", "score", "boolean"],
    async doDecide(options) {
      const { env } = await import("@shared/environment");
      const baseURL = env.BLUD_EVAL_JUDGE_BASE_URL?.replace(/\/+$/u, "");
      const model = env.BLUD_EVAL_JUDGE_MODEL;
      const apiKey = env.BLUD_EVAL_JUDGE_API_KEY;
      if (!baseURL || !model || !apiKey) {
        throw new Error(
          "Set BLUD_EVAL_JUDGE_BASE_URL, BLUD_EVAL_JUDGE_MODEL, and BLUD_EVAL_JUDGE_API_KEY to run judge-backed evaluations."
        );
      }
      const url = new URL(baseURL);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        throw new Error(
          "The judge URL must use HTTP or HTTPS without credentials, query parameters, or a fragment."
        );
      }
      return createOpenAI({
        baseURL,
        apiKey,
        fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
      })
        .decisionModel(model)
        .doDecide(options);
    },
  };

export default defineEvalConfig({
  judge: { model: judgeModel },
  maxConcurrency: 4,
  timeoutMs: 180_000,
});
