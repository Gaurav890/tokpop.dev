ALTER TABLE "assertion_checks" ADD COLUMN "workflow_attempt" integer;--> statement-breakpoint
ALTER TABLE "run_assertions" ADD COLUMN "proof_version" integer DEFAULT 1 NOT NULL;