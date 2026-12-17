import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  sessionLookupKey,
  type Entity,
  type ListOptions,
  type SessionLookup,
  type Store
} from "./store.js";

/**
 * SQLite-backed durable store. The default backend.
 *
 * One table, one row per entity, the value as JSON. WAL mode so a reader never
 * blocks a writer, and synchronous=NORMAL, which survives a process crash and
 * only risks the last transaction on a power cut - the right trade for a single
 * agent process. No server, no connection string, no network hop: the database
 * is a file next to the workspace.
 *
 * Sessions carry a lookup_key (channel + externalId + owner) with its own
 * index, backfilled on init for pre-index rows, so resolving a channel
 * thread never parses every session's history. A row whose JSON is corrupt
 * is quarantined — skipped and logged — instead of downing every list.
 */
export class SqliteStore implements Store {
  private db: DatabaseSync | null = null;
  private readonly path: string;
  private readonly log: (message: string) => void;

  constructor(path: string, log: (message: string) => void = (m) => console.error(m)) {
    this.path = path;
    this.log = log;
  }

  private handle(): DatabaseSync {
    if (!this.db) throw new Error("SqliteStore.init() was not awaited");
    return this.db;
  }

  async init(): Promise<void> {
    if (this.db) return;
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path);
    db.exec("pragma journal_mode = wal");
    db.exec("pragma synchronous = normal");
    db.exec("pragma busy_timeout = 5000");
    db.exec("pragma foreign_keys = on");
    db.exec(
      [
        "create table if not exists entities (",
        "  seq integer primary key autoincrement,",
        "  table_name text not null,",
        "  id text not null,",
        "  value text not null,",
        "  updated_at text not null",
        ")"
      ].join("\n")
    );
    db.exec("create unique index if not exists entities_uniq on entities (table_name, id)");
    db.exec("create index if not exists entities_table_seq on entities (table_name, seq)");
    // Session lookup index. Added as a column so existing databases
    // migrate in place; backfilled below for rows written before it.
    const columns = db.prepare("pragma table_info(entities)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "lookup_key")) {
      db.exec("alter table entities add column lookup_key text");
    }
    db.exec("create index if not exists entities_lookup on entities (table_name, lookup_key)");
    this.db = db;
    this.backfillLookupKeys();
  }

  private lookupKeyFor(table: string, value: Entity): string | null {
    if (table !== "sessions") return null;
    const session = value as Entity & Partial<SessionLookup>;
    if (typeof session.channel !== "string") return null;
    return sessionLookupKey({
      channel: session.channel,
      externalId: session.externalId,
      accountId: session.accountId
    });
  }

  private backfillLookupKeys(): void {
    const db = this.handle();
    const rows = db
      .prepare("select id, value from entities where table_name = 'sessions' and lookup_key is null")
      .all() as { id: string; value: string }[];
    if (rows.length === 0) return;
    const update = db.prepare(
      "update entities set lookup_key = ? where table_name = 'sessions' and id = ?"
    );
    db.exec("begin");
    try {
      for (const row of rows) {
        const parsed = this.parseRow<Entity>("sessions", row.id, row.value);
        if (!parsed) continue;
        const key = this.lookupKeyFor("sessions", parsed);
        if (key) update.run(key, row.id);
      }
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  /** Parse one row; corrupt JSON is quarantined (skipped + logged). */
  private parseRow<T extends Entity>(table: string, id: string, value: string): T | undefined {
    try {
      return JSON.parse(value) as T;
    } catch {
      this.log(
        "store: skipping corrupt row " + table + "/" + id + " (invalid JSON); row left in place"
      );
      return undefined;
    }
  }

  async put<T extends Entity>(table: string, value: T): Promise<T> {
    this.handle()
      .prepare(
        "insert into entities (table_name, id, value, updated_at, lookup_key) values (?, ?, ?, ?, ?) " +
          "on conflict (table_name, id) do update set value = excluded.value, " +
          "updated_at = excluded.updated_at, lookup_key = excluded.lookup_key"
      )
      .run(table, value.id, JSON.stringify(value), new Date().toISOString(), this.lookupKeyFor(table, value));
    return structuredClone(value);
  }

  async get<T extends Entity>(table: string, id: string): Promise<T | undefined> {
    const row = this.handle()
      .prepare("select value from entities where table_name = ? and id = ?")
      .get(table, id) as { value: string } | undefined;
    return row ? this.parseRow<T>(table, id, row.value) : undefined;
  }

  async list<T extends Entity>(table: string, options: ListOptions = {}): Promise<T[]> {
    const limit = options.limit === undefined ? -1 : Math.max(0, Math.trunc(options.limit));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const rows = this.handle()
      .prepare("select id, value from entities where table_name = ? order by seq limit ? offset ?")
      .all(table, limit, offset) as { id: string; value: string }[];
    const out: T[] = [];
    for (const row of rows) {
      const parsed = this.parseRow<T>(table, row.id, row.value);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async findSession<T extends Entity>(lookup: SessionLookup): Promise<T | undefined> {
    const row = this.handle()
      .prepare(
        "select id, value from entities where table_name = 'sessions' and lookup_key = ? order by seq limit 1"
      )
      .get(sessionLookupKey(lookup)) as { id: string; value: string } | undefined;
    return row ? this.parseRow<T>("sessions", row.id, row.value) : undefined;
  }

  async remove(table: string, id: string): Promise<boolean> {
    const result = this.handle().prepare("delete from entities where table_name = ? and id = ?").run(table, id);
    return Number(result.changes) > 0;
  }

  /**
   * Reclaim dead pages. Deliberately NOT delete-and-reinsert: that was
   * destructive under concurrency and lost rows on crash. VACUUM alone
   * rewrites the file transactionally. Returns rows kept in the table.
   */
  async compact(table: string): Promise<number> {
    const db = this.handle();
    const row = db
      .prepare("select count(*) as n from entities where table_name = ?")
      .get(table) as { n: number };
    await this.vacuum();
    return Number(row.n);
  }

  /** Checkpoint the WAL and VACUUM so deleted bytes leave the file. */
  async vacuum(): Promise<void> {
    const db = this.handle();
    db.exec("pragma wal_checkpoint(truncate)");
    db.exec("vacuum");
    db.exec("pragma wal_checkpoint(truncate)");
  }

  async ping(): Promise<void> {
    this.handle().prepare("select 1").get();
  }

  async drop(table: string): Promise<void> {
    this.handle().prepare("delete from entities where table_name = ?").run(table);
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}
