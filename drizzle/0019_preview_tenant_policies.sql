DROP POLICY "tenant_context" ON "artifact_observation_history";--> statement-breakpoint
CREATE POLICY "append_observation" ON "artifact_observation_history" AS PERMISSIVE FOR INSERT TO public WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "artifact_observation_history" AS PERMISSIVE FOR SELECT TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE artifact_observation_history FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE artifact_observations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE repository_previews FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE repository_setup FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE review_cases FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE policy_draft_simulations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE meter_rate_catalogs FORCE ROW LEVEL SECURITY;
