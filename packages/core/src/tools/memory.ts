import { newId, nowIso } from "../ids.js";
import { numberArg, stringArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

const MEMORIES = "memories";

interface MemoryRecord {
  id: string;
  /** Owning account. Absent on operator/legacy memories (operator scope). */
  accountId?: string;
  text: string;
  tags: string[];
  source: string;
  sessionId: string;
  createdAt: string;
}

interface MemoryResult {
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
  return args.tags as string[];
}

function tokens(value: string): Set<string> {
  return new Set(value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function searchMemories(memories: MemoryRecord[], query: string, limit: number): MemoryResult[] {
  const queryTokens = tokens(query);
  if (queryTokens.size === 0) return [];

  return memories
    .map((memory) => {
      const memoryTokens = tokens(memory.text + " " + memory.tags.join(" "));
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
