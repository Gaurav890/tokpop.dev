CREATE TABLE "billing_accounts" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"customer_id" text,
	"subscription_id" text,
	"reservation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"session_id" text,
	"plan" text NOT NULL,
	"interval" text NOT NULL,
	"price_id" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"period_end" timestamp with time zone,
	"unpaid_since" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"reconciled_at" timestamp with time zone,
	"revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "billing_accounts_customer_id_unique" UNIQUE("customer_id"),
	CONSTRAINT "billing_accounts_subscription_id_unique" UNIQUE("subscription_id"),
	CONSTRAINT "billing_accounts_session_id_unique" UNIQUE("session_id")
);
--> statement-breakpoint
ALTER TABLE "billing_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "billing_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"customer_id" text,
	"charge_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "billing_notices" (
	"tenant_id" text NOT NULL,
	"notice_key" text NOT NULL,
	"kind" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"dismissed_at" timestamp with time zone,
	CONSTRAINT "billing_notices_tenant_id_notice_key_pk" PRIMARY KEY("tenant_id","notice_key")
);
--> statement-breakpoint
ALTER TABLE "billing_notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "billing_receipts" (
	"tenant_id" text NOT NULL,
	"invoice_id" text NOT NULL,
	"currency" text NOT NULL,
	"paid_minor" integer NOT NULL,
	"refunded_minor" integer NOT NULL,
	"disputed" boolean NOT NULL,
	"status" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	CONSTRAINT "billing_receipts_tenant_id_invoice_id_pk" PRIMARY KEY("tenant_id","invoice_id"),
	CONSTRAINT "billing_receipts_invoice_id_unique" UNIQUE("invoice_id")
);
--> statement-breakpoint
ALTER TABLE "billing_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "billing_routes" (
	"customer_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	CONSTRAINT "billing_routes_tenant_id_unique" UNIQUE("tenant_id")
);
--> statement-breakpoint
CREATE TABLE "protected_slots" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"installation" text NOT NULL,
	"target" text NOT NULL,
	"generation" integer NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "protected_slots_tenant_id_repository_pk" PRIMARY KEY("tenant_id","repository")
);
--> statement-breakpoint
ALTER TABLE "protected_slots" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_notices" ADD CONSTRAINT "billing_notices_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_receipts" ADD CONSTRAINT "billing_receipts_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_routes" ADD CONSTRAINT "billing_routes_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "protected_slots" ADD CONSTRAINT "protected_slots_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "billing_accounts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "billing_notices" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "billing_receipts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "protected_slots" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE billing_accounts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE billing_receipts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE billing_notices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE protected_slots FORCE ROW LEVEL SECURITY;
