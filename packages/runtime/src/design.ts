/**
 * Muse-design backend pieces shared by the server routes: the
 * per-session steer/task queue, approval records with waiters, the
 * activity log, and deterministic Ideas generation.
 *
 * Tenancy: every persisted record carries accountId exactly like
 * memories/personal records — absent means operator scope, and the
 * server only ever returns rows whose scope equals the caller's.
 * The queue is in-memory per session (a restart drops queued items;
 * the running turn they were steering is gone too).
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createHash } from "node:crypto";
import type { Store } from "@blud/core/store.js";
import { newId, nowIso } from "@blud/core/ids.js";
import type { ApprovalDecision, ToolCallClassification } from "@blud/core/agent.js";

export const ACTIVITY_TABLE = "activity";
export const APPROVALS_TABLE = "approvals";
export const IDEA_DISMISSALS_TABLE = "idea_dismissals";

/* ------------------------------------------------------------------ */
/* Activity log                                                        */
/* ------------------------------------------------------------------ */

export interface ActivityRecord {
  id: string;
  accountId?: string;
  kind: string;
  summary: string;
  sessionId?: string;
  createdAt: string;
}

export const ACTIVITY_CAP = 500;

/** Append one activity row for a scope (summary capped, never secrets). */
export async function recordActivity(
  store: Store,
  input: { accountId?: string; kind: string; summary: string; sessionId?: string }
): Promise<ActivityRecord> {
  const record: ActivityRecord = {
    id: newId("act"),
    ...(input.accountId ? { accountId: input.accountId } : {}),
    kind: input.kind,
    summary: input.summary.replace(/\s+/g, " ").trim().slice(0, 300),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    createdAt: nowIso()
  };
  await store.put(ACTIVITY_TABLE, record);
  // Bound the log per scope: drop everything past the newest cap.
  const mine = (await store.list<ActivityRecord>(ACTIVITY_TABLE))
    .filter((row) => (row.accountId ?? undefined) === (input.accountId ?? undefined))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  for (const old of mine.slice(ACTIVITY_CAP)) await store.remove(ACTIVITY_TABLE, old.id);
  return record;
}

/* ------------------------------------------------------------------ */
/* Steer/task queue                                                    */
/* ------------------------------------------------------------------ */

export interface QueueItem {
  id: string;
  text: string;
  kind: "steer" | "task";
  createdAt: string;
}

export const QUEUE_CAP = 20;

/**
 * In-memory per-session queue. Drain order is deterministic: steer
 * items before task items, FIFO within each kind — a steering update
 * changes how the current work proceeds, so it lands before the next
 * queued task starts. Aborting a turn does NOT clear the queue; items
 * stay until they drain on a later turn or are deleted.
 */
export class SessionQueues {
  private readonly queues = new Map<string, { running: boolean; items: QueueItem[] }>();

  private entry(sessionId: string): { running: boolean; items: QueueItem[] } {
    let entry = this.queues.get(sessionId);
    if (!entry) {
      entry = { running: false, items: [] };
      this.queues.set(sessionId, entry);
    }
    return entry;
  }

  /** Items in drain order (steer first, FIFO within kind). */
  private ordered(items: QueueItem[]): QueueItem[] {
    return [
      ...items.filter((item) => item.kind === "steer"),
      ...items.filter((item) => item.kind === "task")
    ];
  }

  /** Enqueue, or null when the session queue is at the cap. */
  enqueue(
    sessionId: string,
    text: string,
    kind: "steer" | "task"
  ): { item: QueueItem; position: number } | null {
    const entry = this.entry(sessionId);
    if (entry.items.length >= QUEUE_CAP) return null;
    const item: QueueItem = { id: newId("q"), text, kind, createdAt: nowIso() };
    entry.items.push(item);
    return { item, position: this.ordered(entry.items).indexOf(item) + 1 };
  }

  state(sessionId: string): { running: boolean; items: QueueItem[] } {
    const entry = this.queues.get(sessionId);
    if (!entry) return { running: false, items: [] };
    return { running: entry.running, items: this.ordered(entry.items) };
  }

  remove(sessionId: string, itemId: string): boolean {
    const entry = this.queues.get(sessionId);
    if (!entry) return false;
    const before = entry.items.length;
    entry.items = entry.items.filter((item) => item.id !== itemId);
    this.prune(sessionId, entry);
    return entry.items.length < before;
  }

