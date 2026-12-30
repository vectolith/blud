import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface Entity {
  id: string;
}

export interface ListOptions {
  limit?: number;
  offset?: number;
}

/**
 * Metadata projection of a session for list/search endpoints: every
 * field the session list renders, WITHOUT message bodies (preview is
 * the first user message, whitespace-collapsed and capped at 80
 * chars; searchMatch is computed store-side against message content
 * when a query is given). Loading every history to render a list of
 * titles was the runtime's largest transient allocation.
 */
export interface SessionSummary {
  id: string;
  channel: string;
  accountId?: string;
  createdAt: string;
  updatedAt: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  projectId?: string;
  kind?: "main" | "side";
  messageCount: number;
  preview: string;
  /** True when a message body matches the query (only set with query). */
  searchMatch?: boolean;
}

export interface SessionSummaryQuery {
  /** Scope to one owner; undefined = all sessions (operator view). */
  accountId?: string;
  /** Lowercased substring matched against message bodies store-side. */
  query?: string;
}

/**
 * Session + message totals for one scope, answered without building
 * summaries. accountId undefined = every session; null = only
 * sessions with no owning account (the operator scope).
 */
export interface SessionStatsQuery {
  accountId?: string | null;
}

export interface SessionStats {
  sessions: number;
  messages: number;
}

/** First-user-message preview exactly as the session list renders it. */
export function sessionPreview(firstUserContent: string | undefined): string {
  return firstUserContent
    ? firstUserContent.replace(/\s+/g, " ").trim().slice(0, 80)
    : "";
}

/**
 * Project a full session record to its summary without cloning
 * bodies. Shared by FileStore (histories already in memory) and the
 * Agent fallback for stores without a native projection.
 */
export function summarizeSession(
  session: {
    id: string;
    channel: string;
    accountId?: string;
    createdAt: string;
    updatedAt: string;
    title?: string;
    pinned?: boolean;
    archived?: boolean;
    projectId?: string;
    kind?: "main" | "side";
    messages?: { role: string; content: string }[];
  },
  query?: string
): SessionSummary {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const firstUser = messages.find((message) => message.role === "user");
  return {
    id: session.id,
    channel: session.channel,
    ...(session.accountId ? { accountId: session.accountId } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.title ? { title: session.title } : {}),
    ...(session.pinned ? { pinned: true } : {}),
    ...(session.archived ? { archived: true } : {}),
    ...(session.projectId ? { projectId: session.projectId } : {}),
    ...(session.kind ? { kind: session.kind } : {}),
    messageCount: messages.length,
    preview: sessionPreview(firstUser?.content),
    ...(query
      ? {
          searchMatch: messages.some((message) =>
            message.content.toLocaleLowerCase().includes(query)
          )
        }
      : {})
  };
}

/** Identity of a channel-bound session, for indexed lookup. */
export interface SessionLookup {
  channel: string;
  externalId?: string;
  accountId?: string;
}

/**
 * Durable key-value store, one logical table per agent concept.
 *
 * Two implementations ship: FileStore (append-only JSONL on the local disk) and
 * SqliteStore (JSON rows in a local database). Everything above this interface is storage
 * agnostic, so swapping backends never touches agent, channel or server code.
 *
 * Values are copied in and out: mutating a returned object never mutates
 * stored state, and mutating an object after put() never rewrites history.
 */
