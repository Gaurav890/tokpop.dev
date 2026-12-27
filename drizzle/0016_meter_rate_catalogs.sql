CREATE TABLE "meter_rate_catalogs" (
	"tenant_id" text NOT NULL,
	"revision" text NOT NULL,
	"digest" text NOT NULL,
	"catalog" jsonb NOT NULL,
	"approved_by" text NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "meter_rate_catalogs_tenant_id_revision_pk" PRIMARY KEY("tenant_id","revision")
);
--> statement-breakpoint
ALTER TABLE "meter_rate_catalogs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "meter_rate_catalogs" ADD CONSTRAINT "meter_rate_catalogs_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "meter_rate_catalogs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));