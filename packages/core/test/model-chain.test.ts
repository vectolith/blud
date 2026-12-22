import assert from "node:assert/strict";
import { test } from "node:test";

import { assertBootConfig, loadConfig, parseModelChain } from "@blud/core/config.js";
import {
  ModelChain,
  ModelHttpError,
  type Completion,
  type ModelRequest,
  type StreamingModelProvider
} from "@blud/core/model.js";

/** Scripted streaming provider: each call shifts one behavior. */
function fake(
  name: string,
  behaviors: (Completion | Error | { delta: string; then: Error })[]
): StreamingModelProvider & { calls: number } {
  const provider = {
    name,
    calls: 0,
    async complete(_request: ModelRequest): Promise<Completion> {
      provider.calls += 1;
      const next = behaviors.shift();
      if (!next) return { content: name + " ok", toolCalls: [] };
      if (next instanceof Error) throw next;
      if ("delta" in next) throw next.then;
      return next;
    },
    async completeStreaming(
      _request: ModelRequest,
      onDelta: (text: string) => void
    ): Promise<Completion> {
      provider.calls += 1;
      const next = behaviors.shift();
      if (!next) {
        onDelta(name + " ok");
        return { content: name + " ok", toolCalls: [] };
      }
      if (next instanceof Error) throw next;
      if ("delta" in next) {
        onDelta(next.delta);
        throw next.then;
      }
      onDelta(next.content);
      return next;
    }
  };
  return provider;
}

const request = (chars = 40): ModelRequest => ({
  messages: [{ role: "user", content: "x".repeat(chars) }],
  tools: []
});

function harness(entries: { label: string; provider: StreamingModelProvider; tpm?: number }[]) {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const chain = new ModelChain(
    entries.map((entry) => ({
      label: entry.label,
      provider: entry.provider,
      tokensPerMinute: entry.tpm ?? 7000
    })),
    {
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      }
    }
  );
  return { chain, sleeps, advance: (ms: number) => { now += ms; } };
}

test("429 on first model fails over immediately, no sleep", async () => {
  const a = fake("a", [new ModelHttpError(429, "rate_limit_exceeded", "30")]);
  const b = fake("b", [{ content: "from b", toolCalls: [] }]);
  const { chain, sleeps } = harness([
    { label: "a", provider: a },
    { label: "b", provider: b }
  ]);
  const completion = await chain.complete(request());
  assert.equal(completion.content, "from b");
  assert.equal(a.calls, 1);
  assert.equal(b.calls, 1);
  assert.deepEqual(sleeps, []);
  const status = chain.status();
  assert.equal(status[0]?.cooldownRemainingMs, 30000); // retry-after honored
  assert.equal(status[0]?.failures, 1);
});

test("413 (Groq ITPM) fails over the same way", async () => {
  const a = fake("a", [
    new ModelHttpError(413, "Request too large ... input tokens per minute (ITPM): Limit 7000", null)
  ]);
  const b = fake("b", [{ content: "from b", toolCalls: [] }]);
  const { chain, sleeps } = harness([
    { label: "a", provider: a },
    { label: "b", provider: b }
  ]);
  assert.equal((await chain.complete(request())).content, "from b");
  assert.deepEqual(sleeps, []);
  assert.equal(chain.status()[0]?.cooldownRemainingMs, 0); // 413 is size, not quota: no cooldown
});

test("ledger routing spreads load: full entry is skipped for an idle one", async () => {
  const a = fake("a", []);
  const b = fake("b", []);
  const { chain, sleeps } = harness([
    { label: "a", provider: a, tpm: 1000 },
    { label: "b", provider: b, tpm: 1000 }
  ]);
  // ~600 estimated tokens each: second request cannot join the first
  // on the same 1000/min entry, so it must route to the other model.
  await chain.complete(request(2400));
  await chain.complete(request(2400));
  assert.equal(a.calls + b.calls, 2);
  assert.equal(a.calls, 1);
  assert.equal(b.calls, 1);
  assert.deepEqual(sleeps, []);
});

test("413 refunds the ledger so a retry is not blocked as over-cap", async () => {
  const a = fake("a", [
    new ModelHttpError(413, "Request too large ... input tokens per minute (ITPM): Limit 1000", null)
  ]);
  const { chain, sleeps } = harness([{ label: "a", provider: a, tpm: 1000 }]);
  // ~600 estimated tokens: without the refund the rejected request would
  // still sit in the 1000/min ledger and the next attempt would be
  // skipped as over-cap until a full minute passed (the shrink retries
  // never got a chance to run on the live chain).
  const completion = await chain.complete(request(2400));
  assert.equal(completion.content, "a ok");
  assert.equal(a.calls, 2);
  assert.ok(sleeps.every((ms) => ms < 1000), "no minute-long wait: " + JSON.stringify(sleeps));
});

