import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  sessionLookupKey,
  sessionPreview,
  type Entity,
  type ListOptions,
  type SessionLookup,
  type SessionSummary,
  type SessionSummaryQuery,
  type SessionStats,
  type SessionStatsQuery,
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
/**
 * Memory-bounding pragmas for every SQLite connection blud opens
 * (main store, accounts, connections, backup's VACUUM INTO reader).
 *
 * The process shares a 512 MB free-tier container with jailed
 * subprocesses, and it holds several connections at once (accounts.db
 * is opened twice: server + cron owner lookup), so SQLite's defaults
 * are too generous in aggregate: cache_size defaults to -2000 (2 MiB
 * of page cache PER connection), the WAL autocheckpoint threshold is
 * 1000 pages (~4 MiB) and temp b-trees for sorts may live in RAM.
 * 512 KiB of page cache per connection is plenty for blud's
 * point-lookup/small-scan workload; mmap is off so database pages
 * never count against RSS as mapped file; temp_store=FILE keeps sort
 * spill on disk; the WAL is checkpointed every 256 pages and capped
 * at 1 MiB after checkpoint. On a big host these are still fine —
 * the working set is small and the OS page cache does the rest.
 */
export function applySqliteMemoryPragmas(db: DatabaseSync): void {
  db.exec("pragma journal_mode = wal");
  db.exec("pragma cache_size = -512");
  db.exec("pragma mmap_size = 0");
  db.exec("pragma temp_store = file");
  db.exec("pragma wal_autocheckpoint = 256");
  db.exec("pragma journal_size_limit = 1048576");
  db.exec("pragma busy_timeout = 5000");
}

export class SqliteStore implements Store {
  private db: DatabaseSync | null = null;
  private closed = false;
  private readonly path: string;
  private readonly log: (message: string) => void;

  constructor(path: string, log: (message: string) => void = (m) => console.error(m)) {
    this.path = path;
    this.log = log;
  }

  private handle(): DatabaseSync {
    if (this.closed) throw new Error("SqliteStore is closed");
    if (!this.db) throw new Error("SqliteStore.init() was not awaited");
    return this.db;
  }

