CREATE TABLE "transfer_withdrawals" (
	"tenant_id" text NOT NULL,
	"id" uuid NOT NULL,
	"link" uuid NOT NULL,
	"secret_hash" text NOT NULL,
	CONSTRAINT "transfer_withdrawals_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "transfer_withdrawals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "charge_adjustments" (
	"tenant_id" text NOT NULL,
	"credit_window" text NOT NULL,
	"revision" integer NOT NULL,
	"source_window" text NOT NULL,
	CONSTRAINT "charge_adjustments_tenant_id_credit_window_revision_source_window_pk" PRIMARY KEY("tenant_id","credit_window","revision","source_window")
);
--> statement-breakpoint
ALTER TABLE "charge_adjustments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "charge_adjustments" ADD CONSTRAINT "charge_adjustments_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "transfer_withdrawals" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "charge_adjustments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE transfer_withdrawals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE charge_adjustments FORCE ROW LEVEL SECURITY;
