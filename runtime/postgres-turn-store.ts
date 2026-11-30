import { and, asc, eq } from "drizzle-orm";
import { db, agentSessions, runtimeTurnMessages } from "@db";
import type {
  NativeModelToolCall,
  NativeTurnMessage,
  NativeTurnStore,
} from "./turn-orchestrator";

type Row = typeof runtimeTurnMessages.$inferSelect;

function map(row: Row): NativeTurnMessage {
  if (row.role === "tool") {
    return {
      role: "tool",
      content: row.content,
      id: row.toolCallId ?? row.messageId,
      toolName: row.toolName ?? "unknown",
      createdAt: row.createdAt.getTime(),
    };
  }
  if (row.role === "assistant") {
    return {
      role: "assistant",
      content: row.content,
      id: row.messageId,
      createdAt: row.createdAt.getTime(),
      ...(Array.isArray(row.toolCalls)
        ? { toolCalls: row.toolCalls as ReadonlyArray<NativeModelToolCall> }
        : {}),
    };
  }
  return {
    role: "user",
    content: row.content,
    id: row.messageId,
    createdAt: row.createdAt.getTime(),
  };
}

export class PostgresNativeTurnStore implements NativeTurnStore {
  async read(
    sessionId: string,
    workspaceId: string,
    principalId: string,
  ): Promise<ReadonlyArray<NativeTurnMessage>> {
    const owner = await db
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.sessionId, sessionId),
          eq(agentSessions.workspaceId, workspaceId),
          eq(agentSessions.createdByUserId, principalId),
        ),
      )
      .limit(1);
    if (!owner.length) throw new Error("Session not found for principal in workspace.");

    const rows = await db
      .select()
      .from(runtimeTurnMessages)
      .where(
        and(
          eq(runtimeTurnMessages.sessionId, sessionId),
          eq(runtimeTurnMessages.workspaceId, workspaceId),
        ),
      )
      .orderBy(asc(runtimeTurnMessages.sequence));
    return rows.map(map);
  }

  async append(
    sessionId: string,
    workspaceId: string,
    principalId: string,
    message: NativeTurnMessage,
  ): Promise<void> {
    const owner = await db
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.sessionId, sessionId),
          eq(agentSessions.workspaceId, workspaceId),
          eq(agentSessions.createdByUserId, principalId),
        ),
      )
      .limit(1);
    if (!owner.length) throw new Error("Session not found for principal in workspace.");

    const tool = message.role === "tool";
    const calls =
      message.role === "assistant" && message.toolCalls
        ? message.toolCalls
        : null;
    await db.insert(runtimeTurnMessages).values({
      ...(tool ? {} : { messageId: message.id }),
      sessionId,
      workspaceId,
      role: message.role,
      content: message.content,
      toolName: tool ? message.toolName : null,
      toolCallId: tool ? message.id : null,
      toolCalls: calls,
    });
  }
}
