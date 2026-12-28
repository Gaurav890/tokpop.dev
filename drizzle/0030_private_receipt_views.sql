CREATE TABLE "cohort_starts" (
	"tenant_id" text NOT NULL,
	"cohort_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	CONSTRAINT "cohort_starts_tenant_id_cohort_id_run_id_pk" PRIMARY KEY("tenant_id","cohort_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "cohort_starts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "cost_cohorts" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"repository" text NOT NULL,
	"repository_epoch" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"digest" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"enrolled" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "cost_cohorts_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "cost_cohorts_tenant_id_repository_digest_unique" UNIQUE("tenant_id","repository","digest")
);
--> statement-breakpoint
ALTER TABLE "cost_cohorts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "receipt_cost_grants" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"membership_epoch" uuid NOT NULL,
	"installation" text NOT NULL,
	"repository_epoch" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "receipt_cost_grants_tenant_id_repository_user_id_pk" PRIMARY KEY("tenant_id","repository","user_id")
);
--> statement-breakpoint
ALTER TABLE "receipt_cost_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cohort_starts" ADD CONSTRAINT "cohort_starts_tenant_id_cohort_id_cost_cohorts_tenant_id_id_fk" FOREIGN KEY ("tenant_id","cohort_id") REFERENCES "public"."cost_cohorts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cohort_starts" ADD CONSTRAINT "cohort_starts_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_cohorts" ADD CONSTRAINT "cost_cohorts_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_cost_grants" ADD CONSTRAINT "receipt_cost_grants_tenant_id_user_id_account_generation_repository_repository_access_tenant_id_user_id_account_generation_repository_fk" FOREIGN KEY ("tenant_id","user_id","account_generation","repository") REFERENCES "public"."repository_access"("tenant_id","user_id","account_generation","repository") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cost_cohort_start_window" ON "cost_cohorts" USING btree ("tenant_id","repository","starts_at","ends_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "cohort_starts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "cost_cohorts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "receipt_cost_grants" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE receipt_cost_grants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE cost_cohorts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE cohort_starts FORCE ROW LEVEL SECURITY;