  setRunning(sessionId: string, running: boolean): void {
    const entry = this.entry(sessionId);
    entry.running = running;
    this.prune(sessionId, entry);
  }

  // Idle empty entries are deleted so the map cannot grow by one
  // entry per session ever run for the life of the process.
  private prune(
    sessionId: string,
    entry: { running: boolean; items: QueueItem[] }
  ): void {
    if (!entry.running && entry.items.length === 0) this.queues.delete(sessionId);
  }

  /** Take the next item in drain order, removing it. */
  takeNext(sessionId: string): QueueItem | undefined {
    const entry = this.queues.get(sessionId);
    if (!entry || entry.items.length === 0) return undefined;
    const next = this.ordered(entry.items)[0] as QueueItem;
    entry.items = entry.items.filter((item) => item.id !== next.id);
    this.prune(sessionId, entry);
    return next;
  }
}

/* ------------------------------------------------------------------ */
/* Approvals                                                           */
/* ------------------------------------------------------------------ */

export interface ApprovalRecord {
  id: string;
  accountId?: string;
  sessionId: string;
  tool: string;
  action: string;
  why: string;
  target: string;
  /** Message text being sent, when the gated call carries one. */
  message?: string;
  /** Title of the chat that requested this, for attribution. */
  chatTitle?: string;
  /** Who asked (account email / operator), for attribution. */
  requestedBy?: string;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
}

const SECRET_KEY = /(token|key|password|secret|credential|auth|cookie|session)/i;
const TARGET_KEYS = [
  "path", "file", "repo", "repository", "url", "to", "recipient", "channel",
  "name", "title", "id", "charge", "chargeId", "amount", "command", "query"
];

