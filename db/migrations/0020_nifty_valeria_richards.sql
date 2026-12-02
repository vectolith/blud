CREATE TABLE "slack_jobs" (
	"event_id" text PRIMARY KEY NOT NULL,
	"prompt" text NOT NULL,
	"channel" text NOT NULL,
	"thread_ts" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_jobs_status_check" CHECK ("slack_jobs"."status" IN ('queued', 'running', 'done', 'failed')),
	CONSTRAINT "slack_jobs_lease_check" CHECK (("slack_jobs"."status" = 'running' AND "slack_jobs"."lease_token" IS NOT NULL AND "slack_jobs"."lease_expires_at" IS NOT NULL) OR ("slack_jobs"."status" <> 'running' AND "slack_jobs"."lease_token" IS NULL AND "slack_jobs"."lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "slack_jobs_claim_idx" ON "slack_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "slack_jobs_lease_idx" ON "slack_jobs" USING btree ("status","lease_expires_at");