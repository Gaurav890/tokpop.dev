CREATE TABLE "admission_runs" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"head_oid" text NOT NULL,
	"base_oid" text NOT NULL,
	"subject" jsonb NOT NULL,
	"app" text NOT NULL,
	"provider_id" text NOT NULL,
	"external_id" text NOT NULL,
	"conclusion" text NOT NULL,
	"digest" text NOT NULL,
	"proof" jsonb NOT NULL,
	"evaluated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admission_runs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "admission_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "admission_subjects" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"subject_key" text NOT NULL,
	"subject" jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admission_subjects_tenant_id_repository_generation_subject_key_pk" PRIMARY KEY("tenant_id","repository","generation","subject_key")
);
--> statement-breakpoint
ALTER TABLE "admission_subjects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "admission_targets" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"target" text NOT NULL,
	"start_oid" text NOT NULL,
	"staged_by" text NOT NULL,
	"staged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rule_report" jsonb,
	"rule_checked_at" timestamp with time zone,
	"canary_proof" jsonb,
	CONSTRAINT "admission_targets_tenant_id_repository_generation_pk" PRIMARY KEY("tenant_id","repository","generation")
);
--> statement-breakpoint
ALTER TABLE "admission_targets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "admission_runs" ADD CONSTRAINT "admission_runs_tenant_id_repository_generation_admission_targets_tenant_id_repository_generation_fk" FOREIGN KEY ("tenant_id","repository","generation") REFERENCES "public"."admission_targets"("tenant_id","repository","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admission_subjects" ADD CONSTRAINT "admission_subjects_tenant_id_repository_generation_admission_targets_tenant_id_repository_generation_fk" FOREIGN KEY ("tenant_id","repository","generation") REFERENCES "public"."admission_targets"("tenant_id","repository","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admission_targets" ADD CONSTRAINT "admission_targets_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admission_run_head" ON "admission_runs" USING btree ("tenant_id","repository","generation","head_oid","evaluated_at");--> statement-breakpoint
CREATE INDEX "admission_subject_due" ON "admission_subjects" USING btree ("tenant_id","repository","active","due_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "admission_runs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "admission_subjects" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "admission_targets" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE admission_targets FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE admission_subjects FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE admission_runs FORCE ROW LEVEL SECURITY;