/** Redacted, length-capped rendering of one argument value. */
function safeValue(key: string, value: unknown): string {
  if (SECRET_KEY.test(key)) return "[redacted]";
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * What the approval card shows as the target: the first recognizable
 * target argument (path/repo/recipient/…), else a redacted summary of
 * the arguments. Secret-named fields are never shown.
 */
export function approvalTarget(args: Record<string, unknown>): string {
  for (const key of TARGET_KEYS) {
    const value = args[key];
    if (value !== undefined && value !== null && String(value).trim().length > 0) {
      return key + ": " + safeValue(key, value);
    }
  }
  const parts = Object.entries(args)
    .filter(([key]) => key !== "confirm")
    .slice(0, 4)
    .map(([key, value]) => key + "=" + safeValue(key, value));
  return parts.length > 0 ? parts.join(", ").slice(0, 200) : "(no arguments)";
}

/** Why this call needs approval, in plain words per category. */
export function approvalWhy(classification: ToolCallClassification): string {
  switch (classification.category) {
    case "money":
      return "This moves money, so it always needs your approval.";
    case "irreversible-delete":
      return "This deletes something irreversibly, so it always needs your approval.";
    case "destructive":
      return "This is destructive or hard to undo, so your caution setting asks first.";
    case "external-send":
      return "This sends something to other people, so your caution setting asks first.";
    case "external":
      return "This acts on an external service, so your caution setting asks first.";
    default:
      return "This changes something, so your caution setting asks first.";
  }
}

export interface ApprovalRequestInput {
  accountId?: string;
  sessionId: string;
  tool: string;
  args: Record<string, unknown>;
  classification: ToolCallClassification;
  chatTitle?: string;
  requestedBy?: string;
}

/** Message text a gated send carries, capped; never secret-named. */
export function approvalMessage(args: Record<string, unknown>): string | undefined {
  for (const key of ["text", "message", "body", "content"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.replace(/\s+/g, " ").trim().slice(0, 500);
    }
  }
  return undefined;
}

/**
 * Approval records + the waiters blocked on them. A request persists
 * a pending record, hands it to onCreated (SSE card + activity), then
 * waits for decide() or the timeout (default 10 minutes, injectable
 * for tests via BLUD_APPROVAL_TIMEOUT_MS). Expiry marks the record
 * expired and resolves "expire" — the tool never runs undecided.
 */
export class Approvals {
  private readonly waiters = new Map<
    string,
    { resolve: (decision: ApprovalDecision) => void; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly store: Store,
    private readonly timeoutMs: number = 10 * 60 * 1000
  ) {}

  async request(
    input: ApprovalRequestInput,
    onCreated?: (approval: ApprovalRecord) => void | Promise<void>,
    signal?: AbortSignal
  ): Promise<ApprovalDecision> {
    const now = Date.now();
    const record: ApprovalRecord = {
      id: newId("appr"),
      ...(input.accountId ? { accountId: input.accountId } : {}),
      sessionId: input.sessionId,
      tool: input.tool,
      action: input.classification.action,
      why: approvalWhy(input.classification),
      target: approvalTarget(input.args),
      ...(approvalMessage(input.args)
        ? { message: approvalMessage(input.args) }
        : {}),
      ...(input.chatTitle ? { chatTitle: input.chatTitle.slice(0, 200) } : {}),
      ...(input.requestedBy ? { requestedBy: input.requestedBy.slice(0, 200) } : {}),
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.timeoutMs).toISOString()
    };
    // Register the waiter BEFORE persisting/announcing the record: a
    // decide() that lands the moment the card appears must find the
    // waiter, never leave the turn blocked until expiry.
    const decision = new Promise<ApprovalDecision>((resolve) => {
      const expire = (): void => {
        const waiter = this.waiters.get(record.id);
        if (!waiter) return;
        this.waiters.delete(record.id);
        clearTimeout(waiter.timer);
        void this.markExpired(record.id).then(() => resolve("expire"));
      };
      const timer = setTimeout(expire, this.timeoutMs);
      timer.unref?.();
      this.waiters.set(record.id, { resolve, timer });
      // Turn aborted while waiting: expire the record and resolve
      // promptly instead of holding the turn until the timeout.
      if (signal?.aborted) expire();
      else signal?.addEventListener("abort", expire, { once: true });
    });
    await this.store.put(APPROVALS_TABLE, record);
    // Abort landed before the record persisted: expire() above found
    // nothing to mark, so settle the stored row now.
    if (signal?.aborted) {
      await this.markExpired(record.id);
      record.status = "expired";
    }
    await onCreated?.(record);
    return decision;
  }

  private async markExpired(id: string): Promise<void> {
    const record = await this.store.get<ApprovalRecord>(APPROVALS_TABLE, id);
    if (record && record.status === "pending") {
      record.status = "expired";
      record.decidedAt = nowIso();
      await this.store.put(APPROVALS_TABLE, record);
    }
  }

  /**
   * Decide a pending approval in the caller's scope. Returns the
   * record, or null when it does not exist in this scope. Deciding an
   * already-decided/expired record returns it unchanged (idempotent).
   */
  async decide(
    accountId: string | undefined,
    id: string,
    decision: "approve" | "reject"
  ): Promise<ApprovalRecord | null> {
    const record = await this.store.get<ApprovalRecord>(APPROVALS_TABLE, id);
    if (!record || (record.accountId ?? undefined) !== (accountId ?? undefined)) return null;
    if (record.status === "pending" && Date.parse(record.expiresAt) <= Date.now()) {
      await this.markExpired(id);
      return (await this.store.get<ApprovalRecord>(APPROVALS_TABLE, id)) as ApprovalRecord;
    }
    if (record.status !== "pending") return record;
    record.status = decision === "approve" ? "approved" : "rejected";
    record.decidedAt = nowIso();
    await this.store.put(APPROVALS_TABLE, record);
    const waiter = this.waiters.get(id);
    if (waiter) {
      this.waiters.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve(decision);
    }
    return record;
  }

  /**
   * Auto-expire every pending row past its deadline, all scopes.
   * Runs at boot (restart orphans waiters; rows must not sit
   * "waiting" forever) and on every list read. Returns rows expired.
   */
  async expireStale(): Promise<number> {
    const now = Date.now();
    let expired = 0;
    for (const row of await this.store.list<ApprovalRecord>(APPROVALS_TABLE)) {
      if (row.status === "pending" && Date.parse(row.expiresAt) <= now) {
        row.status = "expired";
        row.decidedAt = nowIso();
        await this.store.put(APPROVALS_TABLE, row);
        expired += 1;
      }
    }
    return expired;
  }

  /**
   * Scoped approvals, newest first. Expired rows stay as history
   * with status "expired" — clients must only count status
   * "pending" (and unexpired) as waiting.
   */
  async list(accountId: string | undefined): Promise<ApprovalRecord[]> {
    await this.expireStale();
    const rows = (await this.store.list<ApprovalRecord>(APPROVALS_TABLE))
      .filter((row) => (row.accountId ?? undefined) === (accountId ?? undefined))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return rows.slice(0, 100);
  }
}

