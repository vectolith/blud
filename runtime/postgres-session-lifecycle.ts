import { and, eq, sql } from "drizzle-orm";
import { agentSessions, db } from "@db";
import type { NativeSession, NativeSessionLifecycle, NativeSessionScope } from "./lifecycle";

export class PostgresSessionLifecycle implements NativeSessionLifecycle {
  async create(input: { id: string; workspaceId: string; principalId: string }): Promise<NativeSession> {
    const rows = await db.insert(agentSessions).values({
      sessionId: input.id,
      workspaceId: input.workspaceId,
      createdByUserId: input.principalId,
      state: "created",
    }).onConflictDoNothing({ target: agentSessions.sessionId }).returning();
    if (rows.length) return this.map(rows[0]);
    const existing = await this.get({ sessionId: input.id, workspaceId: input.workspaceId, principalId: input.principalId });
    if (!existing) throw new Error("Session identifier already exists or is not owned by this principal.");
    return existing;
  }

  async activate(scope: NativeSessionScope): Promise<NativeSession> {
    const rows = await db.update(agentSessions).set({ state: "active", updatedAt: new Date() }).where(and(
      eq(agentSessions.sessionId, scope.sessionId),
      eq(agentSessions.workspaceId, scope.workspaceId),
      eq(agentSessions.createdByUserId, scope.principalId),
      eq(agentSessions.state, "created")
    )).returning();
    if (rows.length) return this.map(rows[0]);
    const existing = await this.get(scope);
    if (!existing || existing.state !== "active") throw new Error("Session cannot be activated.");
    return existing;
  }

  async close(scope: NativeSessionScope): Promise<NativeSession> {
    const rows = await db.update(agentSessions).set({ state: "closed", closedAt: new Date(), updatedAt: new Date() }).where(and(
      eq(agentSessions.sessionId, scope.sessionId),
      eq(agentSessions.workspaceId, scope.workspaceId),
      eq(agentSessions.createdByUserId, scope.principalId),
      sql`${agentSessions.state} IN ('created','active','closing')`
    )).returning();
    if (rows.length) return this.map(rows[0]);
    const existing = await this.get(scope);
    if (!existing) throw new Error("Session not found.");
    return existing;
  }

  async get(scope: NativeSessionScope): Promise<NativeSession | null> {
    const rows = await db.select().from(agentSessions).where(and(
      eq(agentSessions.sessionId, scope.sessionId),
      eq(agentSessions.workspaceId, scope.workspaceId),
      eq(agentSessions.createdByUserId, scope.principalId)
    )).limit(1);
    return rows.length ? this.map(rows[0]) : null;
  }

  private map(row: typeof agentSessions.$inferSelect): NativeSession {
    return { id: row.sessionId, workspaceId: row.workspaceId, principalId: row.createdByUserId, createdAt: row.createdAt, state: row.state };
  }
}
