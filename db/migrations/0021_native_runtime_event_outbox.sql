CREATE TABLE IF NOT EXISTS runtime_event_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 event_type text NOT NULL,
 session_id text,
 workspace_id text,
 payload jsonb NOT NULL,
 status text NOT NULL DEFAULT 'pending',
 worker_id text,
 lease_expires_at timestamptz(3),
 retry_at timestamptz(3),
 attempts integer NOT NULL DEFAULT 0,
 last_error text,
 created_at timestamptz(3) NOT NULL DEFAULT now(),
 delivered_at timestamptz(3),
 CONSTRAINT runtime_event_outbox_status_check CHECK(status IN ('pending','processing','delivered','failed')),
 CONSTRAINT runtime_event_outbox_attempts_check CHECK(attempts >= 0)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS runtime_event_outbox_claim_idx ON runtime_event_outbox(status,retry_at,created_at);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS runtime_event_outbox_lease_idx ON runtime_event_outbox(status,lease_expires_at);--> statement-breakpoint