  async init(): Promise<void> {
    if (this.db) return;
    this.closed = false;
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path);
    applySqliteMemoryPragmas(db);
    db.exec("pragma synchronous = normal");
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
      const parsed = JSON.parse(value) as T;
      if (!parsed || typeof parsed !== "object" || typeof (parsed as Entity).id !== "string") {
        this.log("store: skipping malformed row " + table + "/" + id + "; row left in place");
        return undefined;
      }
      return parsed;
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
    // Scan all rows sharing the lookup key: a corrupt first row must
    // not shadow a valid duplicate, and duplicates resolve to the
    // most recently updated valid row.
    const rows = this.handle()
      .prepare(
        "select id, value from entities where table_name = 'sessions' and lookup_key = ? order by seq desc limit 16"
      )
      .all(sessionLookupKey(lookup)) as { id: string; value: string }[];
    for (const row of rows) {
      const parsed = this.parseRow<T>("sessions", row.id, row.value);
      if (parsed) return parsed;
    }
    return undefined;
  }

  /**
   * Session metadata projection in SQL: json_extract per field, the
   * first user message (capped) for the preview, and an EXISTS over
   * json_each(messages) for body search \u2014 message bodies never
   * leave SQLite. Corrupt rows (json_valid=0) and non-array messages
   * are quarantined exactly like list(). Scope is pushed into the
   * WHERE clause, so an account list never scans other tenants' rows
   * into JS. Pagination stays with the caller: pinned/archived/title
   * overrides live in the runtime's session_meta table, so the final
   * sort/filter/slice happens after that merge \u2014 on summaries.
   */
  async listSessionSummaries(query: SessionSummaryQuery): Promise<SessionSummary[]> {
    const needle = query.query ?? "";
    const messages =
      "case when json_type(entities.value, '$.messages') = 'array' " +
      "then json_extract(entities.value, '$.messages') else '[]' end";
    const rows = this.handle()
      .prepare(
        "select id, " +
          "json_extract(value, '$.channel') as channel, " +
          "json_extract(value, '$.accountId') as account_id, " +
          "json_extract(value, '$.createdAt') as created_at, " +
          "json_extract(value, '$.updatedAt') as updated_at, " +
          "json_extract(value, '$.title') as title, " +
          "json_extract(value, '$.pinned') as pinned, " +
          "json_extract(value, '$.archived') as archived, " +
          "json_extract(value, '$.projectId') as project_id, " +
          "json_extract(value, '$.kind') as kind, " +
          "json_array_length(" + messages + ") as message_count, " +
          "(select substr(json_extract(m.value, '$.content'), 1, 4000) " +
          "from json_each(" + messages + ") m " +
          "where json_extract(m.value, '$.role') = 'user' order by m.key limit 1) as first_user, " +
          "case when ? = '' then 0 when exists (" +
          "select 1 from json_each(" + messages + ") m " +
          "where instr(lower(coalesce(json_extract(m.value, '$.content'), '')), ?) > 0" +
          ") then 1 else 0 end as search_match " +
          "from entities where table_name = 'sessions' and json_valid(value)" +
          (query.accountId !== undefined
            ? " and json_extract(value, '$.accountId') = ?"
            : "") +
          " order by seq"
      )
      .all(
        ...(query.accountId !== undefined
          ? [needle, needle, query.accountId]
          : [needle, needle])
      ) as Record<string, unknown>[];
    const out: SessionSummary[] = [];
    for (const row of rows) {
      if (
        typeof row.id !== "string" ||
        typeof row.channel !== "string" ||
        typeof row.created_at !== "string" ||
        typeof row.updated_at !== "string"
      ) {
        continue; // malformed row, quarantined like list()
      }
      out.push({
        id: row.id,
        channel: row.channel,
        ...(typeof row.account_id === "string" && row.account_id
          ? { accountId: row.account_id }
          : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(typeof row.title === "string" && row.title ? { title: row.title } : {}),
        ...(row.pinned ? { pinned: true } : {}),
        ...(row.archived ? { archived: true } : {}),
        ...(typeof row.project_id === "string" && row.project_id
          ? { projectId: row.project_id }
          : {}),
        ...(row.kind === "main" || row.kind === "side" ? { kind: row.kind } : {}),
        messageCount: typeof row.message_count === "number" ? row.message_count : 0,
        preview: sessionPreview(
          typeof row.first_user === "string" ? row.first_user : undefined
        ),
        ...(needle ? { searchMatch: row.search_match === 1 } : {})
      });
    }
    return out;
  }

  async count(table: string): Promise<number> {
    const row = this.handle()
      .prepare("select count(*) as n from entities where table_name = ?")
      .get(table) as { n: number };
    return Number(row.n);
  }

  async sessionStats(query: SessionStatsQuery = {}): Promise<SessionStats> {
    const messages =
      "case when json_type(value, '$.messages') = 'array' " +
      "then json_extract(value, '$.messages') else '[]' end";
    const accountClause =
      query.accountId === undefined
        ? ""
        : query.accountId === null
          ? " and json_extract(value, '$.accountId') is null"
          : " and json_extract(value, '$.accountId') = ?";
    const row = this.handle()
      .prepare(
        "select count(*) as sessions, " +
          "coalesce(sum(json_array_length(" + messages + ")), 0) as messages " +
          "from entities where table_name = 'sessions' and json_valid(value) " +
          "and json_type(value, '$.channel') = 'text'" + accountClause
      )
      .get(
        ...(typeof query.accountId === "string" ? [query.accountId] : [])
      ) as { sessions: number; messages: number } | undefined;
    return {
      sessions: Number(row?.sessions ?? 0),
      messages: Number(row?.messages ?? 0)
    };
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
    this.closed = true;
    this.db?.close();
    this.db = null;
  }
}
