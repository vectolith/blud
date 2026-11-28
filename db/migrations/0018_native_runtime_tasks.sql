CREATE TABLE "runtime_tasks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "session_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "input" jsonb NOT NULL,
  "output" jsonb,
  "error" text,
  "attempts" integer DEFAULT 0 NOT NULL,
  "worker_id" text,
  "lease_token" uuid,
  "lease_expires_at" timestamp(3) with time zone,
  "retry_at" timestamp(3) with time zone,
  "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "runtime_tasks_status_check" CHECK ("runtime_tasks"."status" IN ('queued', 'running', 'completed', 'failed', 'cancelled'))
);--> statement-breakpoint
CREATE INDEX "runtime_tasks_claim_idx" ON "runtime_tasks" USING btree ("status", "retry_at", "created_at");--> statement-breakpoint
CREATE INDEX "runtime_tasks_lease_idx" ON "runtime_tasks" USING btree ("status", "lease_expires_at");--> statement-breakpoint
CREATE INDEX "runtime_tasks_session_idx" ON "runtime_tasks" USING btree ("workspace_id", "session_id", "created_at");
