/**
 * Proactive heartbeat: every BLUD_HEARTBEAT_MINUTES (wired in main.ts,
 * default off) scan todos / tracking / goals for things that are due
 * soon or overdue and notify each owner once per item — push + email
 * via the caller's notify(). Silence is the normal outcome: nothing
 * due, nothing sent.
 *
 * Dedupe state lives in the store ("heartbeat_state", one row per
 * scope): an item is keyed by id + its due/when date, so rescheduling
 * an item re-arms its notification while an unchanged item never
 * repeats. Keys are pruned after 30 days.
 *
 * Honest limit: this is an in-process timer. On a free host that
 * sleeps when idle (Render free), the heartbeat only runs while the
 * process is awake — it cannot wake the box by itself.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Store } from "@blud/core/store.js";
import { nowIso } from "@blud/core/ids.js";
import { HEARTBEAT_TABLE, SETTINGS_TABLE, type SettingsRecord } from "./user-data.js";

interface Owned {
  id: string;
  accountId?: string;
}

interface TodoLike extends Owned {
  title: string;
  status: string;
  due?: string;
}

interface TrackingLike extends Owned {
  kind: string;
  title: string;
  status: string;
  when?: string;
}

interface GoalLike extends Owned {
  title: string;
  status: string;
  targetDate?: string;
}

interface HeartbeatState {
  id: string;
  accountId?: string;
  /** Dedupe key -> ISO time first notified. */
  notified: Record<string, string>;
  lastRunAt: string;
}

export interface HeartbeatItem {
  accountId?: string;
  key: string;
  line: string;
  /** True when the item is already past due (the "quiet" bar). */
  overdue: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Todos/tracking notify when due within this window (or overdue).
 * 48h, not 24h: date-only dues resolve to end-of-day, so "due
 * tomorrow" is up to ~36h out and should still get its heads-up.
 * Dedupe means the wider window never double-notifies.
 */
export const HEARTBEAT_DUE_WINDOW_MS = 2 * DAY_MS;
/** Goals notify when their target is within this window (or past). */
export const HEARTBEAT_GOAL_WINDOW_MS = 7 * DAY_MS;
const PRUNE_AFTER_MS = 30 * DAY_MS;
const MAX_LINES_PER_NOTIFICATION = 5;

function dueMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  // Date-only values mean end of that day (UTC), so "due today" is not
  // already overdue at breakfast.
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? Date.parse(value + "T23:59:59Z")
    : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function whenPhrase(due: number, now: number): string {
  const delta = due - now;
  if (delta < -DAY_MS) return Math.round(-delta / DAY_MS) + "d overdue";
  if (delta < 0) return "overdue";
  if (delta < 60 * 60 * 1000) return "due within the hour";
  if (delta < DAY_MS) return "due today";
  return "due in " + Math.round(delta / DAY_MS) + "d";
}

/** Everything currently worth notifying about, before dedupe. */
export async function heartbeatCandidates(store: Store, now: number): Promise<HeartbeatItem[]> {
  const [todos, tracking, goals] = await Promise.all([
    store.list<TodoLike>("todos"),
    store.list<TrackingLike>("tracking"),
    store.list<GoalLike>("goals")
  ]);
  const items: HeartbeatItem[] = [];
  for (const todo of todos) {
    if (todo.status !== "open") continue;
    const due = dueMs(todo.due);
    if (due === undefined || due - now > HEARTBEAT_DUE_WINDOW_MS) continue;
    items.push({
      ...(todo.accountId ? { accountId: todo.accountId } : {}),
      key: "todo:" + todo.id + ":" + (todo.due ?? ""),
      line: "Todo " + whenPhrase(due, now) + ": " + todo.title,
      overdue: due < now
    });
  }
  for (const item of tracking) {
    if (item.status !== "open") continue;
    const due = dueMs(item.when);
    if (due === undefined || due - now > HEARTBEAT_DUE_WINDOW_MS) continue;
    items.push({
      ...(item.accountId ? { accountId: item.accountId } : {}),
      key: "tracking:" + item.id + ":" + (item.when ?? ""),
      line: item.kind[0]?.toUpperCase() + item.kind.slice(1) + " " + whenPhrase(due, now) + ": " + item.title,
      overdue: due < now
    });
  }
  for (const goal of goals) {
    if (goal.status !== "active") continue;
    const due = dueMs(goal.targetDate);
    if (due === undefined || due - now > HEARTBEAT_GOAL_WINDOW_MS) continue;
    items.push({
      ...(goal.accountId ? { accountId: goal.accountId } : {}),
      key: "goal:" + goal.id + ":" + (goal.targetDate ?? ""),
      line: "Goal target " + whenPhrase(due, now) + ": " + goal.title,
      overdue: due < now
    });
  }
  return items;
}

export interface HeartbeatDeps {
  store: Store;
  log: (message: string) => void;
  /** Deliver one grouped notification to a scope. Failures are logged. */
  notify: (accountId: string | undefined, title: string, body: string) => Promise<void>;
  now?: () => number;
  /**
   * IANA timezone the morning-briefing window is read in. Defaults
   * to BLUD_TZ (the config timezone) when set, else America/New_York
   * — blud's clock is a US timezone, never the host's.
   */
  timeZone?: string;
}

/** Local wall-clock parts (date key + hour) of `now` in `timeZone`. */
export function briefingLocalTime(
  now: number,
  timeZone: string
): { dateKey: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(now));
  const part = (type: string): string =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return {
    dateKey: part("year") + "-" + part("month") + "-" + part("day"),
    hour: Number(part("hour")) % 24
  };
}

