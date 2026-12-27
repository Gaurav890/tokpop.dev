CREATE TABLE "decision_bindings" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"decision" text NOT NULL,
	"repository" text NOT NULL,
	"pr" integer NOT NULL,
	"head_oid" text NOT NULL,
	"importer" text NOT NULL,
	"task" text NOT NULL,
	"state" text NOT NULL,
	"recheck_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decision_bindings_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "decision_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "decision_challenges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repo_name" text NOT NULL,
	"device_hash" text NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_tenant" text,
	"exchanged" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "decision_links" (
	"tenant_id" text NOT NULL,
	"id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"token_hash" text NOT NULL,
	"writable" boolean NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "decision_links_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "decision_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "decision_rate_windows" (
	"key" text PRIMARY KEY NOT NULL,
	"minute" integer NOT NULL,
	"used" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "decision_requests" (
	"tenant_id" text NOT NULL,
	"actor" text NOT NULL,
	"route" text NOT NULL,
	"key" text NOT NULL,
	"digest" text NOT NULL,
	"response" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "decision_requests_tenant_id_actor_route_key_pk" PRIMARY KEY("tenant_id","actor","route","key")
);
--> statement-breakpoint
ALTER TABLE "decision_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "decision_records" (
	"tenant_id" text NOT NULL,
	"decision" text NOT NULL,
	"repository" text NOT NULL,
	"actor" text NOT NULL,
	"input" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decision_records_tenant_id_decision_pk" PRIMARY KEY("tenant_id","decision")
);
--> statement-breakpoint
ALTER TABLE "decision_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "decision_bindings" ADD CONSTRAINT "decision_bindings_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_bindings" ADD CONSTRAINT "decision_bindings_tenant_id_decision_decision_records_tenant_id_decision_fk" FOREIGN KEY ("tenant_id","decision") REFERENCES "public"."decision_records"("tenant_id","decision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_links" ADD CONSTRAINT "decision_links_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_links" ADD CONSTRAINT "decision_links_tenant_id_user_id_account_generation_memberships_tenant_id_user_id_account_generation_fk" FOREIGN KEY ("tenant_id","user_id","account_generation") REFERENCES "public"."memberships"("tenant_id","user_id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_requests" ADD CONSTRAINT "decision_requests_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_records" ADD CONSTRAINT "decision_records_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "decision_binding_queue" ON "decision_bindings" USING btree ("state","recheck_at");--> statement-breakpoint
CREATE INDEX "decision_challenge_expiry" ON "decision_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "decision_rate_expiry" ON "decision_rate_windows" USING btree ("minute");--> statement-breakpoint
CREATE INDEX "decision_request_expiry" ON "decision_requests" USING btree ("expires_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "decision_bindings" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "decision_links" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "decision_requests" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "decision_records" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));