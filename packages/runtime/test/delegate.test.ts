import assert from "node:assert/strict";
import test from "node:test";

import {
  DELEGATE_EXCLUDED_TOOLS,
  delegateExcludedTools,
  TIMER_CHUNK_MS,
  bootReminderAction,
  capText,
  delegatePrompt,
  isOwnJob,
  isReminderJob,
  parseDelegateTasks,
  parseReminderRunAt,
  summarizeJob,
  timerChunkMs,
  type JobLike
} from "../src/delegate.js";

const NOW = Date.parse("2026-12-17T12:00:00Z");
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function job(overrides: Partial<JobLike> = {}): JobLike {
  return {
    id: "job_1",
    name: "job",
    expression: "0 8 * * *",
    prompt: "do the thing",
    enabled: true,
    createdAt: "2026-12-17T00:00:00Z",
    ...overrides
  };
}

test("delegate children lose scheduling/background; recursion only at depth 2", () => {
  for (const name of ["schedule_create", "reminder_create", "background_task"]) {
    assert.ok((DELEGATE_EXCLUDED_TOOLS as readonly string[]).includes(name), name);
  }
  // Depth-1 children may delegate once more; depth-2 may not.
  assert.ok(!delegateExcludedTools(1).includes("delegate"));
  assert.ok(delegateExcludedTools(2).includes("delegate"));
  assert.ok(delegateExcludedTools(2).includes("delegate_parallel"));
});

test("parseDelegateTasks accepts strings and objects, caps at 8", () => {
  assert.deepEqual(parseDelegateTasks({ tasks: ["a", { task: "b", context: "ctx" }] }), [
    { task: "a" },
    { task: "b", context: "ctx" }
  ]);
  assert.throws(() => parseDelegateTasks({ tasks: [] }), /non-empty/);
  assert.throws(() => parseDelegateTasks({ tasks: ["a","b","c","d","e","f","g","h","i"] }), /at most 8/);
  assert.throws(() => parseDelegateTasks({ tasks: ["  "] }), /must not be empty/);
  assert.throws(() => parseDelegateTasks({ tasks: [{ context: "x" }] }), /\.task/);
  assert.throws(() => parseDelegateTasks({}), /non-empty/);
});

test("delegatePrompt appends context only when present", () => {
  assert.equal(delegatePrompt("task"), "task");
  assert.equal(delegatePrompt("task", "  "), "task");
  assert.match(delegatePrompt("task", "bg"), /^task\n\nContext from the parent conversation:\nbg$/);
});

test("capText truncates with a marker", () => {
  assert.equal(capText("short", 10), "short");
  const capped = capText("x".repeat(50), 10);
  assert.ok(capped.startsWith("x".repeat(10)));
  assert.match(capped, /truncated at 10 chars/);
});

test("parseReminderRunAt resolves in_minutes and at", () => {
  assert.equal(parseReminderRunAt({ in_minutes: 90 }, NOW), NOW + 90 * MINUTE);
  assert.equal(parseReminderRunAt({ in_minutes: "30" }, NOW), NOW + 30 * MINUTE);
  assert.equal(parseReminderRunAt({ in_minutes: 0.5 }, NOW), NOW + 30 * 1000);
  assert.equal(
    parseReminderRunAt({ at: "2026-12-18T09:00:00Z" }, NOW),
    Date.parse("2026-12-18T09:00:00Z")
  );
});

test("parseReminderRunAt rejects ambiguous, past, and >1y times", () => {
  assert.throws(() => parseReminderRunAt({}, NOW), /exactly one/);
  assert.throws(
    () => parseReminderRunAt({ at: "2026-12-18T09:00:00Z", in_minutes: 5 }, NOW),
    /exactly one/
  );
  assert.throws(() => parseReminderRunAt({ at: "not a date" }, NOW), /not a parseable/);
  assert.throws(() => parseReminderRunAt({ at: "2026-12-17T11:59:00Z" }, NOW), /in the future/);
  assert.throws(() => parseReminderRunAt({ in_minutes: 0 }, NOW), /positive/);
  assert.throws(() => parseReminderRunAt({ in_minutes: -5 }, NOW), /positive/);
  assert.throws(() => parseReminderRunAt({ in_minutes: 366 * 24 * 60 }, NOW), /one year/);
  assert.throws(
    () => parseReminderRunAt({ at: new Date(NOW + 366 * DAY).toISOString() }, NOW),
    /one year/
  );
  // Exactly one year out is allowed.
  assert.equal(parseReminderRunAt({ in_minutes: 365 * 24 * 60 }, NOW), NOW + 365 * DAY);
});

