import { and, eq } from "drizzle-orm";
import { db, agentSessions } from "@db";
import { postgresRuntimeTaskStore } from "@db/services/runtime-tasks";
export interface EnqueueAgentTurnInput {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly message: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}
/** Validates the persisted session scope before placing an agent turn on the durable queue. */
export async function enqueueNativeAgentTurn(
  input: EnqueueAgentTurnInput
): Promise<string> {
  if (
    !input.sessionId.trim() ||
    !input.workspaceId.trim() ||
    !input.principalId.trim() ||
    !input.message.trim()
  )
    throw new Error("Session, workspace, principal and message are required.");
  const rows = await db
    .select()
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.sessionId, input.sessionId),
        eq(agentSessions.workspaceId, input.workspaceId),
        eq(agentSessions.createdByUserId, input.principalId)
      )
    )
    .limit(1);
  const session = rows[0];
  if (!session) throw new Error("Session not found for caller.");
  if (session.state === "closing" || session.state === "closed")
    throw new Error("Session is not accepting tasks.");
  const taskId = globalThis.crypto.randomUUID();
  const now = new Date();
  await postgresRuntimeTaskStore.enqueue({
    id: taskId,
    sessionId: input.sessionId,
    workspaceId: input.workspaceId,
    status: "queued",
    input: {
      kind: "agent-turn",
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      principalId: input.principalId,
      message: input.message,
      metadata: input.metadata,
    },
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  });
  return taskId;
}
