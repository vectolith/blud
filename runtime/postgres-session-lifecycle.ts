import { and, eq, sql } from "drizzle-orm";
import { agentSessions, db } from "@db";
import type { NativeSession, NativeSessionLifecycle } from "./lifecycle";
export class PostgresSessionLifecycle implements NativeSessionLifecycle {
  async create(input: {
    id: string;
    workspaceId: string;
    principalId: string;
  }): Promise<NativeSession> {
    const rows = await db
      .insert(agentSessions)
      .values({
        sessionId: input.id,
        workspaceId: input.workspaceId,
        createdByUserId: input.principalId,
        state: "created",
      })
      .onConflictDoNothing({ target: agentSessions.sessionId })
      .returning();
    if (rows.length) return this.map(rows[0]);
    const existing = await this.get(input.id);
    if (
      !existing ||
      existing.workspaceId !== input.workspaceId ||
      existing.principalId !== input.principalId
    )
      throw new Error(
        "Session identifier already exists with different ownership."
      );
    return existing;
  }
  async activate(sessionId: string): Promise<NativeSession> {
    const rows = await db
      .update(agentSessions)
      .set({ state: "active", updatedAt: new Date() })
      .where(
        and(
          eq(agentSessions.sessionId, sessionId),
          eq(agentSessions.state, "created")
        )
      )
      .returning();
    if (rows.length) return this.map(rows[0]);
    const existing = await this.get(sessionId);
    if (!existing || existing.state !== "active")
      throw new Error("Session cannot be activated.");
    return existing;
  }
  async close(sessionId: string): Promise<NativeSession> {
    const rows = await db
      .update(agentSessions)
      .set({ state: "closed", closedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(agentSessions.sessionId, sessionId),
          sql`${agentSessions.state} IN ('created','active','closing')`
        )
      )
      .returning();
    if (rows.length) return this.map(rows[0]);
    const existing = await this.get(sessionId);
    if (!existing) throw new Error("Session not found.");
    return existing;
  }
  async get(sessionId: string): Promise<NativeSession | null> {
    const rows = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.sessionId, sessionId))
      .limit(1);
    return rows.length ? this.map(rows[0]) : null;
  }
  private map(row: typeof agentSessions.$inferSelect): NativeSession {
    return {
      id: row.sessionId,
      workspaceId: row.workspaceId,
      principalId: row.createdByUserId,
      createdAt: row.createdAt,
      state: row.state,
    };
  }
}