test("timerChunkMs chunks far dates under the setTimeout overflow", () => {
  assert.equal(timerChunkMs(NOW - 1000, NOW), 0);
  assert.equal(timerChunkMs(NOW, NOW), 0);
  assert.equal(timerChunkMs(NOW + 5 * MINUTE, NOW), 5 * MINUTE);
  assert.equal(timerChunkMs(NOW + 30 * DAY, NOW), TIMER_CHUNK_MS);
  assert.ok(TIMER_CHUNK_MS < 2 ** 31 - 1, "chunk must not overflow setTimeout");
  // Re-arming from a chunk boundary eventually reaches the due time.
  let at = NOW;
  const runAt = NOW + 100 * DAY;
  let arms = 0;
  while (timerChunkMs(runAt, at) > 0) {
    at += timerChunkMs(runAt, at);
    arms += 1;
    assert.ok(arms < 10);
  }
  assert.equal(at, runAt);
});

test("isReminderJob recognizes kind and legacy runAt shapes", () => {
  assert.equal(isReminderJob(job()), false);
  assert.equal(isReminderJob(job({ kind: "cron" })), false);
  assert.equal(isReminderJob(job({ kind: "reminder", expression: "", runAt: "2026-12-18T09:00:00Z" })), true);
  assert.equal(isReminderJob(job({ expression: "", runAt: "2026-12-18T09:00:00Z" })), true);
});

test("bootReminderAction: schedule future, fire overdue once, drop invalid, skip rest", () => {
  const reminder = (overrides: Partial<JobLike>) =>
    job({ kind: "reminder", expression: "", ...overrides });
  assert.equal(bootReminderAction(job(), NOW), "skip");
  assert.equal(
    bootReminderAction(reminder({ runAt: "2026-12-18T09:00:00Z", enabled: false }), NOW),
    "skip"
  );
  assert.equal(bootReminderAction(reminder({ runAt: "2026-12-18T09:00:00Z" }), NOW), "schedule");
  assert.equal(bootReminderAction(reminder({ runAt: "2026-12-17T11:00:00Z" }), NOW), "fire-now");
  assert.equal(bootReminderAction(reminder({ runAt: "garbage" }), NOW), "drop");
  assert.equal(bootReminderAction(reminder({}), NOW), "drop");
});

test("isOwnJob matches owner exactly, operator owns only unowned jobs", () => {
  assert.equal(isOwnJob(job({ accountId: "acct_1" }), "acct_1"), true);
  assert.equal(isOwnJob(job({ accountId: "acct_1" }), "acct_2"), false);
  assert.equal(isOwnJob(job({ accountId: "acct_1" }), undefined), false);
  assert.equal(isOwnJob(job(), undefined), true);
  assert.equal(isOwnJob(job(), "acct_1"), false);
});

test("summarizeJob shows expression for cron, runAt for reminders", () => {
  assert.deepEqual(summarizeJob(job({ lastRunAt: "2026-12-17T08:00:00Z" })), {
    id: "job_1",
    name: "job",
    kind: "cron",
    expression: "0 8 * * *",
    enabled: true,
    prompt: "do the thing",
    lastRunAt: "2026-12-17T08:00:00Z"
  });
  const summary = summarizeJob(
    job({ kind: "reminder", expression: "", runAt: "2026-12-18T09:00:00Z", name: "reminder" })
  );
  assert.equal(summary.kind, "reminder");
  assert.equal(summary.runAt, "2026-12-18T09:00:00Z");
  assert.ok(!("expression" in summary));
});
