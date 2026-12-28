CREATE TABLE "charge_bindings" (
	"tenant_id" text NOT NULL,
	"digest" text NOT NULL,
	"account_scope" text NOT NULL,
	"scope_hash" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt" integer,
	"component" text NOT NULL,
	"entire_component" boolean NOT NULL,
	CONSTRAINT "charge_bindings_tenant_id_digest_pk" PRIMARY KEY("tenant_id","digest")
);
--> statement-breakpoint
ALTER TABLE "charge_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "charge_scope_claims" (
	"tenant_id" text NOT NULL,
	"digest" text NOT NULL,
	"account_scope" text NOT NULL,
	"scope_hash" text NOT NULL,
	"kind" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "charge_scope_claims_tenant_id_digest_pk" PRIMARY KEY("tenant_id","digest")
);
--> statement-breakpoint
ALTER TABLE "charge_scope_claims" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "charge_line_sources" (
	"tenant_id" text NOT NULL,
	"source_line" text NOT NULL,
	"window_id" text NOT NULL,
	CONSTRAINT "charge_line_sources_tenant_id_source_line_pk" PRIMARY KEY("tenant_id","source_line")
);
--> statement-breakpoint
ALTER TABLE "charge_line_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "charge_windows" (
	"tenant_id" text NOT NULL,
	"window_id" text NOT NULL,
	"revision" integer NOT NULL,
	"account_scope" text NOT NULL,
	"provider" text NOT NULL,
	"currency" text NOT NULL,
	"basis" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"digest" text NOT NULL,
	"settled" boolean NOT NULL,
	"sealed" text NOT NULL,
	CONSTRAINT "charge_windows_tenant_id_window_id_revision_pk" PRIMARY KEY("tenant_id","window_id","revision")
);
--> statement-breakpoint
ALTER TABLE "charge_windows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "charge_bindings" ADD CONSTRAINT "charge_bindings_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charge_bindings" ADD CONSTRAINT "charge_bindings_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charge_scope_claims" ADD CONSTRAINT "charge_scope_claims_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charge_line_sources" ADD CONSTRAINT "charge_line_sources_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charge_windows" ADD CONSTRAINT "charge_windows_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "charge_bindings" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "charge_scope_claims" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "charge_line_sources" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "charge_windows" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE charge_bindings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE charge_scope_claims FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE charge_line_sources FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE charge_windows FORCE ROW LEVEL SECURITY;