export interface Store {
  init(): Promise<void>;
  put<T extends Entity>(table: string, value: T): Promise<T>;
  get<T extends Entity>(table: string, id: string): Promise<T | undefined>;
  list<T extends Entity>(table: string, options?: ListOptions): Promise<T[]>;
  remove(table: string, id: string): Promise<boolean>;
  compact(table: string): Promise<number>;
  drop(table: string): Promise<void>;
  close(): Promise<void>;
  /**
   * Indexed session lookup by channel + externalId + owner, without
   * reading every session's history. Optional: callers fall back to a
   * list scan when a backend does not provide it.
   */
  findSession?<T extends Entity>(lookup: SessionLookup): Promise<T | undefined>;
  /**
   * Scoped session metadata projection (see SessionSummary): the
   * list/search path must not load message bodies. Optional:
   * callers fall back to list()+summarizeSession when absent.
   * Search matching is ASCII case-insensitive in SQL backends;
   * callers needing full Unicode folding use the fallback.
   */
  listSessionSummaries?(query: SessionSummaryQuery): Promise<SessionSummary[]>;
  /** Row count for a table without loading its rows. Optional. */
  count?(table: string): Promise<number>;
  /**
   * Session and message totals for a scope without projecting
   * summaries. Optional: callers fall back to listSessionSummaries.
   */
  sessionStats?(query?: SessionStatsQuery): Promise<SessionStats>;
  /**
   * Physically reclaim space after deletions (checkpoint + VACUUM for
   * SQLite, compaction for files) so deleted bytes actually leave disk.
   */
  vacuum?(): Promise<void>;
  /** Cheap liveness probe for /healthz?deep=1. Throws when unhealthy. */
  ping?(): Promise<void>;
}

/** Canonical index key for a session lookup; shared by both backends. */
export function sessionLookupKey(lookup: SessionLookup): string {
  return JSON.stringify([lookup.channel, lookup.externalId ?? null, lookup.accountId ?? null]);
}

interface LogRecord {
  op?: string;
  id?: string;
  value?: Entity;
}

interface TableState {
  map: Map<string, Entity>;
  /** Resolves once the log has been read; every operation awaits it. */
  loaded: Promise<void>;
  /** Serializes writes (and reads that must see them) per table. */
  queue: Promise<unknown>;
  appendsSinceCompact: number;
  bytesSinceCompact: number;
}

const AUTO_COMPACT_APPENDS = 500;

async function fsyncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some platforms/filesystems refuse directory fsync; the rename is
    // still atomic, just not power-loss durable there.
  }
}

/**
 * Append-only JSONL store, one log per table, indexed in memory.
 *
 * Every write is a single O_APPEND line followed by fsync, so a crash can only
 * tear the final line; a torn tail is truncated (repaired) on load so the
 * next append never concatenates onto it. Writes to a table are serialized
 * through a per-table queue, compaction included, and the log auto-compacts
 * on startup (when mostly dead) and after every 500 appends, so it cannot
 * grow without bound. Compaction writes a temp file, fsyncs it, renames it
 * over the log and fsyncs the directory.
 */
export class FileStore implements Store {
  private readonly root: string;
  private readonly tables = new Map<string, TableState>();
  private closed = false;

  constructor(root: string) {
    this.root = root;
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const entries = await readdir(this.root);
    for (const name of entries) {
      await this.table(name).loaded;
    }
    // Startup compaction for logs that are mostly dead lines.
    for (const [name, state] of this.tables) {
      if (state.appendsSinceCompact > Math.max(100, state.map.size * 4)) {
        await this.enqueue(name, () => this.compactLocked(name, state));
      }
    }
  }

  private tableDir(table: string): string {
    return join(this.root, table);
  }

  private logPath(table: string): string {
    return join(this.tableDir(table), "log.jsonl");
  }

  private table(name: string): TableState {
    let state = this.tables.get(name);
    if (!state) {
      state = {
        map: new Map(),
        loaded: Promise.resolve(),
        queue: Promise.resolve(),
        appendsSinceCompact: 0,
        bytesSinceCompact: 0
      };
      this.tables.set(name, state);
      // The load promise is published before any await, so concurrent
      // first-touch operations all wait for the same load instead of
      // seeing an empty map that the loader later overwrites.
      state.loaded = this.loadTable(name, state);
    }
    return state;
  }

