CREATE TABLE "policy_draft_simulations" (
	"tenant_id" text NOT NULL,
	"draft" uuid NOT NULL,
	"actor" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"base_digest" text NOT NULL,
	"result" jsonb NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_draft_simulations_tenant_id_draft_actor_account_generation_pk" PRIMARY KEY("tenant_id","draft","actor","account_generation")
);
--> statement-breakpoint
ALTER TABLE "policy_draft_simulations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "artifact_observations" ADD COLUMN "generation" integer;--> statement-breakpoint
ALTER TABLE "artifact_observations" ADD COLUMN "policy_digest" text;--> statement-breakpoint
ALTER TABLE "artifact_observations" ADD COLUMN "observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "policy_draft_simulations" ADD CONSTRAINT "policy_draft_simulations_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_draft_simulations" ADD CONSTRAINT "policy_draft_simulations_tenant_id_draft_policy_drafts_tenant_id_id_fk" FOREIGN KEY ("tenant_id","draft") REFERENCES "public"."policy_drafts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "policy_draft_simulations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));