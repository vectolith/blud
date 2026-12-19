/**
 * Pure helpers for the delegate / reminder / schedule tools registered
 * in main.ts. Kept free of agent/store imports so the time, ownership
 * and parsing rules are unit-testable without booting the runtime.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */

/**
 * Tools a delegate child never gets: no scheduling or schedule
 * management from inside a child turn (unattended work must not
 * create more unattended work). Recursion is depth-bounded instead
 * of banned: a depth-1 child may delegate once more (depth 2, like
 * Muse's subagent depth), a depth-2 child may not. Enforced via
 * agent.run's excludeTools, which binds at invoke time as well as
 * in the offered list, plus the in-tool session check in main.ts.
 */
export const DELEGATE_EXCLUDED_TOOLS = [
  "schedule_create",
  "reminder_create",
  "schedule_list",
  "schedule_delete",
  "background_task"
] as const;

/** Deepest delegate nesting: chat -> child (1) -> grandchild (2). */
export const MAX_DELEGATE_DEPTH = 2;

/** Tools withheld from a child at the given depth. */
export function delegateExcludedTools(depth: number): string[] {
  return depth >= MAX_DELEGATE_DEPTH
    ? [...DELEGATE_EXCLUDED_TOOLS, "delegate", "delegate_parallel"]
    : [...DELEGATE_EXCLUDED_TOOLS];
}

export const MAX_PARALLEL_DELEGATES = 8;
export const MAX_DELEGATE_TASK_CHARS = 16000;
export const MAX_DELEGATE_CONTEXT_CHARS = 32000;

/** Cap on the child text handed back to the parent turn. */
export const DELEGATE_RESULT_CAP = 12000;
export const DELEGATE_PARALLEL_RESULT_CAP = 8000;

/** Reminders may be at most one year out. */
export const MAX_REMINDER_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * setTimeout overflows past 2^31-1 ms (~24.85 days) and fires
 * immediately, so far-future reminders arm in 24-day chunks and
 * re-arm on wake until actually due.
 */
export const TIMER_CHUNK_MS = 24 * 24 * 60 * 60 * 1000;

/** Structural view of a stored job (JobRecord in server.ts plus the
 * one-shot fields main.ts adds; the store is schemaless JSON). */
export interface JobLike {
  id: string;
  accountId?: string;
  name: string;
  expression: string;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  /** "reminder" for one-shots; absent on legacy cron jobs. */
  kind?: "cron" | "reminder";
  /** ISO datetime a one-shot reminder fires at; absent on cron jobs. */
  runAt?: string;
}

export function capText(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return text.slice(0, cap) + "\n[truncated at " + cap + " chars]";
}

export interface DelegateTask {
  task: string;
  context?: string;
}

function parseDelegateTask(value: unknown, where: string): DelegateTask {
  if (typeof value === "string") {
    if (!value.trim()) throw new Error(where + " must not be empty");
    if (value.length > MAX_DELEGATE_TASK_CHARS) {
      throw new Error(where + " too long (max " + MAX_DELEGATE_TASK_CHARS + " chars)");
    }
    return { task: value };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const task = record.task;
    if (typeof task !== "string" || !task.trim()) {
      throw new Error(where + ".task must be a non-empty string");
    }
    if (task.length > MAX_DELEGATE_TASK_CHARS) {
      throw new Error(where + ".task too long (max " + MAX_DELEGATE_TASK_CHARS + " chars)");
    }
    const context = record.context;
    if (context !== undefined && typeof context !== "string") {
      throw new Error(where + ".context must be a string");
    }
    if (typeof context === "string" && context.length > MAX_DELEGATE_CONTEXT_CHARS) {
      throw new Error(where + ".context too long (max " + MAX_DELEGATE_CONTEXT_CHARS + " chars)");
    }
    return context ? { task, context } : { task };
  }
  throw new Error(where + " must be a string or an object with a task string");
}

/** Validate delegate_parallel's tasks argument (1..8 entries). */
export function parseDelegateTasks(args: Record<string, unknown>): DelegateTask[] {
  const tasks = args.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("tasks must be a non-empty array");
  }
  if (tasks.length > MAX_PARALLEL_DELEGATES) {
    throw new Error("at most " + MAX_PARALLEL_DELEGATES + " parallel delegates per call");
  }
  return tasks.map((task, index) => parseDelegateTask(task, "tasks[" + index + "]"));
}

