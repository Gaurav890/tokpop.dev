CREATE TABLE "tenant_closures" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	"purged_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "tenant_closures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "privacy_exports" (
	"tenant_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"membership_epoch" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "privacy_exports_tenant_id_token_hash_pk" PRIMARY KEY("tenant_id","token_hash")
);
--> statement-breakpoint
ALTER TABLE "privacy_exports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "run_withdrawals" (
	"tenant_id" text NOT NULL,
	"device_id" uuid NOT NULL,
	"request_key" text NOT NULL,
	"run_id" uuid NOT NULL,
	"withdrawn_at" timestamp with time zone NOT NULL,
	CONSTRAINT "run_withdrawals_tenant_id_device_id_request_key_pk" PRIMARY KEY("tenant_id","device_id","request_key")
);
--> statement-breakpoint
ALTER TABLE "run_withdrawals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "membership_epoch" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_closures" ADD CONSTRAINT "tenant_closures_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "privacy_exports" ADD CONSTRAINT "privacy_exports_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "tenant_closures" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "privacy_exports" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "run_withdrawals" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));

--> statement-breakpoint
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
UPDATE memberships SET membership_epoch = substr(encode(sha256(convert_to(jsonb_build_array(tenant_id,user_id,account_generation)::text,'UTF8')),'hex'),1,32)::uuid;
--> statement-breakpoint
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenant_closures FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE privacy_exports FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE run_withdrawals FORCE ROW LEVEL SECURITY;
