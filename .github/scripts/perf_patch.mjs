import fs from "node:fs";

function patch(path, edits) {
  let text = fs.readFileSync(path, "utf8");
  for (const [name, oldText, newText] of edits) {
    const first = text.indexOf(oldText);
    if (first === -1) throw new Error("missing snippet (" + name + ") in " + path);
    if (text.indexOf(oldText, first + 1) !== -1) throw new Error("non-unique snippet (" + name + ") in " + path);
    text = text.slice(0, first) + newText + text.slice(first + oldText.length);
  }
  fs.writeFileSync(path, text);
  console.log("patched", path, edits.map((e) => e[0]).join(", "));
}

patch("packages/core/src/store.ts", [
  [
    "session stats types",
    `export interface SessionSummaryQuery {
  /** Scope to one owner; undefined = all sessions (operator view). */
  accountId?: string;
  /** Lowercased substring matched against message bodies store-side. */
  query?: string;
}`,
    `export interface SessionSummaryQuery {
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
}`
  ],
  [
    "store interface",
    `  listSessionSummaries?(query: SessionSummaryQuery): Promise<SessionSummary[]>;`,
    `  listSessionSummaries?(query: SessionSummaryQuery): Promise<SessionSummary[]>;
  /** Row count for a table without loading its rows. Optional. */
  count?(table: string): Promise<number>;
  /**
   * Session and message totals for a scope without projecting
   * summaries. Optional: callers fall back to listSessionSummaries.
   */
  sessionStats?(query?: SessionStatsQuery): Promise<SessionStats>;`
  ],
  [
    "filestore methods",
    `  private async compactLocked(name: string, state: TableState): Promise<number> {`,
    `  async count(table: string): Promise<number> {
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

  private async compactLocked(name: string, state: TableState): Promise<number> {`
  ]
]);

patch("packages/core/src/store_sqlite.ts", [
  [
    "sqlite imports",
    `  type SessionSummary,
  type SessionSummaryQuery,
  type Store
} from "./store.js";`,
    `  type SessionSummary,
  type SessionSummaryQuery,
  type SessionStats,
  type SessionStatsQuery,
  type Store
} from "./store.js";`
  ],
  [
    "sqlite methods",
    `  async remove(table: string, id: string): Promise<boolean> {`,
    `  async count(table: string): Promise<number> {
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

  async remove(table: string, id: string): Promise<boolean> {`
  ]
]);

patch("packages/runtime/src/server.ts", [
  [
    "helper",
    `  const allSessionMeta = async (): Promise<Map<string, SessionMetaRecord>> =>
    new Map((await store.list<SessionMetaRecord>(SESSION_META_TABLE)).map((row) => [row.id, row]));
`,
    `  const allSessionMeta = async (): Promise<Map<string, SessionMetaRecord>> =>
    new Map((await store.list<SessionMetaRecord>(SESSION_META_TABLE)).map((row) => [row.id, row]));

  // Session + message totals for a scope without projecting every
  // summary: the store answers in SQL when it can, else we fall back
  // to summaries. Operator scope = sessions with no owning account.
  const sessionStatsFor = async (
    who: Principal
  ): Promise<{ sessions: number; messages: number }> => {
    if (who.kind === "account") {
      if (store.sessionStats) return store.sessionStats({ accountId: who.account.id });
      const summaries = await agent.listSessionSummaries({ accountId: who.account.id });
      return {
        sessions: summaries.length,
        messages: summaries.reduce((sum, session) => sum + session.messageCount, 0)
      };
    }
    if (store.sessionStats) return store.sessionStats({ accountId: null });
    const summaries = (await agent.listSessionSummaries()).filter((session) => !session.accountId);
    return {
      sessions: summaries.length,
      messages: summaries.reduce((sum, session) => sum + session.messageCount, 0)
    };
  };
`
  ],
  [
    "metrics fetch",
    `        const [sessions, memories, jobs] = await Promise.all([
          agent.listSessionSummaries(),
          store.list("memories"),
          store.list(JOBS)
        ]);`,
    `        const [stats, memoriesCount, jobsCount] = await Promise.all([
          store.sessionStats
            ? store.sessionStats()
            : agent.listSessionSummaries().then((list) => ({
                sessions: list.length,
                messages: 0
              })),
          store.count
            ? store.count("memories")
            : store.list("memories").then((rows) => rows.length),
          store.count ? store.count(JOBS) : store.list(JOBS).then((rows) => rows.length)
        ]);`
  ],
  [
    "metrics output",
    `          sessions: sessions.length,
          memories: memories.length,
          jobs: jobs.length,`,
    `          sessions: stats.sessions,
          memories: memoriesCount,
          jobs: jobsCount,`
  ],
  [
    "session create count",
    `        const ownCount = (
          await agent.listSessionSummaries(
            who.kind === "account" ? { accountId: who.account.id } : {}
          )
        ).length;`,
    `        const ownCount = store.sessionStats
          ? (
              await store.sessionStats(
                who.kind === "account" ? { accountId: who.account.id } : {}
              )
            ).sessions
          : (
              await agent.listSessionSummaries(
                who.kind === "account" ? { accountId: who.account.id } : {}
              )
            ).length;`
  ],
  [
    "usage fetch",
    `        const [summaries, uploads] = await Promise.all([
          agent.listSessionSummaries(
            who.kind === "account" ? { accountId: who.account.id } : {}
          ),
          scopedList<UploadRecord>(who, UPLOADS_TABLE)
        ]);
        const own =
          who.kind === "account"
            ? summaries
            : summaries.filter((session) => !session.accountId);`,
    `        const [stats, uploads] = await Promise.all([
          sessionStatsFor(who),
          scopedList<UploadRecord>(who, UPLOADS_TABLE)
        ]);`
  ],
  [
    "usage output",
    `          sessions: own.length,
          messages: own.reduce((sum, session) => sum + session.messageCount, 0),`,
    `          sessions: stats.sessions,
          messages: stats.messages,`
  ]
]);

patch("CHANGELOG.md", [
  [
    "changelog entry",
    `## Unreleased

### Changed
`,
    `## Unreleased

### Changed
- Performance pass: /v1/metrics, /v1/account/usage and session
  creation use store-level counts and session totals instead of
  projecting every session summary; /v1/metrics no longer loads all
  memories or jobs to count them.
`
  ]
]);
