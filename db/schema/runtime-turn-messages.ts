import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { agentSessions } from "./sessions";
export const runtimeTurnMessages = pgTable(
  "runtime_turn_messages",
  {
    sequence: serial("sequence").primaryKey(),
    messageId: uuid("message_id").notNull().defaultRandom(),
    sessionId: text("session_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    toolName: text("tool_name"),
    toolCallId: text("tool_call_id"),
    toolCalls: jsonb("tool_calls"),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "runtime_turn_messages_role_check",
      sql`${table.role} IN ('user','assistant','tool')`
    ),
    foreignKey({
      name: "runtime_turn_messages_session_fkey",
      columns: [table.sessionId],
      foreignColumns: [agentSessions.sessionId],
    }).onDelete("cascade"),
    index("runtime_turn_messages_scope_idx").on(
      table.workspaceId,
      table.sessionId,
      table.sequence
    ),
  ]
);
