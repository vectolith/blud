import { sql } from "drizzle-orm";
import { db } from "@db";
import type {
  RuntimeTask,
  RuntimeTaskLease,
  RuntimeTaskStore,
} from "../../runtime/types";

type TaskRow = {
  id: string;
  session_id: string;
  workspace_id: string;
  status: RuntimeTask["status"];
  input: unknown;
  output: unknown;
  error: string | null;
  attempts: number;
  created_at: Date;
  updated_at: Date;
};

function mapTask(row: TaskRow): RuntimeTask {
  return {
    id: row.id,
    sessionId: row.session_id,
    workspaceId: row.workspace_id,
    status: row.status,
    input: row.input,
    ...(row.output === null ? {} : { output: row.output }),
    ...(row.error === null ? {} : { error: row.error }),
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** PostgreSQL implementation of the durable task store. Claims use SKIP LOCKED. */
export const postgresRuntimeTaskStore: RuntimeTaskStore = {
  async enqueue(task) {
    await db.execute(sql`
      INSERT INTO runtime_tasks
        (id, session_id, workspace_id, status, input, output, error, attempts, created_at, updated_at)
      VALUES
        (${task.id}::uuid, ${task.sessionId}, ${task.workspaceId}, 'queued',
         ${JSON.stringify(task.input)}::jsonb, ${task.output === undefined ? null : JSON.stringify(task.output)}::jsonb,
         ${task.error ?? null}, ${task.attempts}, ${task.createdAt}, ${task.updatedAt})
    `);
  },

  async claim(workerId, leaseMs) {
    const result = await db.execute(sql`
      WITH candidate AS (
        SELECT id FROM runtime_tasks
        WHERE (status = 'queued' AND (retry_at IS NULL OR retry_at <= now()))
           OR (status = 'running' AND lease_expires_at <= now())
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE runtime_tasks AS task
      SET status = 'running', worker_id = ${workerId},
          lease_token = gen_random_uuid(),
          lease_expires_at = now() + (${leaseMs} * interval '1 millisecond'),
          retry_at = NULL, attempts = task.attempts + 1,
          updated_at = now()
      FROM candidate
      WHERE task.id = candidate.id
      RETURNING task.*, task.lease_token, task.lease_expires_at
    `);
    const row = result.rows[0] as
      | (TaskRow & { lease_token: string; lease_expires_at: Date })
      | undefined;
    if (!row) return null;
    return {
      task: mapTask(row),
      leaseToken: row.lease_token,
      expiresAt: row.lease_expires_at,
    } satisfies RuntimeTaskLease;
  },

  async heartbeat(taskId, leaseToken, leaseMs) {
    const result = await db.execute(sql`
      UPDATE runtime_tasks SET lease_expires_at = now() + (${leaseMs} * interval '1 millisecond'),
        updated_at = now()
      WHERE id = ${taskId}::uuid AND status = 'running' AND lease_token = ${leaseToken}::uuid AND lease_expires_at > now()
    `);
    return result.rowCount > 0;
  },

  async complete(taskId, leaseToken, output) {
    const result = await db.execute(sql`
      UPDATE runtime_tasks SET status = 'completed', output = ${JSON.stringify(output)}::jsonb,
        error = NULL, lease_token = NULL, lease_expires_at = NULL, worker_id = NULL, updated_at = now()
      WHERE id = ${taskId}::uuid AND status = 'running' AND lease_token = ${leaseToken}::uuid AND lease_expires_at > now()
    `);
    return result.rowCount > 0;
  },

  async fail(taskId, leaseToken, error, retryable, retryDelayMs = 5_000) {
    const result = await db.execute(sql`
      UPDATE runtime_tasks SET status = ${retryable ? "queued" : "failed"},
        error = ${error}, retry_at = ${retryable ? sql`now() + (${retryDelayMs} * interval '1 millisecond')` : sql`NULL`},
        lease_token = NULL, lease_expires_at = NULL, worker_id = NULL, updated_at = now()
      WHERE id = ${taskId}::uuid AND status = 'running' AND lease_token = ${leaseToken}::uuid AND lease_expires_at > now()
    `);
    return result.rowCount > 0;
  },

  async cancel(taskId) {
    const result = await db.execute(sql`
      UPDATE runtime_tasks SET status = 'cancelled', lease_token = NULL,
        lease_expires_at = NULL, worker_id = NULL, updated_at = now()
      WHERE id = ${taskId}::uuid AND status IN ('queued', 'running')
    `);
    return result.rowCount > 0;
  },
};
