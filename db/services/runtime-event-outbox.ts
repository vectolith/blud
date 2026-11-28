import { sql } from "drizzle-orm";
import { db } from "@db";
import type { NativeRuntimeEvent, NativeEventOutboxStore } from "../../runtime/events";

type OutboxRow = {
  id: string;
  event_type: string;
  session_id: string | null;
  workspace_id: string | null;
  payload: unknown;
  created_at: Date;
};

function mapEvent(row: OutboxRow): NativeRuntimeEvent {
  return { id: row.id, type: row.event_type, ...(row.session_id ? { sessionId: row.session_id } : {}), ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}), occurredAt: row.created_at.getTime(), payload: row.payload };
}

/** PostgreSQL outbox store. Claiming is atomic and fenced by worker ID + lease. */
export const postgresNativeEventOutboxStore: NativeEventOutboxStore = {
  async append(event) {
    await db.execute(sql`INSERT INTO runtime_event_outbox (id,event_type,session_id,workspace_id,payload,created_at,status)
      VALUES (${event.id}::uuid,${event.type},${event.sessionId ?? null},${event.workspaceId ?? null},${JSON.stringify(event.payload)}::jsonb,to_timestamp(${event.occurredAt / 1000}), 'pending')`);
  },
  async claim(workerId, limit, leaseMs) {
    if (!workerId.trim() || !Number.isInteger(limit) || limit < 1 || leaseMs < 1) throw new Error("Invalid outbox claim parameters.");
    const result = await db.execute(sql`
      WITH candidates AS (
        SELECT id FROM runtime_event_outbox
        WHERE status='pending' OR (status='processing' AND lease_expires_at <= now())
        ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT ${limit}
      )
      UPDATE runtime_event_outbox e SET status='processing',worker_id=${workerId},
        lease_expires_at=now()+(${leaseMs} * interval '1 millisecond'),attempts=e.attempts+1,last_error=NULL
      FROM candidates c WHERE e.id=c.id RETURNING e.id,e.event_type,e.session_id,e.workspace_id,e.payload,e.created_at
    `);
    return result.rows.map((row) => mapEvent(row as OutboxRow));
  },
  async ack(eventId,workerId) {
    const result=await db.execute(sql`UPDATE runtime_event_outbox SET status='delivered',delivered_at=now(),worker_id=NULL,lease_expires_at=NULL
      WHERE id=${eventId}::uuid AND status='processing' AND worker_id=${workerId} AND lease_expires_at>now()`);
    return result.rowCount>0;
  },
  async retry(eventId,workerId,error) {
    const result=await db.execute(sql`UPDATE runtime_event_outbox SET status=CASE WHEN attempts>=10 THEN 'failed' ELSE 'pending' END,
      last_error=${error.slice(0,4000)},worker_id=NULL,lease_expires_at=NULL
      WHERE id=${eventId}::uuid AND status='processing' AND worker_id=${workerId} AND lease_expires_at>now()`);
    return result.rowCount>0;
  },
};