/**
 * One heartbeat pass: group fresh (not-yet-notified) items per scope,
 * send at most one notification per scope, then record the dedupe
 * keys. Keys are recorded even when delivery fails or no channel is
 * configured — otherwise an unreachable owner would be re-notified
 * every interval forever. Returns how many scopes were notified.
 *
 * Per-scope proactivity dial (account settings): "off" never
 * notifies, "quiet" (the default) only for already-overdue items,
 * "proactive" for the full due-soon windows. A morning briefing
 * (opt-in, default off) additionally sends one grouped summary per
 * day — dedupe key by date — but only when proactivity is
 * "proactive"; the briefing lists due items or honestly says none.
 */
export async function runHeartbeat(deps: HeartbeatDeps): Promise<number> {
  const now = deps.now?.() ?? Date.now();
  // Morning briefing fires only 06:00-11:00 local (configured TZ);
  // outside that window the briefing waits for a morning pass
  // instead of landing at whatever hour the heartbeat woke. The
  // dedupe key is the LOCAL date, so a briefing near midnight UTC
  // still counts for the local day it was read on.
  const timeZone =
    deps.timeZone ?? (process.env.BLUD_TZ?.trim() || "America/New_York");
  let local: { dateKey: string; hour: number };
  try {
    local = briefingLocalTime(now, timeZone);
  } catch {
    local = briefingLocalTime(now, "America/New_York");
  }
  const briefingWindowOpen = local.hour >= 6 && local.hour < 11;
  const [candidates, settingsRows] = await Promise.all([
    heartbeatCandidates(deps.store, now),
    deps.store.list<SettingsRecord>(SETTINGS_TABLE)
  ]);
  const settingsByScope = new Map(
    settingsRows.map((row) => [row.accountId ?? "", row] as const)
  );
  const dialFor = (accountId: string | undefined): string =>
    settingsByScope.get(accountId ?? "")?.proactivity ?? "quiet";
  const briefingFor = (accountId: string | undefined): boolean => {
    const settings = settingsByScope.get(accountId ?? "");
    return (
      briefingWindowOpen &&
      settings?.morningBriefing === true &&
      settings.proactivity === "proactive"
    );
  };
  const byScope = new Map<string, { accountId?: string; items: HeartbeatItem[] }>();
  const groupFor = (accountId: string | undefined) => {
    const scopeKey = accountId ?? "";
    let group = byScope.get(scopeKey);
    if (!group) {
      group = { ...(accountId ? { accountId } : {}), items: [] };
      byScope.set(scopeKey, group);
    }
    return group;
  };
  for (const item of candidates) {
    const dial = dialFor(item.accountId);
    if (dial === "off") continue;
    if (dial === "quiet" && !item.overdue) continue;
    groupFor(item.accountId).items.push(item);
  }
  // Briefing scopes get a group even with nothing due, so the daily
  // summary still lands (once, by date key).
  for (const settings of settingsRows) {
    if (briefingFor(settings.accountId)) groupFor(settings.accountId);
  }
  let notifiedScopes = 0;
  for (const group of byScope.values()) {
    const stateId = group.accountId ?? "operator";
    const state =
      (await deps.store.get<HeartbeatState>(HEARTBEAT_TABLE, stateId)) ??
      ({
        id: stateId,
        ...(group.accountId ? { accountId: group.accountId } : {}),
        notified: {},
        lastRunAt: nowIso()
      } satisfies HeartbeatState);
    // Prune stale keys so the row cannot grow without bound.
    for (const [key, at] of Object.entries(state.notified)) {
      if (now - (Date.parse(at) || 0) > PRUNE_AFTER_MS) delete state.notified[key];
    }
    const fresh = group.items.filter((item) => !(item.key in state.notified));
    const briefingKey = "briefing:" + local.dateKey;
    const briefingDue = briefingFor(group.accountId) && !(briefingKey in state.notified);
    state.lastRunAt = new Date(now).toISOString();
    if (fresh.length === 0 && !briefingDue) {
      await deps.store.put(HEARTBEAT_TABLE, state);
      continue;
    }
    const lines: string[] = [];
    if (briefingDue) {
      const due = candidates.filter((item) => (item.accountId ?? "") === (group.accountId ?? ""));
      lines.push(
        due.length === 0
          ? "Morning briefing: nothing due or overdue today."
          : "Morning briefing: " + due.length + " item" + (due.length === 1 ? "" : "s") + " due or overdue."
      );
      for (const item of due.slice(0, MAX_LINES_PER_NOTIFICATION)) lines.push("• " + item.line);
    }
    for (const item of fresh.slice(0, MAX_LINES_PER_NOTIFICATION)) {
      if (!lines.includes("• " + item.line)) lines.push("• " + item.line);
    }
    const shown = fresh.filter((item) => lines.includes("• " + item.line)).length;
    if (fresh.length > shown) lines.push("• …and " + (fresh.length - shown) + " more");
    try {
      await deps.notify(
        group.accountId,
        briefingDue ? "blud morning briefing" : "blud check-in",
        lines.join("\n")
      );
      notifiedScopes += 1;
    } catch (error) {
      deps.log(
        "heartbeat notify failed for " + stateId + ": " +
          (error instanceof Error ? error.message : String(error))
      );
    }
    for (const item of fresh) state.notified[item.key] = new Date(now).toISOString();
    if (briefingDue) state.notified[briefingKey] = new Date(now).toISOString();
    await deps.store.put(HEARTBEAT_TABLE, state);
  }
  return notifiedScopes;
}

/** Parse BLUD_HEARTBEAT_MINUTES: unset/invalid/≤0 = off (the default). */
export function heartbeatMinutes(env: Record<string, string | undefined>): number {
  const raw = (env.BLUD_HEARTBEAT_MINUTES ?? "").trim();
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  // Floor of 5 minutes: a tighter loop only burns free-tier CPU/mail.
  return Math.max(5, Math.trunc(value));
}
