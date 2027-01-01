import { newId, nowIso } from "../ids.js";
import { numberArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

/**
 * Personal-data tools: todos, goals, tracked commitments, people, memory
 * listing/forgetting, session search and markdown notes.
 *
 * TENANCY (critical): every record is scoped by ctx.accountId exactly like
 * tools/memory.ts. Operator scope is accountId === undefined (records carry
 * no accountId field); a signed-in account and each channel scope
 * ("channel:<channel>:<senderId>") are just distinct accountId strings.
 * A record is visible/mutable only when
 *   (record.accountId ?? undefined) === (ctx.accountId ?? undefined)
 * Lookups by id go through the scoped list, never store.get, so guessing
 * another account's id yields the same "not found" as a nonexistent id.
 */

const TODOS = "todos";
const GOALS = "goals";
const TRACKING = "tracking";
const PEOPLE = "people";
const MEMORIES = "memories";
const SESSIONS = "sessions";
const NOTES = "notes";

// Caps: text lengths, list sizes and per-scope record counts, so a runaway
// model loop cannot grow a scope (or a tool result) without bound.
const MAX_TITLE = 500;
const MAX_TEXT = 4000;
const MAX_BODY = 20000;
const MAX_NAME = 200;
const MAX_ALIASES = 20;
const MAX_ALIAS = 100;
const MAX_PROGRESS_ENTRIES = 200;
const MAX_PROGRESS_NOTE = 2000;
const MAX_LIST = 100;
const MAX_TODOS = 500;
const MAX_GOALS = 200;
const MAX_TRACKING = 500;
const MAX_PEOPLE = 1000;
const MAX_NOTES = 500;
const MAX_SESSIONS_SCAN = 200;
const MAX_MESSAGES_SCAN = 10000;
const MAX_MESSAGE_CHARS = 20000;
const MAX_FORGET_MATCHES = 5;

interface Owned {
  id: string;
  /** Owning account. Absent on operator-scope records. */
  accountId?: string;
}

function inScope(ctx: ToolContext, record: Owned): boolean {
  return (record.accountId ?? undefined) === (ctx.accountId ?? undefined);
}

function ownerField(ctx: ToolContext): { accountId?: string } {
  return ctx.accountId ? { accountId: ctx.accountId } : {};
}

async function scoped<T extends Owned>(ctx: ToolContext, table: string): Promise<T[]> {
  const all = await ctx.store.list<T>(table);
  return all.filter((record) => inScope(ctx, record));
}

async function scopedById<T extends Owned>(
  ctx: ToolContext,
  table: string,
  id: string,
  label: string
): Promise<T> {
  const found = (await scoped<T>(ctx, table)).find((record) => record.id === id);
  if (!found) throw new ToolError(label + " not found: " + id);
  return found;
}

function assertRoom(count: number, cap: number, label: string): void {
  if (count >= cap) {
    throw new ToolError(label + " limit reached (" + cap + "); delete or complete some first");
  }
}

function limitArg(args: Record<string, unknown>, fallback: number, max = MAX_LIST): number {
  return Math.min(Math.max(Math.trunc(numberArg(args, "limit", fallback)), 1), max);
}

/**
 * Optional/required trimmed text. Returns undefined when absent, null when
 * explicitly cleared (null or empty string) for optional fields.
 */
function textArg(
  args: Record<string, unknown>,
  key: string,
  max: number,
  required = false
): string | null | undefined {
  const value = args[key];
  if (value === undefined) {
    if (required) throw new ToolError("argument " + key + " must be a string");
    return undefined;
  }
  if (value === null) {
    if (required) throw new ToolError("argument " + key + " must be a string");
    return null;
  }
  if (typeof value !== "string") throw new ToolError("argument " + key + " must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    if (required) throw new ToolError("argument " + key + " must not be empty");
    return null;
  }
  if (trimmed.length > max) {
    throw new ToolError("argument " + key + " must be " + max + " characters or fewer");
  }
  return trimmed;
}

function requiredText(args: Record<string, unknown>, key: string, max: number): string {
  return textArg(args, key, max, true) as string;
}

function enumArg<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  fallback?: T
): T | undefined {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ToolError("argument " + key + " must be one of: " + allowed.join(", "));
  }
  return value as T;
}

function boolArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ToolError("argument " + key + " must be a boolean");
  return value;
}

