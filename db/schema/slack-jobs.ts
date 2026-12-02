import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const slackJobs = pgTable(
  "slack_jobs",
  {
    eventId: text("event_id").primaryKey(),
    prompt: text("prompt").notNull(),
    channel: text("channel").notNull(),
    threadTs: text("thread_ts").notNull(),
    kind: text("kind", { enum: ["relay", "turn"] })
      .notNull()
      .default("relay"),
    userId: text("user_id"),
    eventTs: text("event_ts"),
    status: text("status", {
      enum: ["queued", "running", "done", "failed"],
    })
      .notNull()
      .default("queued"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      precision: 3,
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      precision: 3,
    })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "slack_jobs_status_check",
      sql`${table.status} IN ('queued', 'running', 'done', 'failed')`
    ),
    check(
      "slack_jobs_lease_check",
      sql`(${table.status} = 'running' AND ${table.leaseToken} IS NOT NULL AND ${table.leaseExpiresAt} IS NOT NULL) OR (${table.status} <> 'running' AND ${table.leaseToken} IS NULL AND ${table.leaseExpiresAt} IS NULL)`
    ),
    check(
      "slack_jobs_kind_check",
      sql`(${table.kind} = 'relay' AND ${table.userId} IS NULL AND ${table.eventTs} IS NULL) OR (${table.kind} = 'turn' AND ${table.userId} IS NOT NULL AND ${table.eventTs} IS NOT NULL)`
    ),
    index("slack_jobs_claim_idx").on(table.status, table.createdAt),
    index("slack_jobs_lease_idx").on(table.status, table.leaseExpiresAt),
  ]
);
