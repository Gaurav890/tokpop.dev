CREATE TABLE "meter_transfers" (
	"tenant_id" text NOT NULL,
	"id" uuid NOT NULL,
	"actor" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"link" uuid NOT NULL,
	"repository" text NOT NULL,
	"secret_hash" text NOT NULL,
	"plan" jsonb NOT NULL,
	"approved_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"revoked_at" timestamp with time zone,
	"earliest" timestamp with time zone NOT NULL,
	CONSTRAINT "meter_transfers_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "meter_transfers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "meter_transfers" ADD CONSTRAINT "meter_transfers_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_transfers" ADD CONSTRAINT "meter_transfers_tenant_id_actor_account_generation_memberships_tenant_id_user_id_account_generation_fk" FOREIGN KEY ("tenant_id","actor","account_generation") REFERENCES "public"."memberships"("tenant_id","user_id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_transfers" ADD CONSTRAINT "meter_transfers_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "meter_transfers" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));