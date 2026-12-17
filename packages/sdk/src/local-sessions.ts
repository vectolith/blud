/**
 * Pure client-side logic for local-first conversations.
 *
 * The phone app generates replies on-device and keeps transcripts on the
 * phone; these helpers own the parts that must be exactly right and are
 * testable without a device: the local session index (titles, merging
 * with the server list, legacy transcript discovery) and fitting a
 * transcript into a small on-device context window.
 *
 * No transcript content is ever sent to the server by anything here.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */

export interface LocalTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
}

export interface LocalSessionEntry {
  /** Local id. For migrated transcripts this is the old server session id. */
  id: string;
  /** Server session registered for account association, when known. */
  serverId?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: number;
}

export interface ServerSessionSummary {
  id: string;
  channel: string;
  updatedAt: string;
  messages: number;
  preview?: string;
}

export interface HomeSession {
  /** Id to open with: the local id when a local transcript exists. */
  id: string;
  serverId?: string;
  title: string;
  updatedAt: string;
  messages: number;
  source: "local" | "server" | "both";
}

const TITLE_MAX = 80;

export function titleFromTurns(turns: readonly LocalTurn[]): string {
  const firstUser = turns.find((turn) => turn.role === "user" && turn.text.trim().length > 0);
  const raw = (firstUser?.text ?? turns[0]?.text ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return "Chat";
  return raw.length > TITLE_MAX ? raw.slice(0, TITLE_MAX - 1).trimEnd() + "…" : raw;
}

export function entryFromTurns(
  id: string,
  turns: readonly LocalTurn[],
  nowIso: string,
  existing?: LocalSessionEntry
): LocalSessionEntry {
  return {
    id,
    ...(existing?.serverId ? { serverId: existing.serverId } : {}),
    title: titleFromTurns(turns),
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
    messages: turns.length
  };
}

/**
 * Discover legacy transcripts (`blud.local.turns.<id>` keys written before
 * the index existed) and turn the ones not already indexed into entries.
 * Nothing is deleted; the caller persists the merged index.
 */
export function discoverLegacyEntries(
  existing: readonly LocalSessionEntry[],
  legacy: ReadonlyMap<string, readonly LocalTurn[]>,
  nowIso: string
): LocalSessionEntry[] {
  const known = new Set(existing.map((entry) => entry.id));
  const knownServer = new Set(existing.map((entry) => entry.serverId).filter(Boolean));
  const found: LocalSessionEntry[] = [];
  for (const [id, turns] of legacy) {
    if (known.has(id) || knownServer.has(id) || turns.length === 0) continue;
    // Legacy transcripts were keyed by server session id.
    found.push({ ...entryFromTurns(id, turns, nowIso), serverId: id });
  }
  return found;
}

/**
 * Merge the server's session list with the local index for Home. A local
 * entry whose serverId matches a server session is the same conversation
 * (shown once, local title/transcript wins, newest timestamp wins);
 * local-only and server-only sessions both appear. Newest first.
 */
export function mergeHomeSessions(
  server: readonly ServerSessionSummary[],
  local: readonly LocalSessionEntry[]
): HomeSession[] {
  const byServerId = new Map<string, LocalSessionEntry>();
  for (const entry of local) {
    if (entry.serverId) byServerId.set(entry.serverId, entry);
    byServerId.set(entry.id, entry);
  }
  const merged: HomeSession[] = [];
  const usedLocal = new Set<string>();
  for (const summary of server) {
    const entry = byServerId.get(summary.id);
    if (entry) {
      usedLocal.add(entry.id);
      merged.push({
        id: entry.id,
        serverId: summary.id,
        title: entry.title,
        updatedAt: entry.updatedAt > summary.updatedAt ? entry.updatedAt : summary.updatedAt,
        messages: Math.max(entry.messages, summary.messages),
        source: "both"
      });
    } else {
      merged.push({
        id: summary.id,
        serverId: summary.id,
        title: summary.preview?.trim() ? summary.preview.trim() : summary.channel === "api" ? "Chat" : summary.channel,
        updatedAt: summary.updatedAt,
        messages: summary.messages,
        source: "server"
      });
    }
  }
  for (const entry of local) {
    if (usedLocal.has(entry.id)) continue;
    merged.push({
      id: entry.id,
      ...(entry.serverId ? { serverId: entry.serverId } : {}),
      title: entry.title,
      updatedAt: entry.updatedAt,
      messages: entry.messages,
      source: "local"
    });
  }
  return merged.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/* ---------- fitting a transcript into a small context window ---------- */

/** Rough token estimate: ~4 chars/token for English, plus per-message overhead. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4) + 4;
}

export interface FittedContext {
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  /** How many older turns were folded into the summary (0 = everything fit). */
  droppedTurns: number;
  estimatedTokens: number;
}

/**
 * Fit system + turns + the reply budget into contextSize. Older turns are
 * folded into a short summary system message (first line of each dropped
 * user turn); the newest turns are kept verbatim. A single turn too large
 * to fit is truncated with a marker rather than sent whole — the model
 * must never receive a prompt that cannot fit beside n_predict.
 */
export function fitTurnsToContext(
  systemPrompt: string,
  turns: readonly LocalTurn[],
  options: { contextSize: number; nPredict: number }
): FittedContext {
  const budget = Math.max(256, options.contextSize - options.nPredict - 64);
  const systemTokens = estimateTokens(systemPrompt);
  let remaining = budget - systemTokens;

  const kept: LocalTurn[] = [];
  let dropped = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i] as LocalTurn;
    const cost = estimateTokens(turn.text);
    if (cost <= remaining) {
      kept.unshift(turn);
      remaining -= cost;
    } else if (kept.length === 0) {
      // The newest turn alone overflows: truncate it to fit.
      const maxChars = Math.max(64, remaining * 4 - 32);
      const text = turn.text.slice(0, maxChars) + "\n[truncated to fit the on-device model]";
      kept.unshift({ ...turn, text });
      remaining -= estimateTokens(text);
      dropped = i;
      break;
    } else {
      dropped = i + 1;
      break;
    }
  }
  if (kept.length === turns.length) dropped = 0;

  const messages: FittedContext["messages"] = [{ role: "system", content: systemPrompt }];
  if (dropped > 0) {
    const droppedTurns = turns.slice(0, dropped);
    const topics = droppedTurns
      .filter((turn) => turn.role === "user")
      .map((turn) => "- " + turn.text.replace(/\s+/g, " ").trim().slice(0, 120))
      .slice(-12);
    let summary =
      "Earlier in this conversation (" + dropped + " messages, summarized to fit):\n" + topics.join("\n");
    // The summary itself must fit in what is left; shrink it if needed.
    while (summary.length > 64 && estimateTokens(summary) > remaining) {
      summary = summary.slice(0, Math.floor(summary.length / 2));
    }
    if (estimateTokens(summary) <= remaining) {
      messages.push({ role: "system", content: summary });
      remaining -= estimateTokens(summary);
    }
  }
  for (const turn of kept) messages.push({ role: turn.role, content: turn.text });

  const estimatedTokens = messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  return { messages, droppedTurns: dropped, estimatedTokens };
}
