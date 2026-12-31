import assert from "node:assert/strict";
import { test } from "node:test";

import { assertBootConfig, loadConfig, parseModelChain } from "@blud/core/config.js";
import {
  ModelChain,
  ModelHttpError,
  type Completion,
  type ModelRequest,
  type StreamingModelProvider,
  type UserQuotaOptions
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

function harness(
  entries: {
    label: string;
    provider: StreamingModelProvider;
    tpm?: number;
    rpm?: number;
    rpd?: number;
    tpd?: number;
    vision?: boolean;
  }[]
) {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const chain = new ModelChain(
    entries.map((entry) => ({
      label: entry.label,
      provider: entry.provider,
      tokensPerMinute: entry.tpm ?? 7000,
      requestsPerMinute: entry.rpm,
      requestsPerDay: entry.rpd,
      tokensPerDay: entry.tpd,
      vision: entry.vision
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

test("best-fit: small turns preserve roomy lanes, large turns use them", async () => {
  const roomy = fake("roomy", []);
  const small = fake("small", []);
  const uncapped = fake("uncapped", []);
  const { chain, sleeps } = harness([
    { label: "roomy", provider: roomy, tpm: 200_000, rpd: 50 },
    { label: "small", provider: small, tpm: 7000, rpm: 10, rpd: 100, tpd: 200_000 },
    { label: "uncapped", provider: uncapped, tpm: 0 }
  ]);
  // Small turn: smallest sufficient cap wins even though the roomy
  // lane is listed first and idle; uncapped counts as roomiest.
  assert.equal((await chain.complete(request())).content, "small ok");
  assert.equal(roomy.calls, 0);
  assert.equal(uncapped.calls, 0);
  // ~7.5k estimated tokens: over the small lane's cap, so the roomy
  // lane serves it (and still beats the uncapped lane).
  assert.equal((await chain.complete(request(30_000))).content, "roomy ok");
  assert.equal(small.calls, 1);
  assert.deepEqual(sleeps, []);
  const status = chain.status();
  assert.equal(status[1]?.requestsPerMinute, 10);
  assert.equal(status[1]?.requestsPerDay, 100);
  assert.equal(status[1]?.tokensPerDay, 200_000);
  assert.equal(status[1]?.requestsLastMinute, 1);
  assert.equal(status[1]?.requestsLastDay, 1);
  assert.ok((status[1]?.usedLastDay ?? 0) > 0);
  assert.equal(status[2]?.tokensPerMinute, 0);
});

test("vision preference outranks best-fit cap", async () => {
  const text = fake("text", []);
  const vision = fake("vision", []);
  const { chain } = harness([
    { label: "text", provider: text, tpm: 1000, vision: false },
    { label: "vision", provider: vision, tpm: 200_000, vision: true }
  ]);
  const completion = await chain.complete({
    messages: [
      {
        role: "user",
        content: "look",
        attachments: [
          {
            id: "att_1",
            name: "photo.png",
            mime: "image/png",
            kind: "image",
            dataUrl: "data:image/png;base64,AAAA"
          }
        ]
      }
    ],
    tools: []
  });
  assert.equal(completion.content, "vision ok");
  assert.equal(text.calls, 0);
});

test("requests/day exhausted lane is skipped for another lane", async () => {
  const a = fake("a", []);
  const b = fake("b", []);
  const { chain, sleeps, advance } = harness([
    { label: "a", provider: a, rpd: 1 },
    { label: "b", provider: b, rpd: 100 }
  ]);
  await chain.complete(request());
  await chain.complete(request());
  assert.equal(a.calls, 1);
  assert.equal(b.calls, 1);
  assert.deepEqual(sleeps, []);
  // After the rolling day passes the daily ledger prunes and the
  // lane is eligible again.
  advance(86_400_001);
  assert.equal(chain.status()[0]?.requestsLastDay, 0);
  assert.equal(chain.status()[0]?.usedLastDay, 0);
  await chain.complete(request());
  assert.equal(a.calls + b.calls, 3);
});

test("requests/minute cap skips, and wait accounts for it", async () => {
  const a = fake("a", []);
  const b = fake("b", []);
  const { chain, sleeps } = harness([
    { label: "a", provider: a, rpm: 1 },
    { label: "b", provider: b }
  ]);
  await chain.complete(request());
  await chain.complete(request());
  assert.equal(a.calls, 1);
  assert.equal(b.calls, 1);
  assert.deepEqual(sleeps, []);

  const solo = fake("solo", []);
  const single = harness([{ label: "solo", provider: solo, rpm: 1 }]);
  await single.chain.complete(request());
  // A 60s minute-window wait exceeds the ~30s total chain wait cap:
  // fail honestly instead of pacing the turn.
  await assert.rejects(single.chain.complete(request()), /model chain exhausted/);
  assert.equal(solo.calls, 1);
  assert.deepEqual(single.sleeps, []);
});

test("tokens/day cap skips, oversized prefers fitting lane", async () => {
  const a = fake("a", []);
  const b = fake("b", []);
  const { chain, sleeps } = harness([
    { label: "a", provider: a, tpd: 1000 },
    { label: "b", provider: b, tpd: 200_000 }
  ]);
  // ~600 estimated tokens each: the second cannot join the first
  // under a's 1000/day cap.
  await chain.complete(request(2400));
  await chain.complete(request(2400));
  assert.equal(a.calls, 1);
  assert.equal(b.calls, 1);
  assert.deepEqual(sleeps, []);

  // A request larger than a lane's whole daily cap does not fit it:
  // the fitting lane wins even when the small-daily lane is idle.
  const tiny = fake("tiny", []);
  const roomy = fake("roomy", []);
  const oversized = harness([
    { label: "tiny", provider: tiny, tpd: 100 },
    { label: "roomy", provider: roomy, tpd: 200_000 }
  ]);
  assert.equal((await oversized.chain.complete(request(2400))).content, "roomy ok");
  assert.equal(tiny.calls, 0);

  // Alone, the oversized request still tries the idle lane.
  const alone = fake("alone", []);
  const single = harness([{ label: "alone", provider: alone, tpd: 100 }]);
  assert.equal((await single.chain.complete(request(2400))).content, "alone ok");
  assert.deepEqual(single.sleeps, []);

  // All lanes daily-exhausted: fail honestly, never sleep a day.
  const capped = fake("capped", []);
  const wait = harness([{ label: "capped", provider: capped, tpd: 1000 }]);
  await wait.chain.complete(request(2400));
  await assert.rejects(wait.chain.complete(request(2400)), /model chain exhausted/);
  assert.equal(capped.calls, 1);
  assert.deepEqual(wait.sleeps, []);
});

test("least-used ratio across caps", async () => {
  // Equal per-minute caps: the lane closer to its daily request cap
  // loses the ratio comparison even at equal token usage.
  const scarce = fake("scarce", []);
  const plentiful = fake("plentiful", []);
  const { chain } = harness([
    { label: "scarce", provider: scarce, rpd: 2 },
    { label: "plentiful", provider: plentiful, rpd: 100 }
  ]);
  await chain.complete(request());
  await chain.complete(request());
  await chain.complete(request());
  assert.equal(scarce.calls, 1);
  assert.equal(plentiful.calls, 2);
});

test("provider usage reconciles minute and day ledgers together", async () => {
  const a = fake("a", [
    {
      content: "done",
      toolCalls: [],
      usage: { inputTokens: 900, outputTokens: 5 }
    }
  ]);
  const { chain, advance } = harness([{ label: "a", provider: a, tpd: 1000 }]);
  await chain.complete(request(2400)); // ~600 estimated, 900 reported
  const status = chain.status()[0];
  assert.equal(status?.usedLastMinute, 900);
  assert.equal(status?.usedLastDay, 900);
  // A minute later the minute window empties; the day ledger keeps
  // the reconciled figure.
  advance(60001);
  const later = chain.status()[0];
  assert.equal(later?.usedLastMinute, 0);
  assert.equal(later?.usedLastDay, 900);
  assert.equal(later?.requestsLastMinute, 0);
  assert.equal(later?.requestsLastDay, 1);
});

test("parseModelChain: quota fields after vision, defaults, validation", () => {
  const env = { KEY_A: "secret-a" };
  const full = parseModelChain(
    "https://api.groq.com/openai/v1|qwen/qwen3.8-27b|KEY_A|7000|vision|10|100|200000",
    env
  );
  assert.equal(full[0]?.vision, true);
  assert.equal(full[0]?.requestsPerMinute, 10);
  assert.equal(full[0]?.requestsPerDay, 100);
  assert.equal(full[0]?.tokensPerDay, 200000);

  // Empty vision field: quotas without pinning vision; trailing
  // fields may be omitted or empty (0 = no local cap).
  const partial = parseModelChain("https://x.example/v1|m|KEY_A|7000||20|50", env);
  assert.equal(partial[0]?.vision, undefined);
  assert.equal(partial[0]?.requestsPerMinute, 20);
  assert.equal(partial[0]?.requestsPerDay, 50);
  assert.equal(partial[0]?.tokensPerDay, 0);

  const legacy = parseModelChain("https://x.example/v1|m|KEY_A|7000", env);
  assert.equal(legacy[0]?.requestsPerMinute, 0);
  assert.equal(legacy[0]?.requestsPerDay, 0);
  assert.equal(legacy[0]?.tokensPerDay, 0);

  assert.throws(
    () => parseModelChain("https://x.example/v1|m|KEY_A|7000|vision|-1", env),
    /requestsPerMinute/
  );
  assert.throws(
    () => parseModelChain("https://x.example/v1|m|KEY_A|7000|vision|10|1.5", env),
    /requestsPerDay/
  );
  assert.throws(
    () => parseModelChain("https://x.example/v1|m|KEY_A|7000|vision|10|100|2000000000", env),
    /tokensPerDay/
  );
  assert.throws(
    () => parseModelChain("https://x.example/v1|m|KEY_A|7000|vision|1000001", env),
    /requestsPerMinute/
  );
});

test("when no lane fits, the roomiest lane tries first", async () => {
  const tiny = fake("tiny", []);
  const closer = fake("closer", []);
  const { chain } = harness([
    { label: "tiny", provider: tiny, tpm: 7000 },
    { label: "closer", provider: closer, tpm: 15_000 }
  ]);
  // ~20k estimated tokens: over both caps, idle lanes may try.
  assert.equal((await chain.complete(request(80_000))).content, "closer ok");
  assert.equal(tiny.calls, 0);
});

test("daily-exhausted chain fails honestly instead of sleeping a day", async () => {
  const a = fake("a", []);
  const { chain, sleeps } = harness([{ label: "a", provider: a, rpd: 1 }]);
  await chain.complete(request());
  await assert.rejects(chain.complete(request()), /model chain exhausted/);
  assert.deepEqual(sleeps, []);
  assert.equal(a.calls, 1);
});

/* ---- equal per-user quota slices ---- */

function quotaChain(
  userQuota: UserQuotaOptions,
  nowRef = { now: 1_000_000 }
) {
  const scarce = fake("scarce", []);
  const overflow = fake("overflow", []);
  const chain = new ModelChain(
    [
      { label: "scarce", provider: scarce, tokensPerMinute: 7000, requestsPerDay: 100, tokensPerDay: 200_000 },
      { label: "overflow", provider: overflow, tokensPerMinute: 14_000, requestsPerDay: 14_400 }
    ],
    { now: () => nowRef.now, sleep: async () => undefined, userQuota }
  );
  return { chain, scarce, overflow, nowRef };
}

const asUser = (accountId: string): ModelRequest => ({ ...request(), accountId });

test("equal slices: scarce capacity divided by active accounts, floor applies", async () => {
  const { chain } = quotaChain({});
  // One active account: whole scarce slice (100 requests, 200k tokens).
  assert.equal(chain.userUsage("a").requestsBudget, 100);
  assert.equal(chain.userUsage("a").tokensBudget, 400_000); // floor over 200k/1
  await chain.complete(asUser("a"));
  await chain.complete(asUser("b"));
  // Two active: each gets half; a third prospective account a third.
  assert.equal(chain.userUsage("a").requestsBudget, 50);
  assert.equal(chain.userUsage("b").requestsBudget, 50);
  assert.equal(chain.userUsage("c").requestsBudget, 50); // floor(100/3)=33 -> floor 50
  assert.equal(chain.userUsage("a").activeAccounts, 2);
  assert.equal(chain.userUsage("c").activeAccounts, 3);
  assert.equal(chain.userUsage("a").requestsUsed, 1);
  assert.equal(chain.userUsage("a").requestsRemaining, 49);
  assert.equal(chain.userUsage("a").overQuota, false);
  assert.ok(chain.userUsage("a").resetAt);
  assert.equal(chain.userUsage("c").resetAt, null);
});

test("over-slice account routes only to overflow; others keep scarce lanes", async () => {
  const { chain, scarce, overflow } = quotaChain({ dailyRequests: 1 });
  await chain.complete(asUser("a")); // within slice: smallest fitting lane
  assert.equal(scarce.calls, 1);
  await chain.complete(asUser("a")); // over slice: overflow only
  assert.equal(scarce.calls, 1);
  assert.equal(overflow.calls, 1);
  assert.equal(chain.userUsage("a").overQuota, true);
  await chain.complete(asUser("b")); // b still has its own slice
  assert.equal(scarce.calls, 2);
  // Operator turns are never sliced.
  await chain.complete(request());
  assert.equal(chain.userUsage("a").requestsUsed, 2);
});

test("env-style fixed budgets pin equal slices regardless of active count", async () => {
  const { chain } = quotaChain({ dailyRequests: 7, dailyTokens: 123_456 });
  await chain.complete(asUser("a"));
  await chain.complete(asUser("b"));
  assert.equal(chain.userUsage("a").requestsBudget, 7);
  assert.equal(chain.userUsage("b").tokensBudget, 123_456);
  const config = loadConfig({
    BLUD_MODEL_API_KEY: "k",
    BLUD_USER_DAILY_REQUESTS: "7",
    BLUD_USER_DAILY_TOKENS: "123456"
  });
  assert.equal(config.model.userDailyRequests, 7);
  assert.equal(config.model.userDailyTokens, 123_456);
});

test("ledger reconciles with provider usage and refunds deterministic rejects", async () => {
  const reported = fake("reported", [
    { content: "ok", toolCalls: [], usage: { inputTokens: 999, outputTokens: 5 } },
    new ModelHttpError(400, "bad request", null)
  ]);
  const fallback = fake("fallback", []);
  const snapshots: Record<string, { at: number; tokens: number }[]>[] = [];
  const chain = new ModelChain(
    [
      { label: "reported", provider: reported, tokensPerMinute: 7000, requestsPerDay: 100 },
      { label: "fallback", provider: fallback, tokensPerMinute: 9000, requestsPerDay: 14_400 }
    ],
    {
      now: () => 5_000_000,
      sleep: async () => undefined,
      userQuota: { onLedgerChange: (ledger) => snapshots.push(ledger) }
    }
  );
  await chain.complete(asUser("a"));
  // Input + output (999 + 5), reconciled from provider usage, not estimate.
  assert.equal(chain.userUsage("a").tokensUsed, 1004);
  assert.equal(snapshots.at(-1)?.a?.[0]?.tokens, 1004); // persisted snapshot matches
  // Next request is rejected 400 (refunded) then fallback serves: net +1.
  await chain.complete(asUser("a"));
  assert.equal(chain.userUsage("a").requestsUsed, 2);
});

test("per-user daily meter counts output tokens, lane ledger stays input-only", async () => {
  const lane = fake("lane", [
    { content: "ok", toolCalls: [], usage: { inputTokens: 900, outputTokens: 200 } }
  ]);
  const chain = new ModelChain(
    [{ label: "lane", provider: lane, tokensPerMinute: 7000, requestsPerDay: 100 }],
    {
      now: () => 5_500_000,
      sleep: async () => undefined,
      userQuota: { dailyRequests: 600, dailyTokens: 1000 }
    }
  );
  await chain.complete(asUser("a"));
  const usage = chain.userUsage("a");
  assert.equal(usage.tokensUsed, 1100, "900 input + 200 output against the slice");
  assert.equal(usage.tokensRemaining, 0);
  assert.equal(usage.overQuota, true, "output alone pushed the account over its token slice");
  // Lane caps are input budgets: its ledger reconciles to input only.
  assert.equal(chain.status()[0]?.usedLastDay, 900);
});

test("per-user meter estimates output when provider reports no usage", async () => {
  const lane = fake("lane", [{ content: "y".repeat(400), toolCalls: [] }]);
  const chain = new ModelChain(
    [{ label: "lane", provider: lane, tokensPerMinute: 7000, requestsPerDay: 100 }],
    { now: () => 5_600_000, sleep: async () => undefined, userQuota: {} }
  );
  await chain.complete(asUser("a")); // 40-char request: ~15 estimated input tokens
  // ~15 input estimate + ~100 output estimate (400 chars / 4): the
  // reply is charged even though the provider reported nothing.
  assert.equal(chain.userUsage("a").tokensUsed, 115);
});

test("invalid provider usage cannot poison the per-user ledger", async () => {
  const lane = fake("lane", [
    { content: "ok", toolCalls: [], usage: { inputTokens: Number.NaN, outputTokens: -50 } }
  ]);
  const chain = new ModelChain(
    [{ label: "lane", provider: lane, tokensPerMinute: 7000, requestsPerDay: 100 }],
    { now: () => 5_700_000, sleep: async () => undefined, userQuota: {} }
  );
  await chain.complete(asUser("a"));
  const used = chain.userUsage("a").tokensUsed;
  assert.ok(Number.isFinite(used) && used > 0, "falls back to estimates, never NaN/negative");
});

test("initial ledger restores slices; stale entries prune after 24h", async () => {
  const nowRef = { now: 100_000_000 };
  const { chain } = quotaChain(
    {
      dailyRequests: 1,
      initialLedger: {
        a: [{ at: nowRef.now - 1000, tokens: 10 }],
        gone: [{ at: nowRef.now - 86_400_001, tokens: 10 }]
      }
    },
    nowRef
  );
  assert.equal(chain.userUsage("a").overQuota, true);
  assert.equal(chain.userUsage("gone").requestsUsed, 0);
  nowRef.now += 86_400_000;
  assert.equal(chain.userUsage("a").requestsUsed, 0);
  assert.equal(chain.userUsage("a").overQuota, false);
});

test("over slice with no overflow lane fails honestly with reset guidance", async () => {
  const only = fake("only", []);
  const chain = new ModelChain(
    [{ label: "only", provider: only, tokensPerMinute: 7000, requestsPerDay: 100 }],
    {
      now: () => 2_000_000,
      sleep: async () => undefined,
      userQuota: { dailyRequests: 1 }
    }
  );
  await chain.complete(asUser("a"));
  await assert.rejects(chain.complete(asUser("a")), /Daily quota reached.*resets from/);
  assert.equal(only.calls, 1);
});

test("uncapped-only chain has unlimited slice; token budget derives from requests", async () => {
  const free = fake("free", []);
  const chain = new ModelChain(
    [{ label: "free", provider: free, tokensPerMinute: 8000 }],
    { now: () => 3_000_000, sleep: async () => undefined }
  );
  const usage = chain.userUsage("a");
  assert.equal(usage.requestsBudget, null);
  assert.equal(usage.requestsRemaining, null);
  assert.equal(usage.tokensBudget, null);
  assert.equal(usage.tokensRemaining, null);
  await chain.complete(asUser("a"));
  assert.equal(chain.userUsage("a").overQuota, false);
  const derived = quotaChain({ dailyRequests: 10 }).chain.userUsage("x");
  assert.equal(derived.tokensBudget, 400_000); // scarce TPD floor wins here
  const noTpd = new ModelChain(
    [{ label: "s", provider: fake("s", []), tokensPerMinute: 7000, requestsPerDay: 100 }],
    { now: () => 3_000_000, sleep: async () => undefined, userQuota: { dailyRequests: 10 } }
  );
  assert.equal(noTpd.userUsage("x").tokensBudget, 80_000); // 10 * 8000 derived
});

test("user quota charges once per served request across failover attempts", async () => {
  // 429 then 503 then success: three lane attempts, one user charge.
  const a = fake("a", [new ModelHttpError(429, "rate limited", "30")]);
  const b = fake("b", [new ModelHttpError(503, "unavailable", null)]);
  const c = fake("c", [{ content: "from c", toolCalls: [] }]);
  const chain = new ModelChain(
    [
      { label: "a", provider: a, tokensPerMinute: 7000, requestsPerDay: 100 },
      { label: "b", provider: b, tokensPerMinute: 8000, requestsPerDay: 100 },
      { label: "c", provider: c, tokensPerMinute: 9000, requestsPerDay: 14_400 }
    ],
    { now: () => 6_000_000, sleep: async () => undefined, userQuota: {} }
  );
  assert.equal((await chain.complete(asUser("u"))).content, "from c");
  assert.equal(a.calls + b.calls + c.calls, 3);
  assert.equal(chain.userUsage("u").requestsUsed, 1);
  // Lane ledgers stay per-attempt.
  assert.deepEqual(
    chain.status().map((entry) => entry.requestsLastDay),
    [1, 1, 1]
  );
});

test("user quota charges once when every attempt fails; none when none attempted", async () => {
  const a = fake("a", [new ModelHttpError(429, "rate limited", "30")]);
  const b = fake("b", [new ModelHttpError(500, "boom", null)]);
  const chain = new ModelChain(
    [
      { label: "a", provider: a, tokensPerMinute: 7000, requestsPerDay: 100 },
      { label: "b", provider: b, tokensPerMinute: 8000, requestsPerDay: 100 }
    ],
    { now: () => 7_000_000, sleep: async () => undefined, userQuota: {} }
  );
  await assert.rejects(chain.complete(asUser("u")), /boom|rate limited/);
  assert.equal(chain.userUsage("u").requestsUsed, 1, "one charge, not one per lane");

  // Every lane capped before serving: no attempt, no charge.
  const capped = fake("capped", []);
  const cappedChain = new ModelChain(
    [{ label: "capped", provider: capped, tokensPerMinute: 7000, requestsPerDay: 1 }],
    { now: () => 7_000_000, sleep: async () => undefined, userQuota: {} }
  );
  await cappedChain.complete(asUser("v"));
  assert.equal(cappedChain.userUsage("v").requestsUsed, 1);
  await assert.rejects(cappedChain.complete(asUser("v")), /model chain exhausted/);
  assert.equal(cappedChain.userUsage("v").requestsUsed, 1, "unattempted request is free");
});

test("chain wait cap is cumulative across rounds (~30s total)", async () => {
  let now = 1_000_000;
  const sleeps: number[] = [];
  // Each round the only lane 429s with a 20s retry-after: first wait
  // fits the cap, the second would push total waiting past 30s.
  const a = fake("a", [
    new ModelHttpError(429, "rate limited", "20"),
    new ModelHttpError(429, "rate limited", "20"),
    new ModelHttpError(429, "rate limited", "20")
  ]);
  const chain = new ModelChain([{ label: "a", provider: a, tokensPerMinute: 7000 }], {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    }
  });
  await assert.rejects(chain.complete(request()), /rate limited/);
  assert.deepEqual(sleeps, [20000]);
  assert.equal(a.calls, 2);
});