/** Approval wait budget: BLUD_APPROVAL_TIMEOUT_MS, default 10 minutes. */
export function approvalTimeoutMs(env: Record<string, string | undefined>): number {
  const value = Number((env.BLUD_APPROVAL_TIMEOUT_MS ?? "").trim());
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 10 * 60 * 1000;
}

/* ------------------------------------------------------------------ */
/* Ideas                                                               */
/* ------------------------------------------------------------------ */

export interface Idea {
  id: string;
  title: string;
  why: string;
  source: string;
  prompt: string;
}

export interface IdeaInputs {
  goals: {
    id: string;
    title: string;
    status: string;
    targetDate?: string;
    updatedAt?: string;
    progress?: { note: string; at: string }[];
  }[];
  todos: { id: string; title: string; status: string; due?: string }[];
  tracking: { id: string; kind: string; title: string; status: string; when?: string }[];
  memories: { id: string; text: string; tags?: string[]; createdAt: string }[];
  artifacts: { path: string; label: string; kind: string; updatedAt: string }[];
  now: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function ideaId(source: string, title: string): string {
  return "idea_" + createHash("sha256").update(source + "|" + title).digest("hex").slice(0, 16);
}

function dueTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? Date.parse(value + "T23:59:59Z")
    : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Deterministic ideas from the scope's real data only: stale active
 * goals, overdue/due todos and tracking, recent memory topics, and
 * recent artifacts. Every idea cites its source; no data, no ideas.
 */
export function buildIdeas(input: IdeaInputs): Idea[] {
  const ideas: Idea[] = [];
  const add = (title: string, why: string, source: string, prompt: string): void => {
    ideas.push({ id: ideaId(source, title), title, why, source, prompt });
  };
  for (const goal of input.goals) {
    if (goal.status !== "active") continue;
    const lastProgress = goal.progress?.[goal.progress.length - 1]?.at ?? goal.updatedAt;
    const staleDays = lastProgress
      ? Math.floor((input.now - Date.parse(lastProgress)) / DAY_MS)
      : 0;
    const target = dueTime(goal.targetDate);
    if (target !== undefined && target - input.now <= 7 * DAY_MS) {
      add(
        "Move “" + goal.title + "” forward",
        "Its target date is " + (target < input.now ? "past" : "within a week") + ".",
        "goal:" + goal.id,
        "Help me make progress on my goal “" + goal.title + "” — what's the next concrete step?"
      );
    } else if (staleDays >= 7) {
      add(
        "Check in on “" + goal.title + "”",
        "No progress logged in " + staleDays + " days.",
        "goal:" + goal.id,
        "Let's check in on my goal “" + goal.title + "” and log where things stand."
      );
    }
  }
  for (const todo of input.todos) {
    if (todo.status !== "open") continue;
    const due = dueTime(todo.due);
    if (due === undefined || due - input.now > 2 * DAY_MS) continue;
    add(
      "Deal with “" + todo.title + "”",
      due < input.now ? "This todo is overdue." : "This todo is due soon.",
      "todo:" + todo.id,
      "Help me get “" + todo.title + "” done — break it into steps and start."
    );
  }
  for (const item of input.tracking) {
    if (item.status !== "open") continue;
    const when = dueTime(item.when);
    if (when === undefined || when - input.now > 2 * DAY_MS) continue;
    add(
      "Prepare for “" + item.title + "”",
      "This tracked " + item.kind + (when < input.now ? " is overdue." : " is coming up."),
      "tracking:" + item.id,
      "Help me prepare for “" + item.title + "” — what needs doing before it?"
    );
  }
  const recentMemories = [...input.memories]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 3);
  for (const memory of recentMemories) {
    const topic = (memory.tags?.[0] ?? memory.text.replace(/\s+/g, " ").trim()).slice(0, 60);
    if (!topic) continue;
    add(
      "Build on: " + topic,
      "From a memory you saved recently.",
      "memory:" + memory.id,
      "Based on what you remember about “" + topic + "”, what should we do next?"
    );
  }
  for (const artifact of input.artifacts.slice(0, 3)) {
    add(
      "Continue “" + artifact.label + "”",
      "A recent " + artifact.kind + " in your Library (" + artifact.path + ").",
      "artifact:" + artifact.path,
      "Let's continue working on “" + artifact.label + "” (" + artifact.path + ")."
    );
  }
  return ideas.slice(0, 20);
}

export interface IdeaDismissal {
  id: string;
  accountId?: string;
  ideaId: string;
  createdAt: string;
}
