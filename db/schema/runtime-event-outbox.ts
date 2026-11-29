import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
export const runtimeEventOutbox = pgTable(
  "runtime_event_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventType: text("event_type").notNull(),
    sessionId: text("session_id"),
    workspaceId: text("workspace_id"),
    payload: jsonb("payload").notNull(),
    status: text("status", {
      enum: ["pending", "processing", "delivered", "failed"],
    })
      .notNull()
      .default("pending"),
    workerId: text("worker_id"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      precision: 3,
    }),
    retryAt: timestamp("retry_at", { withTimezone: true, precision: 3 }),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
    deliveredAt: timestamp("delivered_at", {
      withTimezone: true,
      precision: 3,
    }),
  },
  (table) => [
    index("runtime_event_outbox_claim_idx").on(
      table.status,
      table.retryAt,
      table.createdAt
    ),
    index("runtime_event_outbox_lease_idx").on(
      table.status,
      table.leaseExpiresAt
    ),
  ]
);
