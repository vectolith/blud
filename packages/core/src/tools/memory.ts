import { newId, nowIso } from "../ids.js";
import {
  numberArg,
  stringArg,
  ToolError,
  type ToolContext,
  type ToolRegistry
} from "../tools.js";
import type { Store } from "../store.js";

export const MEMORIES_TABLE = "memories";
const MEMORIES = MEMORIES_TABLE;

export interface MemoryRecord {
  id: string;
  /** Owning account. Absent on operator/legacy memories (operator scope). */
  accountId?: string;
  text: string;
  tags: string[];
  source: string;
  sessionId: string;
  createdAt: string;
}

export interface MemoryResult {
  id: string;
  text: string;
  tags: string[];
  createdAt: string;
  score: number;
}

function tagsArg(args: Record<string, unknown>): string[] {
  if (args.tags === undefined) return [];
  if (!Array.isArray(args.tags) || args.tags.some((tag) => typeof tag !== "string")) {
    throw new ToolError("argument tags must be an array of strings");
  }
  const tags = (args.tags as string[]).map((tag) => tag.trim()).filter(Boolean);
  if (tags.length > 20 || tags.some((tag) => tag.length > 100)) {
    throw new ToolError("argument tags must be at most 20 tags of 100 characters or fewer");
  }
  return [...new Set(tags)];
}

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "at", "by",
  "for", "with", "about", "into", "through", "after", "over", "between", "out",
  "against", "during", "without", "before", "under", "around", "among", "is",
  "are", "was", "were", "be", "been", "being", "have", "has", "had", "do", "does",
  "did", "will", "would", "shall", "should", "can", "could", "may", "might",
  "i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us", "them",
  "my", "your", "his", "its", "our", "their", "this", "that", "these", "those",
  "am", "as", "of", "to", "in", "on", "not", "no", "yes", "so", "than", "too",
  "very", "just", "what", "which", "who", "whom", "how", "where", "why", "all",
  "any", "each", "few", "more", "most", "other", "some", "such", "only", "own",
  "same", "from", "up", "down", "there", "here", "once", "again"
]);

function tokens(value: string): Set<string> {
  const all = value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const meaningful = all.filter((token) => !STOPWORDS.has(token));
  // A query of pure stopwords still searches literally rather than
  // matching everything or nothing.
  return new Set(meaningful.length > 0 ? meaningful : all);
}

function literalTokens(value: string): Set<string> {
  return new Set(value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/**
 * Keyword-overlap memory search (meaningful-token intersection, newest
 * first on ties). Shared by the memory_search tool and the agent's
 * per-turn auto-injection, so both rank identically.
 */
export function searchMemories(
  memories: MemoryRecord[],
  query: string,
  limit: number
): MemoryResult[] {
  const queryTokens = tokens(query);
  if (queryTokens.size === 0) return [];

  return memories
    .map((memory) => {
      // Memory side keeps stopwords: query tokens are already
      // stopword-filtered (or pure-stopword literal), so including
      // them here only enables the literal search above.
      const memoryTokens = literalTokens(memory.text + " " + memory.tags.join(" "));
      const score = [...queryTokens].filter((token) => memoryTokens.has(token)).length;
      return { memory, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.memory.createdAt.localeCompare(a.memory.createdAt)
    )
    .slice(0, limit)
    .map(({ memory, score }) => ({
      id: memory.id,
      text: memory.text,
      tags: memory.tags,
      createdAt: memory.createdAt,
      score
    }));
}

/**
 * Register durable memories that can be recalled across sessions. Memories
 * are scoped to the account that saved them; operator/legacy memories (no
 * accountId) are only visible in operator-scope turns.
 */
export function registerMemoryTools(registry: ToolRegistry): void {
  registry.register({
    name: "memory_save",
    description: "Persist a durable note so it can be recalled in later sessions.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The note to save, up to 8000 characters." },
        tags: { type: "array", items: { type: "string" }, description: "Optional search tags." }
      },
      required: ["text"]
    },
    async run(args, ctx) {
      const text = stringArg(args, "text");
      if (text.trim().length === 0) throw new ToolError("memory text must not be empty");
      if (text.length > 8000) throw new ToolError("memory text must be 8000 characters or fewer");

      // Exact-duplicate saves (same owner, same normalized text) return
      // the existing memory instead of piling up copies.
      const normalized = text.trim().replace(/\s+/g, " ").toLocaleLowerCase();
      const existing = (await ctx.store.list<MemoryRecord>(MEMORIES)).find(
        (memory) =>
          (memory.accountId ?? undefined) === (ctx.accountId ?? undefined) &&
          memory.text.trim().replace(/\s+/g, " ").toLocaleLowerCase() === normalized
      );
      if (existing) return { id: existing.id, stored: true, duplicate: true };

      const scopedCount = (await ctx.store.list<MemoryRecord>(MEMORIES)).filter(
        (memory) => (memory.accountId ?? undefined) === (ctx.accountId ?? undefined)
      ).length;
      if (scopedCount >= 2000) {
        throw new ToolError("memory limit reached (2000); forget some memories first");
      }
      const record: MemoryRecord = {
        id: newId("mem"),
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        text,
        tags: tagsArg(args),
        source: "memory_save",
        sessionId: ctx.sessionId ?? "",
        createdAt: nowIso()
      };
      await ctx.store.put(MEMORIES, record);
      return { id: record.id, stored: true };
    }
  });

  registry.register({
    name: "memory_search",
    description: "Search durable memories by case-insensitive token matches in their text and tags.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Maximum results, clamped to 1 through 20." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const query = stringArg(args, "query");
      const limit = Math.min(Math.max(Math.trunc(numberArg(args, "limit", 5)), 1), 20);
      const memories = await ctx.store.list<MemoryRecord>(MEMORIES);
      const scoped = memories.filter(
        (memory) => (memory.accountId ?? undefined) === (ctx.accountId ?? undefined)
      );
      return searchMemories(scoped, query, limit);
    }
  });
}

/**
 * Memories relevant to `query` for one owner scope, for system-prompt
 * auto-injection. Tenancy: exact accountId match — an account only ever
 * sees its own memories, operator scope (undefined) only unscoped ones,
 * channel scopes ("channel:...") only theirs. Only positive keyword
 * overlap returns anything; an unrelated turn injects nothing.
 */
export async function relevantMemories(
  store: Store,
  accountId: string | undefined,
  query: string,
  limit = 5
): Promise<MemoryResult[]> {
  if (!query.trim()) return [];
  const memories = await store.list<MemoryRecord>(MEMORIES);
  const scoped = memories.filter(
    (memory) => (memory.accountId ?? undefined) === (accountId ?? undefined)
  );
  return searchMemories(scoped, query, Math.min(Math.max(Math.trunc(limit), 1), 20));
}
