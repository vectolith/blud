import { and, eq } from "drizzle-orm";
import { db, agentSessions, runtimeTasks } from "@db";
import { postgresRuntimeTaskStore } from "./runtime-tasks";
/** Workspace/principal-scoped cancellation entrypoint; callers must not use the raw store directly. */
export async function cancelNativeAgentTask(input: {
  readonly taskId: string;
  readonly workspaceId: string;
  readonly principalId: string;
}): Promise<boolean> {
  const rows = await db
    .select({ taskId: runtimeTasks.id, status: runtimeTasks.status })
    .from(runtimeTasks)
    .innerJoin(
      agentSessions,
      and(
        eq(agentSessions.sessionId, runtimeTasks.sessionId),
        eq(agentSessions.workspaceId, runtimeTasks.workspaceId)
      )
    )
    .where(
      and(
        eq(runtimeTasks.id, input.taskId),
        eq(runtimeTasks.workspaceId, input.workspaceId),
        eq(agentSessions.createdByUserId, input.principalId)
      )
    )
    .limit(1);
  if (!rows.length) return false;
  if (rows[0].status !== "queued" && rows[0].status !== "running") return false;
  return postgresRuntimeTaskStore.cancel(input.taskId);
}