/** The child's opening message: task plus any context the parent passed. */
export function delegatePrompt(task: string, context?: string): string {
  const trimmedContext = context?.trim();
  if (!trimmedContext) return task;
  return task + "\n\nContext from the parent conversation:\n" + trimmedContext;
}

/**
 * Resolve reminder_create's timing arguments to an epoch-ms run time.
 * Exactly one of `at` (ISO datetime) or `in_minutes` must be given;
 * the result must be in the future and at most one year out.
 */
export function parseReminderRunAt(args: Record<string, unknown>, nowMs: number): number {
  const hasAt = args.at !== undefined && args.at !== null && args.at !== "";
  const rawMinutes = args.in_minutes ?? args.inMinutes;
  const hasMinutes = rawMinutes !== undefined && rawMinutes !== null && rawMinutes !== "";
  if (hasAt === hasMinutes) {
    throw new Error("give exactly one of at (ISO datetime) or in_minutes");
  }
  let runAtMs: number;
  if (hasAt) {
    if (typeof args.at !== "string") throw new Error("at must be an ISO datetime string");
    runAtMs = Date.parse(args.at);
    if (Number.isNaN(runAtMs)) {
      throw new Error("at is not a parseable ISO datetime: " + JSON.stringify(args.at));
    }
  } else {
    const minutes = typeof rawMinutes === "string" ? Number(rawMinutes) : rawMinutes;
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
      throw new Error("in_minutes must be a positive number");
    }
    runAtMs = nowMs + minutes * 60 * 1000;
  }
  if (runAtMs <= nowMs) throw new Error("reminder time must be in the future");
  if (runAtMs - nowMs > MAX_REMINDER_AHEAD_MS) {
    throw new Error("reminder time must be at most one year out");
  }
  return runAtMs;
}

/**
 * How long to arm a timer for before re-checking: 0 when due/overdue,
 * otherwise the remaining time capped at one chunk.
 */
export function timerChunkMs(runAtMs: number, nowMs: number): number {
  const remaining = runAtMs - nowMs;
  if (remaining <= 0) return 0;
  return Math.min(remaining, TIMER_CHUNK_MS);
}

export function isReminderJob(job: JobLike): boolean {
  return job.kind === "reminder" || (typeof job.runAt === "string" && job.runAt.length > 0);
}

/**
 * What boot should do with a stored job:
 * - "skip": not a reminder (cron path handles it), or a disabled
 *   reminder (kept, listed, deletable, just not armed).
 * - "drop": enabled reminder with an unparseable runAt — it can
 *   never fire, so remove it rather than log-skip it every boot.
 * - "fire-now": overdue enabled reminder — fire it once, late,
 *   rather than silently losing it to downtime/sleep.
 * - "schedule": future reminder — arm a (chunked) timer.
 */
export function bootReminderAction(
  job: JobLike,
  nowMs: number
): "skip" | "drop" | "fire-now" | "schedule" {
  if (!isReminderJob(job) || !job.enabled) return "skip";
  const runAtMs = Date.parse(job.runAt ?? "");
  if (Number.isNaN(runAtMs)) return "drop";
  return runAtMs <= nowMs ? "fire-now" : "schedule";
}

/**
 * A job is "own" when its owner matches the caller's account exactly.
 * Operator turns (no accountId) own only operator/legacy jobs;
 * an account never sees or deletes another account's (or the
 * operator's) jobs through these tools.
 */
export function isOwnJob(job: JobLike, accountId: string | undefined): boolean {
  return (job.accountId ?? undefined) === (accountId ?? undefined);
}

/** schedule_list's view of one job. */
export function summarizeJob(job: JobLike): Record<string, unknown> {
  const reminder = isReminderJob(job);
  return {
    id: job.id,
    name: job.name,
    kind: reminder ? "reminder" : "cron",
    ...(reminder ? { runAt: job.runAt } : { expression: job.expression }),
    enabled: job.enabled,
    prompt: capText(job.prompt, 200),
    ...(job.lastRunAt ? { lastRunAt: job.lastRunAt } : {})
  };
}
