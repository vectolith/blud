import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FileStore } from "@blud/core/store.js";
import { applySqliteMemoryPragmas } from "@blud/core/store_sqlite.js";
import { ToolRegistry } from "@blud/core/tools.js";
import { SkillRegistry } from "@blud/skills";
import {
  OpenAICompatibleModel,
  type Completion,
  type StreamingModelProvider
} from "@blud/core/model.js";
import { Agent } from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";
import { cronMatches } from "@blud/core/scheduler.js";

test("sqlite memory pragmas bound per-connection RAM", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applySqliteMemoryPragmas(db);
    const pragma = (name: string) =>
      (db.prepare("pragma " + name).get() as Record<string, number>)[name];
    assert.equal(pragma("cache_size"), -512, "512 KiB page cache, not the 2 MiB default");
    // mmap_size query returns no row on builds without mmap; either
    // way no database pages are memory-mapped into RSS.
    const mmap = db.prepare("pragma mmap_size").get() as
      | Record<string, number>
      | undefined;
    assert.ok(mmap === undefined || mmap.mmap_size === 0);
    assert.equal(pragma("temp_store"), 1, "temp b-trees spill to file, not RAM");
    assert.equal(pragma("wal_autocheckpoint"), 256);
    assert.equal(pragma("journal_size_limit"), 1048576);
    assert.equal((db.prepare("pragma busy_timeout").get() as { timeout: number }).timeout, 5000);
  } finally {
    db.close();
  }
});

test("scheduler formatter cache evicts beyond 32 zones and stays correct", () => {
  const zones = Intl.supportedValuesOf("timeZone").slice(0, 48);
  assert.ok(zones.length > 32);
  const date = new Date("2026-12-17T12:00:00Z");
  for (const zone of zones) {
    // Every-minute cron matches in every zone; the point is that
    // cycling >32 zones (LRU eviction) never breaks evaluation.
    assert.equal(cronMatches("* * * * *", date, zone), true, zone);
  }
  // First zone again after eviction: rebuilt transparently.
  assert.equal(cronMatches("* * * * *", date, zones[0]), true);
});

const modelOptions = {
  baseUrl: "http://127.0.0.1:9/v1",
  apiKey: "test",
  model: "m",
  maxTokens: 100,
  retries: 0,
  backoffMs: 1
};

test("model stream accumulation is capped instead of buffering unboundedly", async () => {
  const huge = "x".repeat(4 * 1024 * 1024 + 16);
  const fetchFn = async () =>
    new Response(
      'data: {"choices":[{"delta":{"content":' + JSON.stringify(huge) + "}}]}\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  const model = new OpenAICompatibleModel({ ...modelOptions, fetchFn: fetchFn as typeof fetch });
  await assert.rejects(
    model.completeStreaming({ messages: [], tools: [] }, () => undefined),
    /exceeded/
  );
});

test("model non-streaming body accumulation is capped", async () => {
  const huge = "x".repeat(4 * 1024 * 1024 + 16);
  const fetchFn = async () =>
    new Response(huge, { status: 200, headers: { "content-type": "application/json" } });
  const model = new OpenAICompatibleModel({ ...modelOptions, fetchFn: fetchFn as typeof fetch });
  await assert.rejects(model.complete({ messages: [], tools: [] }), /exceeded/);
});

test("returned events coalesce cumulative deltas; live emit sees every one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-delta-"));
  try {
    const store = new FileStore(join(dir, "store"));
    await store.init();
    let emitted = 0;
    const provider: StreamingModelProvider = {
      name: "streamer",
      async complete(): Promise<Completion> {
        return { content: "hello brave world", toolCalls: [] };
      },
      async completeStreaming(_request, onDelta): Promise<Completion> {
        let text = "";
        for (const word of ["hello", " brave", " world"]) {
          text += word;
          onDelta(text);
        }
        return { content: text, toolCalls: [] };
      }
    };
    const config = loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") });
    const agent = new Agent({
      config,
      store,
      tools: new ToolRegistry(),
      provider,
      skills: new SkillRegistry([])
    });
    const session = await agent.createSession("api");
    const events = await agent.run(session.id, "hi", (event) => {
      if (event.type === "delta") emitted += 1;
    });
    assert.equal(emitted, 3, "live consumer received every cumulative delta");
    const deltas = events.filter((event) => event.type === "delta");
    assert.equal(deltas.length, 1, "retained array keeps only the latest delta");
    assert.equal(deltas[0]?.type === "delta" ? deltas[0].text : "", "hello brave world");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
