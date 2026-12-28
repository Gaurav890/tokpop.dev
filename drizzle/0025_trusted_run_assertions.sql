CREATE TABLE "assertion_checks" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	"tested_oid" text NOT NULL,
	"concluded_at" timestamp with time zone NOT NULL,
	"conclusion" text NOT NULL,
	"suite" text NOT NULL,
	"workflow_run" text,
	CONSTRAINT "assertion_checks_tenant_id_run_id_provider_id_pk" PRIMARY KEY("tenant_id","run_id","provider_id")
);
--> statement-breakpoint
ALTER TABLE "assertion_checks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assertion_registrations" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"target" text NOT NULL,
	"task" text NOT NULL,
	"base_oid" text NOT NULL,
	"config" jsonb NOT NULL,
	"actor" text NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assertion_registration_pk" PRIMARY KEY("tenant_id","repository","generation","target","task")
);
--> statement-breakpoint
ALTER TABLE "assertion_registrations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "run_assertions" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"repository" text NOT NULL,
	"repository_epoch" integer NOT NULL,
	"target" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"anchor_at" timestamp with time zone NOT NULL,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"reason" text DEFAULT 'AWAITING_PROOF' NOT NULL,
	"delivery" jsonb,
	"durability" text DEFAULT 'unknown' NOT NULL,
	"checked_at" timestamp with time zone,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_assertions_tenant_id_run_id_pk" PRIMARY KEY("tenant_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "run_assertions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assertion_checks" ADD CONSTRAINT "assertion_checks_tenant_id_run_id_run_assertions_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."run_assertions"("tenant_id","run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assertion_registrations" ADD CONSTRAINT "assertion_registrations_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_assertions" ADD CONSTRAINT "run_assertions_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assertion_due" ON "run_assertions" USING btree ("tenant_id","repository","due_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "assertion_checks" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "assertion_registrations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "run_assertions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE assertion_registrations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE run_assertions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE assertion_checks FORCE ROW LEVEL SECURITY;
