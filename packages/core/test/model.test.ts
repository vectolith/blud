import assert from "node:assert/strict";
import { test } from "node:test";

import { CostMeter, costOf, estimateTokens, stripReasoning, stripReasoningStreaming } from "@blud/core/model.js";

const OPEN = "<" + "think>";
const CLOSE = "<" + "/think>";

test("stripReasoning removes closed and unterminated think blocks", () => {
  assert.equal(stripReasoning(OPEN + "plan the steps" + CLOSE + "The answer."), "The answer.");
  assert.equal(stripReasoning("<thinking>cut off mid-thought"), "");
  // Mid-reply think blocks are legitimate content (quoted examples,
  // discussion of think tags) and survive; only leading scratch goes.
  assert.equal(
    stripReasoning("Before <reasoning>hidden</reasoning> after"),
    "Before <reasoning>hidden</reasoning> after"
  );
  assert.equal(stripReasoning(OPEN + "a" + CLOSE + OPEN + "b" + CLOSE + "Answer"), "Answer");
  assert.equal(stripReasoning("no reasoning here"), "no reasoning here");
});

test("stripReasoningStreaming holds a partial opening tag until it resolves", () => {
  assert.equal(stripReasoningStreaming("The <thi"), "The");
  assert.equal(stripReasoningStreaming("The <think"), "The");
  assert.equal(stripReasoningStreaming("The <think>a"), "The");
  // Closed mid-reply block: shown as content. Unterminated: held back.
  assert.equal(
    stripReasoningStreaming("The <think>plan the steps" + CLOSE + "answer"),
    "The <think>plan the steps" + CLOSE + "answer"
  );
  assert.equal(stripReasoningStreaming("The answer </thi"), "The answer");
  assert.equal(stripReasoningStreaming("a < b"), "a < b");
  assert.equal(stripReasoningStreaming("The <taco"), "The <taco");
});

test("costOf prices cached input separately and a meter accumulates", () => {
  const prices = { inputPerMillion: 1, outputPerMillion: 10, cachedPerMillion: 0.1 };
  const cost = costOf({ inputTokens: 1000000, outputTokens: 100000, cachedTokens: 400000 }, prices);
  assert.ok(cost !== undefined);
  assert.ok(Math.abs(cost - (0.6 * 1 + 0.4 * 0.1 + 0.1 * 10)) < 1e-9);
  const meter = new CostMeter(prices);
  meter.add({ inputTokens: 1000, outputTokens: 500 });
  meter.add(undefined);
  const summary = meter.summary();
  assert.equal(summary.calls, 2);
  assert.equal(summary.inputTokens, 1000);
  assert.ok(summary.dollars > 0);
  assert.ok(estimateTokens("abcd") >= 1);
});
