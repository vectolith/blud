import test from "node:test";
import assert from "node:assert/strict";
import {
  discoverLegacyEntries,
  entryFromTurns,
  fitTurnsToContext,
  mergeHomeSessions,
  titleFromTurns,
  type LocalTurn
} from "@blud/sdk";

const turns = (...texts: string[]): LocalTurn[] =>
  texts.map((text, index) => ({ id: "t" + index, role: index % 2 === 0 ? "user" : "assistant", text }));

test("title comes from the first user message, collapsed and truncated", () => {
  assert.equal(titleFromTurns(turns("  hello\n  world  ", "hi")), "hello world");
  assert.equal(titleFromTurns([]), "Chat");
  const long = titleFromTurns(turns("x".repeat(200)));
  assert.ok(long.length <= 80 && long.endsWith("…"));
});

test("legacy transcripts are discovered into the index without touching known ones", () => {
  const existing = [entryFromTurns("local-1", turns("kept"), "2026-12-01T00:00:00.000Z")];
  const legacy = new Map<string, LocalTurn[]>([
    ["sess_old", turns("from before the index", "answer")],
    ["local-1", turns("already indexed")],
    ["sess_empty", []]
  ]);
  const found = discoverLegacyEntries(existing, legacy, "2026-12-17T00:00:00.000Z");
  assert.equal(found.length, 1);
  assert.equal(found[0]?.id, "sess_old");
  assert.equal(found[0]?.serverId, "sess_old");
  assert.equal(found[0]?.title, "from before the index");
  assert.equal(found[0]?.messages, 2);
});

test("home merge: local + server dedupe by server id, newest first", () => {
  const local = [
    { id: "local-1", serverId: "sess_1", title: "Local title", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-17T10:00:00Z", messages: 4 },
    { id: "local-2", title: "Offline only", createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-16T10:00:00Z", messages: 2 }
  ];
  const server = [
    { id: "sess_1", channel: "api", updatedAt: "2026-12-15T10:00:00Z", messages: 0, preview: "" },
    { id: "sess_2", channel: "api", updatedAt: "2026-12-17T11:00:00Z", messages: 6, preview: "Web chat" }
  ];
  const merged = mergeHomeSessions(server, local);
  assert.deepEqual(
    merged.map((entry) => [entry.id, entry.source, entry.title]),
    [
      ["sess_2", "server", "Web chat"],
      ["local-1", "both", "Local title"],
      ["local-2", "local", "Offline only"]
    ]
  );
  assert.equal(merged[1]?.serverId, "sess_1");
  assert.equal(merged[1]?.messages, 4);
});

test("context fitting keeps the newest turns and summarizes the rest within budget", () => {
  const history: LocalTurn[] = [];
  for (let i = 0; i < 40; i += 1) {
    history.push({ id: "u" + i, role: "user", text: "question " + i + " " + "word ".repeat(60) });
    history.push({ id: "a" + i, role: "assistant", text: "answer " + i + " " + "word ".repeat(60) });
  }
  const fitted = fitTurnsToContext("You are Blud.", history, { contextSize: 4096, nPredict: 1024 });
  assert.ok(fitted.droppedTurns > 0);
  assert.ok(fitted.estimatedTokens + 1024 <= 4096, "prompt + reply budget must fit the context");
  const last = fitted.messages[fitted.messages.length - 1];
  assert.ok(last?.content.startsWith("answer 39"));
  assert.ok(fitted.messages.some((message) => message.content.includes("summarized to fit")));
});

test("context fitting truncates a single oversized turn instead of overflowing", () => {
  const fitted = fitTurnsToContext("sys", turns("x".repeat(100_000)), { contextSize: 4096, nPredict: 1024 });
  assert.ok(fitted.estimatedTokens + 1024 <= 4096);
  assert.ok(fitted.messages[1]?.content.includes("[truncated"));
});

test("context fitting passes short histories through untouched", () => {
  const fitted = fitTurnsToContext("sys", turns("hi", "hello"), { contextSize: 4096, nPredict: 1024 });
  assert.equal(fitted.droppedTurns, 0);
  assert.deepEqual(
    fitted.messages.map((message) => message.role),
    ["system", "user", "assistant"]
  );
});