test("all entries exhausted: waits the shortest cooldown, then succeeds", async () => {
  const a = fake("a", [new ModelHttpError(429, "rate limit", "45"), { content: "a again", toolCalls: [] }]);
  const b = fake("b", [new ModelHttpError(429, "rate limit", "10"), { content: "b again", toolCalls: [] }]);
  const { chain, sleeps } = harness([
    { label: "a", provider: a },
    { label: "b", provider: b }
  ]);
  const completion = await chain.complete(request());
  assert.equal(completion.content, "b again"); // shortest wait wins
  assert.deepEqual(sleeps, [10000]);
});

test("streaming failover only before first delta", async () => {
  const a = fake("a", [new ModelHttpError(429, "rate limit", "5")]);
  const b = fake("b", [{ content: "streamed from b", toolCalls: [] }]);
  const { chain, sleeps } = harness([
    { label: "a", provider: a },
    { label: "b", provider: b }
  ]);
  const deltas: string[] = [];
  const completion = await chain.completeStreaming(request(), (text) => deltas.push(text));
  assert.equal(completion.content, "streamed from b");
  assert.deepEqual(deltas, ["streamed from b"]);
  assert.deepEqual(sleeps, []);

  // After a delta, an error surfaces instead of duplicating text.
  const c = fake("c", [{ delta: "partial", then: new ModelHttpError(429, "rate limit", "5") }]);
  const d = fake("d", []);
  const second = harness([
    { label: "c", provider: c },
    { label: "d", provider: d }
  ]);
  await assert.rejects(
    second.chain.completeStreaming(request(), () => undefined),
    /429/
  );
  assert.equal(d.calls, 0);
});

test("model-specific 400s fail over; aborts surface immediately", async () => {
  // 400s are often model-specific (tool_use_failed, unsupported
  // schema/image parts, smaller context): the next entry may succeed.
  const a = fake("a", [new ModelHttpError(400, "tool_use_failed", null)]);
  const b = fake("b", [{ content: "from b", toolCalls: [] }]);
  const { chain } = harness([
    { label: "a", provider: a },
    { label: "b", provider: b }
  ]);
  assert.equal((await chain.complete(request())).content, "from b");
  assert.equal(b.calls, 1);

  const c = fake("c", [new Error("aborted")]);
  const d = fake("d", []);
  const { chain: chain2 } = harness([
    { label: "c", provider: c },
    { label: "d", provider: d }
  ]);
  await assert.rejects(chain2.complete(request()), /aborted/);
  assert.equal(d.calls, 0);
});

test("parseModelChain: entries, shared key, optional provider skipped", () => {
  const env = { BLUD_MODEL_API_KEY: "groq-key" };
  const chain = parseModelChain(
    [
      "https://api.groq.com/openai/v1|qwen/qwen3.8-27b|BLUD_MODEL_API_KEY|7000",
      "https://api.groq.com/openai/v1|openai/gpt-oss-120b|BLUD_MODEL_API_KEY|7000",
      "https://generativelanguage.googleapis.com/v1beta/openai/|gemini-2.5-flash-lite|GEMINI_API_KEY|200000"
    ].join(","),
    env
  );
  assert.equal(chain.length, 2); // Gemini skipped: no GEMINI_API_KEY
  assert.equal(chain[0]?.model, "qwen/qwen3.8-27b");
  assert.equal(chain[0]?.apiKey, "groq-key");
  assert.equal(chain[1]?.tokensPerMinute, 7000);

  const withGemini = parseModelChain(
    "https://generativelanguage.googleapis.com/v1beta/openai/|gemini-2.5-flash-lite|GEMINI_API_KEY|200000",
    { GEMINI_API_KEY: "g" }
  );
  assert.equal(withGemini[0]?.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");

  assert.deepEqual(parseModelChain(undefined, env), []);
  assert.throws(() => parseModelChain("not-a-chain", env), /baseUrl\|model\|apiKeyEnv/);
  assert.throws(
    () => parseModelChain("https://x.example/v1|m|MISSING_KEY|7000", env),
    /every entry was skipped/
  );
  assert.throws(
    () => parseModelChain("https://x.example/v1|m|BLUD_MODEL_API_KEY|soon", env),
    /tokensPerMinute/
  );
});

test("single-model back-compat: no chain env, unchanged config + boot check", () => {
  const config = loadConfig({ BLUD_MODEL_API_KEY: "k" });
  assert.deepEqual(config.model.chain, []);
  assert.equal(config.model.model, "gpt-4o-mini");
  assertBootConfig(config);
  assert.throws(() => assertBootConfig(loadConfig({})), /BLUD_MODEL_API_KEY is required/);

  // With a chain, its keys satisfy boot even without BLUD_MODEL_API_KEY
  // as the single-model key (entries name their own env vars).
  const chained = loadConfig({
    GROQ_KEY: "k",
    BLUD_MODEL_CHAIN: "https://api.groq.com/openai/v1|qwen/qwen3.8-27b|GROQ_KEY|7000"
  });
  assert.equal(chained.model.chain.length, 1);
  assertBootConfig(chained);
});