/** Optional ISO date (YYYY-MM-DD) or datetime; null clears. Stored as given. */
function isoArg(args: Record<string, unknown>, key: string): string | null | undefined {
  const value = textArg(args, key, 64);
  if (value === undefined || value === null) return value;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      value
    );
  if (!match) throw new ToolError("argument " + key + " must be an ISO date or datetime");
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day) ||
    (hour !== undefined && Number(hour) > 23) ||
    (minute !== undefined && Number(minute) > 59) ||
    (second !== undefined && Number(second) > 60) ||
    /[+-](?:[2-9]\d|1[5-9]):?[0-9]{2}$/.test(value) ||
    /[+-]\d{2}:?[6-9]\d$/.test(value)
  ) {
    throw new ToolError("argument " + key + " must be a valid ISO date or datetime");
  }
  return value;
}

/** Apply an optional-text update: undefined = leave, null = clear, string = set. */
function applyText<T extends object>(record: T, key: keyof T, value: string | null | undefined): void {
  if (value === undefined) return;
  if (value === null) delete record[key];
  else record[key] = value as T[keyof T];
}

function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function tokens(value: string): string[] {
  return value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function truncate(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? collapsed.slice(0, max - 1) + "…" : collapsed;
}

// ---------------------------------------------------------------- todos

type TodoStatus = "open" | "done";
type Priority = "low" | "normal" | "high";

interface TodoRecord extends Owned {
  title: string;
  status: TodoStatus;
  priority: Priority;
  due?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

function todoView(todo: TodoRecord): Record<string, unknown> {
  return {
    id: todo.id,
    title: todo.title,
    status: todo.status,
    priority: todo.priority,
    ...(todo.due ? { due: todo.due } : {}),
    ...(todo.notes ? { notes: todo.notes } : {}),
    createdAt: todo.createdAt,
    updatedAt: todo.updatedAt,
    ...(todo.completedAt ? { completedAt: todo.completedAt } : {})
  };
}

const PRIORITY_RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

// ---------------------------------------------------------------- goals

type GoalStatus = "active" | "done" | "paused";

interface GoalRecord extends Owned {
  title: string;
  why?: string;
  status: GoalStatus;
  targetDate?: string;
  progress: Array<{ note: string; at: string }>;
  createdAt: string;
  updatedAt: string;
}

function goalView(goal: GoalRecord, full: boolean): Record<string, unknown> {
  const latest = goal.progress[goal.progress.length - 1];
  return {
    id: goal.id,
    title: goal.title,
    ...(goal.why ? { why: goal.why } : {}),
    status: goal.status,
    ...(goal.targetDate ? { targetDate: goal.targetDate } : {}),
    ...(full
      ? { progress: goal.progress }
      : {
          progressCount: goal.progress.length,
          ...(latest ? { latestProgress: { note: truncate(latest.note, 500), at: latest.at } } : {})
        }),
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt
  };
}

// ------------------------------------------------------------- tracking

type TrackingKind = "reservation" | "delivery" | "reminder" | "project" | "other";
type TrackingStatus = "open" | "done" | "cancelled";

interface TrackingRecord extends Owned {
  kind: TrackingKind;
  title: string;
  when?: string;
  status: TrackingStatus;
  details?: string;
  createdAt: string;
  updatedAt: string;
}

function trackingView(item: TrackingRecord): Record<string, unknown> {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    ...(item.when ? { when: item.when } : {}),
    status: item.status,
    ...(item.details ? { details: item.details } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt
  };
}

// --------------------------------------------------------------- people

interface PersonRecord extends Owned {
  name: string;
  relationship?: string;
  notes?: string;
  aliases: string[];
  createdAt: string;
  updatedAt: string;
}

function personView(person: PersonRecord): Record<string, unknown> {
  return {
    id: person.id,
    name: person.name,
    ...(person.relationship ? { relationship: person.relationship } : {}),
    ...(person.notes ? { notes: person.notes } : {}),
    aliases: person.aliases,
    createdAt: person.createdAt,
    updatedAt: person.updatedAt
  };
}

function aliasesArg(args: Record<string, unknown>): string[] | null | undefined {
  const value = args.aliases;
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value)) throw new ToolError("argument aliases must be an array of strings");
  if (value.length > MAX_ALIASES) {
    throw new ToolError("argument aliases must have " + MAX_ALIASES + " entries or fewer");
  }
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new ToolError("argument aliases must be an array of strings");
    const alias = entry.trim();
    if (!alias) continue;
    if (alias.length > MAX_ALIAS) {
      throw new ToolError("each alias must be " + MAX_ALIAS + " characters or fewer");
    }
    const key = normalizeName(alias);
    if (!seen.has(key)) {
      seen.add(key);
      aliases.push(alias);
    }
  }
  return aliases;
}

// --------------------------------------------------------------- memory

/** Record shape written by tools/memory.ts (collection "memories"). */
interface MemoryRecord extends Owned {
  text: string;
  tags: string[];
  source: string;
  sessionId: string;
  createdAt: string;
}

