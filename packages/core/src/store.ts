import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface Entity {
  id: string;
}

export interface ListOptions {
  limit?: number;
  offset?: number;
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

  constructor(root: string) {
    this.root = root;
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const entries = await readdir(this.root).catch(() => [] as string[]);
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
        appendsSinceCompact: 0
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
    const text = await readFile(path, "utf8").catch(() => "");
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
        // Corrupt mid-file lines are skipped; later good lines still win.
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
      await handle.write(JSON.stringify(record) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    state.appendsSinceCompact += 1;
  }

  async put<T extends Entity>(table: string, value: T): Promise<T> {
    const copy = structuredClone(value);
    return this.enqueue(table, async (state) => {
      await this.appendLocked(table, state, { op: "put", id: copy.id, value: copy });
      state.map.set(copy.id, copy);
      // Auto-compact only after the map reflects the append, so the
      // snapshot can never drop the record that triggered it.
      if (state.appendsSinceCompact >= AUTO_COMPACT_APPENDS) {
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
      if (state.appendsSinceCompact >= AUTO_COMPACT_APPENDS) {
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

  private async compactLocked(name: string, state: TableState): Promise<number> {
    await mkdir(this.tableDir(name), { recursive: true });
    const target = this.logPath(name);
    const temp = target + ".tmp";
    const lines = [...state.map.values()].map((value) =>
      JSON.stringify({ op: "put", id: value.id, value })
    );
    const handle = await open(temp, "w");
    try {
      await handle.write(lines.join("\n") + (lines.length ? "\n" : ""));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
    await fsyncDir(this.tableDir(name));
    state.appendsSinceCompact = 0;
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
    await Promise.all([...this.tables.values()].map((state) => state.queue));
    this.tables.clear();
  }
}
