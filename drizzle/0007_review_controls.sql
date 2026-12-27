ALTER TABLE "evidence_approvals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "evidence_releases" ADD COLUMN "withdrawal_reason" text;--> statement-breakpoint
ALTER TABLE "policy_evaluations" ADD COLUMN "observed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "policy_evaluations" ADD COLUMN "simulation_input" jsonb;--> statement-breakpoint
CREATE POLICY "read_reviews" ON "evidence_approvals" AS PERMISSIVE FOR SELECT TO public USING (true);--> statement-breakpoint
CREATE POLICY "independent_review" ON "evidence_approvals" AS PERMISSIVE FOR INSERT TO public WITH CHECK (principal = session_user AND EXISTS (SELECT 1 FROM evidence_snapshots s WHERE s.digest = evidence_approvals.digest AND s.producer <> session_user));
--> statement-breakpoint
ALTER TABLE evidence_approvals FORCE ROW LEVEL SECURITY;