  private async loadTable(name: string, state: TableState): Promise<void> {
    const path = this.logPath(name);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      // ENOENT = fresh table. Any other IO error must surface: treating
      // it as empty would let the next append/compact destroy real data.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (text.length === 0) return;
    const lines = text.split("\n");
    let goodBytes = 0;
    let offset = 0;
    let tornTailAt = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] as string;
      const lineBytes = Buffer.byteLength(line, "utf8") + 1; // + newline
      if (line.trim()) {
        let record: LogRecord | undefined;
        try {
          record = JSON.parse(line) as LogRecord;
        } catch {
          record = undefined;
        }
        if (record && record.id) {
          if (record.op === "del") state.map.delete(record.id);
          else if (record.value) state.map.set(record.value.id, record.value);
          state.appendsSinceCompact += 1;
          goodBytes = offset + lineBytes;
        } else if (i === lines.length - 1 || lines.slice(i + 1).every((rest) => !rest.trim())) {
          // Corrupt final line: a torn append. Remember where the good
          // log ends so it can be truncated below.
          tornTailAt = goodBytes;
          break;
        }
        // Corrupt mid-file lines are skipped (quarantined in place;
        // compaction drops them); later good lines still win.
        state.appendsSinceCompact += 1;
      }
      offset += lineBytes;
    }
    if (tornTailAt >= 0) {
      // Repair: truncate the torn tail so the next append starts on a
      // fresh line instead of concatenating onto the fragment and
      // poisoning that record too.
      try {
        const handle = await open(path, "r+");
        try {
          await handle.truncate(tornTailAt);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch {
        // Repair is best-effort; appends check for a trailing newline.
      }
    }
  }

  private enqueue<T>(name: string, fn: (state: TableState) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("FileStore is closed"));
    const state = this.table(name);
    const run = state.queue.then(async () => {
      await state.loaded;
      return fn(state);
    });
    // Keep the queue alive across failures without swallowing this one.
    state.queue = run.catch(() => undefined);
    return run;
  }

  private async appendLocked(name: string, state: TableState, record: LogRecord): Promise<void> {
    await mkdir(this.tableDir(name), { recursive: true });
    const handle = await open(this.logPath(name), "a+");
    try {
      // If a previous crash left the log without a trailing newline
      // (and repair could not run), start the record on a fresh line.
      const stat = await handle.stat();
      if (stat.size > 0) {
        const tail = Buffer.alloc(1);
        await handle.read(tail, 0, 1, stat.size - 1);
        if (tail[0] !== 0x0a) await handle.write("\n");
      }
      const line = Buffer.from(JSON.stringify(record) + "\n", "utf8");
      let offset = 0;
      while (offset < line.length) {
        const { bytesWritten } = await handle.write(line, offset, line.length - offset);
        if (bytesWritten <= 0) throw new Error("short write to store log");
        offset += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    state.appendsSinceCompact += 1;
    state.bytesSinceCompact += Buffer.byteLength(JSON.stringify(record), "utf8");
  }

  async put<T extends Entity>(table: string, value: T): Promise<T> {
    const copy = structuredClone(value);
    return this.enqueue(table, async (state) => {
      await this.appendLocked(table, state, { op: "put", id: copy.id, value: copy });
      state.map.set(copy.id, copy);
      // Auto-compact only after the map reflects the append, so the
      // snapshot can never drop the record that triggered it.
      if (state.appendsSinceCompact >= AUTO_COMPACT_APPENDS || state.bytesSinceCompact >= 8 * 1024 * 1024) {
        await this.compactLocked(table, state);
      }
      return structuredClone(copy);
    });
  }

  async remove(table: string, id: string): Promise<boolean> {
    return this.enqueue(table, async (state) => {
      if (!state.map.has(id)) return false;
      await this.appendLocked(table, state, { op: "del", id });
      const removed = state.map.delete(id);
      if (state.appendsSinceCompact >= AUTO_COMPACT_APPENDS || state.bytesSinceCompact >= 8 * 1024 * 1024) {
        await this.compactLocked(table, state);
      }
      return removed;
    });
  }

  async get<T extends Entity>(table: string, id: string): Promise<T | undefined> {
    const state = this.table(table);
    await state.loaded;
    await state.queue;
    const value = state.map.get(id);
    return value ? (structuredClone(value) as T) : undefined;
  }

  async list<T extends Entity>(table: string, options: ListOptions = {}): Promise<T[]> {
    const state = this.table(table);
    await state.loaded;
    await state.queue;
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const end = options.limit === undefined ? undefined : offset + Math.max(0, Math.trunc(options.limit));
    return [...state.map.values()].slice(offset, end).map((value) => structuredClone(value) as T);
  }

  async findSession<T extends Entity>(lookup: SessionLookup): Promise<T | undefined> {
    const state = this.table("sessions");
    await state.loaded;
    await state.queue;
    // Histories are already in memory for this backend, so the scan is
    // over live rows only — no disk reads, no JSON parsing.
    for (const value of state.map.values()) {
      const session = value as Entity & Partial<SessionLookup>;
      if (
        session.channel === lookup.channel &&
        (session.externalId ?? undefined) === (lookup.externalId ?? undefined) &&
        (session.accountId ?? undefined) === (lookup.accountId ?? undefined)
      ) {
        return structuredClone(value) as T;
      }
    }
    return undefined;
  }

  async listSessionSummaries(query: SessionSummaryQuery): Promise<SessionSummary[]> {
    const state = this.table("sessions");
    await state.loaded;
    await state.queue;
    // Histories are already in memory; project without cloning them.
    const out: SessionSummary[] = [];
    for (const value of state.map.values()) {
      const session = value as Entity & Parameters<typeof summarizeSession>[0];
      if (typeof session.channel !== "string") continue;
      if (query.accountId !== undefined && session.accountId !== query.accountId) continue;
      out.push(summarizeSession(session, query.query));
    }
    return out;
  }

  async count(table: string): Promise<number> {
    const state = this.table(table);
    await state.loaded;
    await state.queue;
    return state.map.size;
  }

  async sessionStats(query: SessionStatsQuery = {}): Promise<SessionStats> {
    const state = this.table("sessions");
    await state.loaded;
    await state.queue;
    let sessions = 0;
    let messages = 0;
    for (const value of state.map.values()) {
      const session = value as Entity & { channel?: unknown; accountId?: unknown; messages?: unknown };
      if (typeof session.channel !== "string") continue;
      if (query.accountId !== undefined) {
        const owner = typeof session.accountId === "string" ? session.accountId : null;
        if (owner !== query.accountId) continue;
      }
      sessions += 1;
      if (Array.isArray(session.messages)) messages += session.messages.length;
    }
    return { sessions, messages };
  }

  private async compactLocked(name: string, state: TableState): Promise<number> {
    await mkdir(this.tableDir(name), { recursive: true });
    const target = this.logPath(name);
    const temp = target + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
    const lines = [...state.map.values()].map((value) =>
      JSON.stringify({ op: "put", id: value.id, value })
    );
    const handle = await open(temp, "w");
    try {
      const payload = Buffer.from(lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
      let offset = 0;
      while (offset < payload.length) {
        const { bytesWritten } = await handle.write(payload, offset, payload.length - offset);
        if (bytesWritten <= 0) throw new Error("short write during compaction");
        offset += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
    await fsyncDir(this.tableDir(name));
    state.appendsSinceCompact = 0;
    state.bytesSinceCompact = 0;
    return state.map.size;
  }

  /** Rewrite the log as a snapshot of the live set. Returns rows kept. */
  async compact(table: string): Promise<number> {
    return this.enqueue(table, (state) => this.compactLocked(table, state));
  }

  /** Drop a whole table from disk and memory. */
  async drop(table: string): Promise<void> {
    await this.enqueue(table, async (state) => {
      state.map.clear();
      state.appendsSinceCompact = 0;
      await unlink(this.logPath(table)).catch(() => undefined);
      await fsyncDir(this.tableDir(table));
    });
  }

  async ping(): Promise<void> {
    await readdir(this.root);
  }

  async vacuum(): Promise<void> {
    for (const name of [...this.tables.keys()]) {
      await this.compact(name);
    }
  }

  /** Nothing to release for a file store; present to share the Store contract. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.tables.values()].map((state) => state.queue));
    this.tables.clear();
  }
}
