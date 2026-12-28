ALTER TABLE "billing_events" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_events" ADD COLUMN "retry_at" timestamp with time zone;