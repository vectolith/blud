ALTER TABLE "slack_jobs" ADD COLUMN "kind" text DEFAULT 'relay' NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_jobs" ADD COLUMN "user_id" text;--> statement-breakpoint
ALTER TABLE "slack_jobs" ADD COLUMN "event_ts" text;--> statement-breakpoint
ALTER TABLE "slack_jobs" ADD CONSTRAINT "slack_jobs_kind_check" CHECK (("slack_jobs"."kind" = 'relay' AND "slack_jobs"."user_id" IS NULL AND "slack_jobs"."event_ts" IS NULL) OR ("slack_jobs"."kind" = 'turn' AND "slack_jobs"."user_id" IS NOT NULL AND "slack_jobs"."event_ts" IS NOT NULL));