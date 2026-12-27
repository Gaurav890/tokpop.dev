CREATE TABLE "policy_drafts" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"base_digest" text NOT NULL,
	"rules" jsonb NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_drafts_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "policy_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "policy_evaluations" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"repository" text NOT NULL,
	"state" text NOT NULL,
	"stale_at" timestamp with time zone,
	"rechecked_at" timestamp with time zone,
	CONSTRAINT "policy_evaluations_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "policy_evaluations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "policy_heads" (
	"tenant_id" text NOT NULL,
	"scope" text NOT NULL,
	"rev" integer NOT NULL,
	CONSTRAINT "policy_heads_tenant_id_scope_pk" PRIMARY KEY("tenant_id","scope")
);
--> statement-breakpoint
ALTER TABLE "policy_heads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "policy_rechecks" (
	"tenant_id" text NOT NULL,
	"evaluation" uuid NOT NULL,
	"scope" text NOT NULL,
	"rev" integer NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "policy_rechecks_tenant_id_evaluation_scope_rev_pk" PRIMARY KEY("tenant_id","evaluation","scope","rev")
);
--> statement-breakpoint
ALTER TABLE "policy_rechecks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "policy_versions" (
	"tenant_id" text NOT NULL,
	"scope" text NOT NULL,
	"rev" integer NOT NULL,
	"rules" jsonb NOT NULL,
	"digest" text NOT NULL,
	"parent_digest" text NOT NULL,
	"actor" text NOT NULL,
	"effective_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_versions_tenant_id_scope_rev_pk" PRIMARY KEY("tenant_id","scope","rev")
);
--> statement-breakpoint
ALTER TABLE "policy_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "policy_drafts" ADD CONSTRAINT "policy_drafts_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_evaluations" ADD CONSTRAINT "policy_evaluations_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_heads" ADD CONSTRAINT "policy_heads_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_heads" ADD CONSTRAINT "policy_heads_tenant_id_scope_rev_policy_versions_tenant_id_scope_rev_fk" FOREIGN KEY ("tenant_id","scope","rev") REFERENCES "public"."policy_versions"("tenant_id","scope","rev") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_rechecks" ADD CONSTRAINT "policy_rechecks_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_rechecks" ADD CONSTRAINT "policy_rechecks_tenant_id_evaluation_policy_evaluations_tenant_id_id_fk" FOREIGN KEY ("tenant_id","evaluation") REFERENCES "public"."policy_evaluations"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_rechecks" ADD CONSTRAINT "policy_rechecks_tenant_id_scope_rev_policy_versions_tenant_id_scope_rev_fk" FOREIGN KEY ("tenant_id","scope","rev") REFERENCES "public"."policy_versions"("tenant_id","scope","rev") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_versions" ADD CONSTRAINT "policy_versions_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "policy_evaluations_scope" ON "policy_evaluations" USING btree ("tenant_id","repository","state");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "policy_drafts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "policy_evaluations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "policy_heads" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "policy_rechecks" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "policy_versions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE policy_drafts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE policy_evaluations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE policy_heads FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE policy_rechecks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE policy_versions FORCE ROW LEVEL SECURITY;
