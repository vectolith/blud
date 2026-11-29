import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const runtimeTasks = pgTable(
  "runtime_tasks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sessionId: text("session_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    status: text("status", {
      enum: ["queued", "running", "completed", "failed", "cancelled"],
    })
      .notNull()
      .default("queued"),
    input: jsonb("input").notNull(),
    output: jsonb("output"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    workerId: text("worker_id"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      precision: 3,
    }),
    retryAt: timestamp("retry_at", { withTimezone: true, precision: 3 }),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "runtime_tasks_status_check",
      sql`${table.status} IN ('queued', 'running', 'completed', 'failed', 'cancelled')`
    ),
    index("runtime_tasks_claim_idx").on(
      table.status,
      table.retryAt,
      table.createdAt
    ),
    index("runtime_tasks_lease_idx").on(table.status, table.leaseExpiresAt),
    index("runtime_tasks_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt
    ),
  ]
);
