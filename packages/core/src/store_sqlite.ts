import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Entity, Store } from "./store.js";

/**
 * SQLite-backed durable store. The default backend.
 *
 * One table, one row per entity, the value as JSON. WAL mode so a reader never
 * blocks a writer, and synchronous=NORMAL, which survives a process crash and
 * only risks the last transaction on a power cut - the right trade for a single
 * agent process. No server, no connection string, no network hop: the database
 * is a file next to the workspace.
 */
export class SqliteStore implements Store {
  private db: DatabaseSync | null = null;
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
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
        ")",
      ].join("\n")
    );
    db.exec("create unique index if not exists entities_uniq on entities (table_name, id)");
    db.exec("create index if not exists entities_table_seq on entities (table_name, seq)");
    this.db = db;
  }

  async put<T extends Entity>(table: string, value: T): Promise<T> {
    this.handle()
      .prepare(
        "insert into entities (table_name, id, value, updated_at) values (?, ?, ?, ?) " +
          "on conflict (table_name, id) do update set value = excluded.value, updated_at = excluded.updated_at"
      )
      .run(table, value.id, JSON.stringify(value), new Date().toISOString());
    return value;
  }

  async get<T extends Entity>(table: string, id: string): Promise<T | undefined> {
    const row = this.handle()
      .prepare("select value from entities where table_name = ? and id = ?")
      .get(table, id) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  async list<T extends Entity>(table: string): Promise<T[]> {
    const rows = this.handle()
      .prepare("select value from entities where table_name = ? order by seq")
      .all(table) as { value: string }[];
    return rows.map((row) => JSON.parse(row.value) as T);
  }

  async remove(table: string, id: string): Promise<boolean> {
    const result = this.handle().prepare("delete from entities where table_name = ? and id = ?").run(table, id);
    return Number(result.changes) > 0;
  }

  /** Rewrite the table in place, dropping dead pages. Returns rows kept. */
  async compact(table: string): Promise<number> {
    const db = this.handle();
    const rows = await this.list(table);
    db.prepare("delete from entities where table_name = ?").run(table);
    for (const row of rows) await this.put(table, row);
    db.exec("vacuum");
    return rows.length;
  }

  async drop(table: string): Promise<void> {
    this.handle().prepare("delete from entities where table_name = ?").run(table);
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}
