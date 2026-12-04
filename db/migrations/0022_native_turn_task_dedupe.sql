CREATE UNIQUE INDEX IF NOT EXISTS "runtime_turn_messages_task_dedupe_idx"
ON "runtime_turn_messages" USING btree ("workspace_id", "session_id", "message_id")
WHERE "role" = 'user';
