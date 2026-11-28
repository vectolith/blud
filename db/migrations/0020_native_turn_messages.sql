CREATE TABLE "runtime_turn_messages" (
 "sequence" serial PRIMARY KEY,
 "message_id" uuid DEFAULT gen_random_uuid() NOT NULL,
 "session_id" text NOT NULL,
 "workspace_id" text NOT NULL,
 "role" text NOT NULL,
 "content" text NOT NULL,
 "tool_name" text,
 "tool_call_id" text,\n "tool_calls" jsonb,
 "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
 CONSTRAINT "runtime_turn_messages_role_check" CHECK ("runtime_turn_messages"."role" IN ('user','assistant','tool')),
 CONSTRAINT "runtime_turn_messages_session_fkey" FOREIGN KEY ("session_id") REFERENCES "agent_sessions"("session_id") ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX "runtime_turn_messages_scope_idx" ON "runtime_turn_messages" USING btree ("workspace_id", "session_id", "sequence");