function memoryView(memory: MemoryRecord): Record<string, unknown> {
  return {
    id: memory.id,
    text: memory.text,
    tags: Array.isArray(memory.tags) ? memory.tags : [],
    createdAt: memory.createdAt
  };
}

// ---------------------------------------------------------------- notes

interface NoteRecord extends Owned {
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

function noteView(note: NoteRecord, full: boolean): Record<string, unknown> {
  return {
    id: note.id,
    title: note.title,
    ...(full ? { body: note.body } : { preview: truncate(note.body, 200) }),
    createdAt: note.createdAt,
    updatedAt: note.updatedAt
  };
}

// ------------------------------------------------------------- sessions

interface SessionLike extends Owned {
  createdAt?: unknown;
  updatedAt?: unknown;
  messages?: unknown;
}

function sessionMessages(session: SessionLike): Array<{ role: string; content: string }> {
  if (!Array.isArray(session.messages)) return [];
  const messages: Array<{ role: string; content: string }> = [];
  for (const raw of session.messages) {
    if (!raw || typeof raw !== "object") continue;
    const { role, content } = raw as { role?: unknown; content?: unknown };
    if ((role === "user" || role === "assistant") && typeof content === "string" && content.trim()) {
      messages.push({ role, content: content.slice(0, MAX_MESSAGE_CHARS) });
    }
  }
  return messages;
}

function snippetAround(content: string, queryTokens: Set<string>): string {
  const lower = content.toLocaleLowerCase();
  let index = -1;
  let length = 0;
  for (const token of queryTokens) {
    const at = lower.indexOf(token);
    if (at >= 0 && (index < 0 || at < index)) {
      index = at;
      length = token.length;
    }
  }
  if (index < 0) return truncate(content, 300);
  const start = Math.max(0, index - 80);
  const end = Math.min(content.length, index + length + 160);
  return (
    (start > 0 ? "…" : "") +
    content.slice(start, end).replace(/\s+/g, " ").trim() +
    (end < content.length ? "…" : "")
  );
}

// ---------------------------------------------------------- registration

export function registerPersonalTools(registry: ToolRegistry): void {
  const todoKeywords = ["todo", "task", "tasks", "checklist", "remind me to", "due date"];
  const goalKeywords = ["goal", "goals", "objective", "progress on", "aiming to"];
  const trackingKeywords = [
    "tracking", "track this", "reservation", "delivery", "reminder",
    "commitment", "booking", "shipment"
  ];
  const peopleKeywords = ["people", "person", "contact", "relationship", "who is"];
  const memoryKeywords = ["memory", "memories", "remember", "forget", "recall"];
  const sessionKeywords = ["session search", "past conversation", "chat history", "previous chat", "earlier conversation"];
  const noteKeywords = ["note", "notes", "markdown note", "write down"];

  // ---- todo
  registry.register({
    name: "todo_add",
    description: "Add a todo item. Optional due date (ISO), priority (low/normal/high) and notes.",
    group: "todo",
    keywords: todoKeywords,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "What needs doing, up to 500 characters." },
        due: { type: "string", description: "Optional ISO date or datetime." },
        priority: { type: "string", enum: ["low", "normal", "high"] },
        notes: { type: "string", description: "Optional detail, up to 4000 characters." }
      },
      required: ["title"]
    },
    async run(args, ctx) {
      const title = requiredText(args, "title", MAX_TITLE);
      const due = isoArg(args, "due");
      const notes = textArg(args, "notes", MAX_TEXT);
      const priority = enumArg(args, "priority", ["low", "normal", "high"] as const, "normal") as Priority;
      assertRoom((await scoped<TodoRecord>(ctx, TODOS)).length, MAX_TODOS, "todo");
      const now = nowIso();
      const record: TodoRecord = {
        id: newId("todo"),
        ...ownerField(ctx),
        title,
        status: "open",
        priority,
        ...(due ? { due } : {}),
        ...(notes ? { notes } : {}),
        createdAt: now,
        updatedAt: now
      };
      await ctx.store.put(TODOS, record);
      return todoView(record);
    }
  });

  registry.register({
    name: "todo_list",
    description:
      "List todos, open first by priority then due date. Optional status filter (open/done/all, default all).",
    group: "todo",
    keywords: todoKeywords,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "done", "all"] },
        limit: { type: "number", description: "Maximum items, clamped to 1 through 100 (default 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const status = enumArg(args, "status", ["open", "done", "all"] as const, "all");
      const limit = limitArg(args, 50);
      return (await scoped<TodoRecord>(ctx, TODOS))
        .filter((todo) => status === "all" || todo.status === status)
        .sort(
          (a, b) =>
            (a.status === b.status ? 0 : a.status === "open" ? -1 : 1) ||
            PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
            (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
            a.createdAt.localeCompare(b.createdAt)
        )
        .slice(0, limit)
        .map(todoView);
    }
  });

  registry.register({
    name: "todo_update",
    description:
      "Update a todo by id: change title/due/priority/notes (null clears due/notes), set status open/done, complete:true, or delete:true.",
    group: "todo",
    keywords: todoKeywords,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        due: { type: ["string", "null"], description: "ISO date/datetime, or null to clear." },
        priority: { type: "string", enum: ["low", "normal", "high"] },
        notes: { type: ["string", "null"] },
        status: { type: "string", enum: ["open", "done"] },
        complete: { type: "boolean", description: "Shorthand for status done." },
        delete: { type: "boolean", description: "Delete the todo instead of updating it." }
      },
      required: ["id"]
    },
    async run(args, ctx) {
      const id = requiredText(args, "id", MAX_TITLE);
      const todo = await scopedById<TodoRecord>(ctx, TODOS, id, "todo");
      // Validate everything before mutating/deleting: a bad field in
      // the same call must not leave a half-applied update behind.
      const title = textArg(args, "title", MAX_TITLE);
      if (title === null) throw new ToolError("argument title must not be empty");
      const due = isoArg(args, "due");
      const notes = textArg(args, "notes", MAX_TEXT);
      const priority = enumArg(args, "priority", ["low", "normal", "high"] as const);
      const status = boolArg(args, "complete")
        ? "done"
        : enumArg(args, "status", ["open", "done"] as const);
      if (boolArg(args, "delete")) {
        await ctx.store.remove(TODOS, todo.id);
        return { id: todo.id, deleted: true };
      }
      if (title !== undefined) todo.title = title;
      applyText(todo, "due", due);
      applyText(todo, "notes", notes);
      if (priority) todo.priority = priority;
      if (status && status !== todo.status) {
        todo.status = status;
        if (status === "done") todo.completedAt = nowIso();
        else delete todo.completedAt;
      }
      todo.updatedAt = nowIso();
      await ctx.store.put(TODOS, todo);
      return todoView(todo);
    }
  });

  // ---- goals
  registry.register({
    name: "goal_add",
    description: "Add a durable goal with optional why, target date and initial progress note.",
    group: "goals",
    keywords: goalKeywords,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "The goal, up to 500 characters." },
        why: { type: "string", description: "Why it matters, up to 4000 characters." },
        status: { type: "string", enum: ["active", "done", "paused"] },
        targetDate: { type: "string", description: "Optional ISO date or datetime." },
        progressNote: { type: "string", description: "Optional first progress note." }
      },
      required: ["title"]
    },
    async run(args, ctx) {
      const title = requiredText(args, "title", MAX_TITLE);
      const why = textArg(args, "why", MAX_TEXT);
      const targetDate = isoArg(args, "targetDate");
      const progressNote = textArg(args, "progressNote", MAX_PROGRESS_NOTE);
      const status = enumArg(args, "status", ["active", "done", "paused"] as const, "active") as GoalStatus;
      assertRoom((await scoped<GoalRecord>(ctx, GOALS)).length, MAX_GOALS, "goal");
      const now = nowIso();
      const record: GoalRecord = {
        id: newId("goal"),
        ...ownerField(ctx),
        title,
        ...(why ? { why } : {}),
        status,
        ...(targetDate ? { targetDate } : {}),
        progress: progressNote ? [{ note: progressNote, at: now }] : [],
        createdAt: now,
        updatedAt: now
      };
      await ctx.store.put(GOALS, record);
      return goalView(record, true);
    }
  });

  registry.register({
    name: "goal_list",
    description:
      "List goals (active first) with progress count and latest progress note. Optional status filter (active/done/paused/all, default all).",
    group: "goals",
    keywords: goalKeywords,
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "done", "paused", "all"] },
        limit: { type: "number", description: "Maximum items, clamped to 1 through 100 (default 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const status = enumArg(args, "status", ["active", "done", "paused", "all"] as const, "all");
      const limit = limitArg(args, 50);
      const rank: Record<GoalStatus, number> = { active: 0, paused: 1, done: 2 };
      return (await scoped<GoalRecord>(ctx, GOALS))
        .filter((goal) => status === "all" || goal.status === status)
        .sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map((goal) => goalView(goal, false));
    }
  });

  registry.register({
    name: "goal_update",
    description:
      "Update a goal by id: title/why/status/targetDate (null clears why/targetDate), append a progressNote, or delete:true. Returns full progress history.",
    group: "goals",
    keywords: goalKeywords,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        why: { type: ["string", "null"] },
        status: { type: "string", enum: ["active", "done", "paused"] },
        targetDate: { type: ["string", "null"], description: "ISO date/datetime, or null to clear." },
        progressNote: { type: "string", description: "Appended to the goal's progress history." },
        delete: { type: "boolean" }
      },
      required: ["id"]
    },
    async run(args, ctx) {
      const id = requiredText(args, "id", MAX_TITLE);
      const goal = await scopedById<GoalRecord>(ctx, GOALS, id, "goal");
      if (!Array.isArray(goal.progress)) goal.progress = [];
      const title = textArg(args, "title", MAX_TITLE);
      if (title === null) throw new ToolError("argument title must not be empty");
      const why = textArg(args, "why", MAX_TEXT);
      const targetDate = isoArg(args, "targetDate");
      const status = enumArg(args, "status", ["active", "done", "paused"] as const);
      const progressNote = textArg(args, "progressNote", MAX_PROGRESS_NOTE);
      if (boolArg(args, "delete")) {
        await ctx.store.remove(GOALS, goal.id);
        return { id: goal.id, deleted: true };
      }
      if (title !== undefined) goal.title = title;
      applyText(goal, "why", why);
      applyText(goal, "targetDate", targetDate);
      if (status) goal.status = status;
      if (progressNote) {
        if (goal.progress.length >= MAX_PROGRESS_ENTRIES) {
          throw new ToolError("goal progress limit reached (" + MAX_PROGRESS_ENTRIES + " entries)");
        }
        goal.progress = [...goal.progress, { note: progressNote, at: nowIso() }];
      }
      goal.updatedAt = nowIso();
      await ctx.store.put(GOALS, goal);
      return goalView(goal, true);
    }
  });

  // ---- tracking
  registry.register({
    name: "tracking_add",
    description:
      "Track a concrete commitment: a reservation, delivery, reminder, project or other item, with optional when (ISO) and details.",
    group: "tracking",
    keywords: trackingKeywords,
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["reservation", "delivery", "reminder", "project", "other"] },
        title: { type: "string", description: "What is being tracked, up to 500 characters." },
        when: { type: "string", description: "Optional ISO date or datetime it happens/is due." },
        status: { type: "string", enum: ["open", "done", "cancelled"] },
        details: { type: "string", description: "Optional detail, up to 4000 characters." }
      },
      required: ["kind", "title"]
    },
    async run(args, ctx) {
      const kind = enumArg(
        args,
        "kind",
        ["reservation", "delivery", "reminder", "project", "other"] as const
      );
      if (!kind) throw new ToolError("argument kind is required");
      const title = requiredText(args, "title", MAX_TITLE);
      const when = isoArg(args, "when");
      const details = textArg(args, "details", MAX_TEXT);
      const status = enumArg(args, "status", ["open", "done", "cancelled"] as const, "open") as TrackingStatus;
      assertRoom((await scoped<TrackingRecord>(ctx, TRACKING)).length, MAX_TRACKING, "tracking");
      const now = nowIso();
      const record: TrackingRecord = {
        id: newId("track"),
        ...ownerField(ctx),
        kind,
        title,
        ...(when ? { when } : {}),
        status,
        ...(details ? { details } : {}),
        createdAt: now,
        updatedAt: now
      };
      await ctx.store.put(TRACKING, record);
      return trackingView(record);
    }
  });

  registry.register({
    name: "tracking_list",
    description:
      "List tracked commitments, open first by when. Optional kind and status filters (status default all).",
    group: "tracking",
    keywords: trackingKeywords,
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["reservation", "delivery", "reminder", "project", "other"] },
        status: { type: "string", enum: ["open", "done", "cancelled", "all"] },
        limit: { type: "number", description: "Maximum items, clamped to 1 through 100 (default 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const kind = enumArg(args, "kind", ["reservation", "delivery", "reminder", "project", "other"] as const);
      const status = enumArg(args, "status", ["open", "done", "cancelled", "all"] as const, "all");
      const limit = limitArg(args, 50);
      return (await scoped<TrackingRecord>(ctx, TRACKING))
        .filter((item) => (!kind || item.kind === kind) && (status === "all" || item.status === status))
        .sort(
          (a, b) =>
            (a.status === b.status ? 0 : a.status === "open" ? -1 : 1) ||
            (a.when ?? "9999").localeCompare(b.when ?? "9999") ||
            b.updatedAt.localeCompare(a.updatedAt)
        )
        .slice(0, limit)
        .map(trackingView);
    }
  });

  registry.register({
    name: "tracking_update",
    description:
      "Update a tracked item by id: kind/title/when/status/details (null clears when/details), or delete:true. Mark done/cancelled when resolved.",
    group: "tracking",
    keywords: trackingKeywords,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["reservation", "delivery", "reminder", "project", "other"] },
        title: { type: "string" },
        when: { type: ["string", "null"], description: "ISO date/datetime, or null to clear." },
        status: { type: "string", enum: ["open", "done", "cancelled"] },
        details: { type: ["string", "null"] },
        delete: { type: "boolean" }
      },
      required: ["id"]
    },
    async run(args, ctx) {
      const id = requiredText(args, "id", MAX_TITLE);
      const item = await scopedById<TrackingRecord>(ctx, TRACKING, id, "tracking item");
      const kind = enumArg(args, "kind", ["reservation", "delivery", "reminder", "project", "other"] as const);
      const title = textArg(args, "title", MAX_TITLE);
      if (title === null) throw new ToolError("argument title must not be empty");
      const when = isoArg(args, "when");
      const details = textArg(args, "details", MAX_TEXT);
      const status = enumArg(args, "status", ["open", "done", "cancelled"] as const);
      if (boolArg(args, "delete")) {
        await ctx.store.remove(TRACKING, item.id);
        return { id: item.id, deleted: true };
      }
      if (kind) item.kind = kind;
      if (title !== undefined) item.title = title;
      applyText(item, "when", when);
      applyText(item, "details", details);
      if (status) item.status = status;
      item.updatedAt = nowIso();
      await ctx.store.put(TRACKING, item);
      return trackingView(item);
    }
  });

  // ---- people
  registry.register({
    name: "people_save",
    description:
      "Save a person (name, relationship, notes, aliases). Upserts by name: saving the same name updates that person; provided notes/relationship replace, aliases merge (null clears aliases).",
    group: "people",
    keywords: peopleKeywords,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Full name, up to 200 characters." },
        relationship: { type: ["string", "null"], description: "E.g. mother, colleague, landlord." },
        notes: { type: ["string", "null"], description: "What to remember about them, up to 4000 characters." },
        aliases: { type: ["array", "null"], items: { type: "string" }, description: "Nicknames/other names, up to 20." }
      },
      required: ["name"]
    },
    async run(args, ctx) {
      const name = requiredText(args, "name", MAX_NAME);
      const relationship = textArg(args, "relationship", MAX_NAME);
      const notes = textArg(args, "notes", MAX_TEXT);
      const aliases = aliasesArg(args);
      const people = await scoped<PersonRecord>(ctx, PEOPLE);
      const existing = people.find((person) => normalizeName(person.name) === normalizeName(name));
      const now = nowIso();
      if (existing) {
        if (!Array.isArray(existing.aliases)) existing.aliases = [];
        existing.name = name;
        applyText(existing, "relationship", relationship);
        applyText(existing, "notes", notes);
        if (aliases === null) existing.aliases = [];
        else if (aliases) {
          const seen = new Set(existing.aliases.map(normalizeName));
          existing.aliases = [
            ...existing.aliases,
            ...aliases.filter((alias) => !seen.has(normalizeName(alias)))
          ].slice(0, MAX_ALIASES);
        }
        existing.updatedAt = now;
        await ctx.store.put(PEOPLE, existing);
        return { ...personView(existing), created: false };
      }
      assertRoom(people.length, MAX_PEOPLE, "people");
      const record: PersonRecord = {
        id: newId("person"),
        ...ownerField(ctx),
        name,
        ...(relationship ? { relationship } : {}),
        ...(notes ? { notes } : {}),
        aliases: aliases ?? [],
        createdAt: now,
        updatedAt: now
      };
      await ctx.store.put(PEOPLE, record);
      return { ...personView(record), created: true };
    }
  });

  registry.register({
    name: "people_search",
    description: "Search saved people by token match over name, aliases, relationship and notes.",
    group: "people",
    keywords: peopleKeywords,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Maximum results, clamped to 1 through 50 (default 20)." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const query = requiredText(args, "query", MAX_TITLE);
      const queryTokens = [...new Set(tokens(query))];
      if (queryTokens.length === 0) throw new ToolError("argument query must contain a word or number");
      const limit = limitArg(args, 20, 50);
      const score = (person: PersonRecord): number => {
        const fields: Array<[string[], number, number]> = [
          [tokens(person.name), 4, 2],
          [person.aliases.flatMap(tokens), 4, 2],
          [tokens(person.relationship ?? ""), 2, 1],
          [tokens(person.notes ?? ""), 1, 1]
        ];
        let total = 0;
        for (const token of queryTokens) {
          for (const [fieldTokens, exact, prefix] of fields) {
            if (fieldTokens.includes(token)) total += exact;
            else if (token.length >= 2 && fieldTokens.some((field) => field.startsWith(token))) total += prefix;
          }
        }
        return total;
      };
      return (await scoped<PersonRecord>(ctx, PEOPLE))
        .map((person) => ({ person, score: score(person) }))
        .filter(({ score: value }) => value > 0)
        .sort((a, b) => b.score - a.score || a.person.name.localeCompare(b.person.name))
        .slice(0, limit)
        .map(({ person }) => personView(person));
    }
  });

  registry.register({
    name: "people_list",
    description: "List saved people alphabetically by name.",
    group: "people",
    keywords: peopleKeywords,
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum items, clamped to 1 through 100 (default 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const limit = limitArg(args, 50);
      return (await scoped<PersonRecord>(ctx, PEOPLE))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, limit)
        .map(personView);
    }
  });

  // ---- memory list / forget
  registry.register({
    name: "memory_list",
    description: "List saved memories, newest first.",
    group: "memory",
    keywords: memoryKeywords,
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum items, clamped to 1 through 50 (default 20)." }
      },
      required: []
    },
    async run(args, ctx) {
      const limit = limitArg(args, 20, 50);
      return (await scoped<MemoryRecord>(ctx, MEMORIES))
        .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.id.localeCompare(a.id))
        .slice(0, limit)
        .map(memoryView);
    }
  });

  registry.register({
    name: "memory_forget",
    description:
      "Delete saved memories by id, or by query (exact text match wins; otherwise case-insensitive substring). Refuses a query matching more than 5 memories — narrow it or forget by id.",
    group: "memory",
    keywords: memoryKeywords,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory id to delete." },
        query: { type: "string", description: "Exact or substring text of memories to delete." }
      },
      required: []
    },
    async run(args, ctx) {
      const id = textArg(args, "id", MAX_TITLE);
      const query = textArg(args, "query", MAX_TEXT);
      if (id && query) throw new ToolError("pass either id or query, not both");
      if (!id && !query) throw new ToolError("pass id or query to forget");
      const memories = await scoped<MemoryRecord>(ctx, MEMORIES);
      let matches: MemoryRecord[];
      if (id) {
        matches = memories.filter((memory) => memory.id === id);
      } else {
        const needle = normalizeName(query as string);
        if (needle.length < 2) throw new ToolError("argument query must be at least 2 characters");
        const exact = memories.filter((memory) => normalizeName(memory.text) === needle);
        matches =
          exact.length > 0
            ? exact
            : memories.filter((memory) => normalizeName(memory.text).includes(needle));
        if (matches.length > MAX_FORGET_MATCHES) {
          throw new ToolError(
            "query matches " + matches.length + " memories (more than " + MAX_FORGET_MATCHES +
              "); refusing to forget — narrow the query or forget by id"
          );
        }
      }
      const ids: string[] = [];
      for (const memory of matches) {
        if (await ctx.store.remove(MEMORIES, memory.id)) ids.push(memory.id);
      }
      return { forgotten: ids.length, ids };
    }
  });

  // ---- session search
  registry.register({
    name: "session_search",
    description:
      "Search your own past conversations for a query. Returns session id, title (first user message), a matching snippet and updatedAt, best matches first.",
    group: "sessions",
    keywords: sessionKeywords,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Maximum results, clamped to 1 through 20 (default 10)." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const query = requiredText(args, "query", MAX_TITLE);
      const queryTokens = new Set(tokens(query));
      if (queryTokens.size === 0) throw new ToolError("argument query must contain a word or number");
      const limit = limitArg(args, 10, 20);
      const sessions = (await scoped<SessionLike>(ctx, SESSIONS))
        .sort((a, b) =>
          String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? ""))
        )
        .slice(0, MAX_SESSIONS_SCAN);
      const results: Array<Record<string, unknown> & { score: number; updatedAt: string }> = [];
      let scanned = 0;
      for (const session of sessions) {
        if (scanned >= MAX_MESSAGES_SCAN) break;
        const messages = sessionMessages(session);
        let best: { role: string; content: string; score: number } | undefined;
        for (const message of messages) {
          if (scanned >= MAX_MESSAGES_SCAN) break;
          scanned += 1;
          const messageTokens = new Set(tokens(message.content));
          const score = [...queryTokens].filter((token) => messageTokens.has(token)).length;
          if (score > 0 && (!best || score > best.score)) best = { ...message, score };
        }
        if (!best) continue;
        const firstUser = messages.find((message) => message.role === "user");
        results.push({
          sessionId: session.id,
          title: firstUser ? truncate(firstUser.content, 120) : "Untitled session",
          snippet: snippetAround(best.content, queryTokens),
          role: best.role,
          updatedAt: String(session.updatedAt ?? session.createdAt ?? ""),
          score: best.score
        });
      }
      return results
        .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
    }
  });

  // ---- notes
  registry.register({
    name: "note_save",
    description:
      "Save a markdown note by title (saving the same title replaces that note). Distinct from memory: notes are documents read back whole.",
    group: "notes",
    keywords: noteKeywords,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Note title, up to 300 characters." },
        body: { type: "string", description: "Markdown body, up to 20000 characters." }
      },
      required: ["title", "body"]
    },
    async run(args, ctx) {
      const title = requiredText(args, "title", 300);
      const body = requiredText(args, "body", MAX_BODY);
      const notes = await scoped<NoteRecord>(ctx, NOTES);
      const existing = notes.find((note) => normalizeName(note.title) === normalizeName(title));
      const now = nowIso();
      if (existing) {
        existing.title = title;
        existing.body = body;
        existing.updatedAt = now;
        await ctx.store.put(NOTES, existing);
        return { id: existing.id, title: existing.title, created: false, updatedAt: now };
      }
      assertRoom(notes.length, MAX_NOTES, "note");
      const record: NoteRecord = {
        id: newId("note"),
        ...ownerField(ctx),
        title,
        body,
        createdAt: now,
        updatedAt: now
      };
      await ctx.store.put(NOTES, record);
      return { id: record.id, title: record.title, created: true, updatedAt: now };
    }
  });

  registry.register({
    name: "note_list",
    description: "List notes, most recently updated first, with a short preview. Optional query filters title/body.",
    group: "notes",
    keywords: noteKeywords,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional case-insensitive substring filter." },
        limit: { type: "number", description: "Maximum items, clamped to 1 through 100 (default 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = textArg(args, "query", MAX_TITLE);
      const limit = limitArg(args, 50);
      const needle = query ? normalizeName(query) : undefined;
      return (await scoped<NoteRecord>(ctx, NOTES))
        .filter(
          (note) =>
            !needle ||
            normalizeName(note.title).includes(needle) ||
            normalizeName(note.body).includes(needle)
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map((note) => noteView(note, false));
    }
  });

  registry.register({
    name: "note_read",
    description: "Read a note's full markdown body by id or exact title.",
    group: "notes",
    keywords: noteKeywords,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" }
      },
      required: []
    },
    async run(args, ctx) {
      const id = textArg(args, "id", MAX_TITLE);
      const title = textArg(args, "title", 300);
      if (id && title) throw new ToolError("pass either id or title, not both");
      if (!id && !title) throw new ToolError("pass id or title to read");
      const notes = await scoped<NoteRecord>(ctx, NOTES);
      const found = id
        ? notes.find((note) => note.id === id)
        : notes
            .filter((note) => normalizeName(note.title) === normalizeName(title as string))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (!found) throw new ToolError("note not found: " + (id ?? title));
      return noteView(found, true);
    }
  });

  registry.register({
    name: "people_delete",
    description: "Delete a saved person/contact by exact name. Destructive: approval-gated.",
    group: "people",
    keywords: peopleKeywords,
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "Exact saved name." } },
      required: ["name"]
    },
    async run(args, ctx) {
      const name = requiredText(args, "name", MAX_NAME);
      const people = await scoped<PersonRecord>(ctx, PEOPLE);
      const found = people.find((person) => normalizeName(person.name) === normalizeName(name));
      if (!found) throw new ToolError("person not found: " + name);
      await ctx.store.remove(PEOPLE, found.id);
      return { deleted: true, name: found.name };
    }
  });

  registry.register({
    name: "note_delete",
    description: "Delete a note by id or exact title. Destructive: approval-gated.",
    group: "notes",
    keywords: noteKeywords,
    parameters: {
      type: "object",
      properties: { id: { type: "string" }, title: { type: "string" } },
      required: []
    },
    async run(args, ctx) {
      const id = textArg(args, "id", MAX_TITLE);
      const title = textArg(args, "title", 300);
      if (id && title) throw new ToolError("pass either id or title, not both");
      if (!id && !title) throw new ToolError("pass id or title to delete");
      const notes = await scoped<NoteRecord>(ctx, NOTES);
      const found = id
        ? notes.find((note) => note.id === id)
        : notes.find((note) => normalizeName(note.title) === normalizeName(title as string));
      if (!found) throw new ToolError("note not found: " + (id ?? title));
      await ctx.store.remove(NOTES, found.id);
      return { deleted: true, title: found.title };
    }
  });
}
