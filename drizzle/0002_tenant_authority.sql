CREATE TABLE "audit_events" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"action" text NOT NULL,
	"resource_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "audit_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "tenant_grants" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"audience" text NOT NULL,
	"repository" text NOT NULL,
	"installation_generation" integer NOT NULL,
	"capability" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "tenant_grants_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "decision_grant_scope" CHECK (audience = 'decision-client' and repository <> '' and capability in ('decisions:read','decisions:create','decisions:bind'))
);
--> statement-breakpoint
ALTER TABLE "tenant_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "memberships" (
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"role" text NOT NULL,
	CONSTRAINT "memberships_tenant_id_user_id_account_generation_pk" PRIMARY KEY("tenant_id","user_id","account_generation"),
	CONSTRAINT "membership_role" CHECK (role in ('owner','editor','reviewer','member','viewer','billing'))
);
--> statement-breakpoint
ALTER TABLE "memberships" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organizations" (
	"tenant_id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "personal_consents" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"state" text NOT NULL,
	"code_challenge" text NOT NULL,
	"scopes" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repository_access" (
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"repository" text NOT NULL,
	"installation_generation" integer NOT NULL,
	"access_level" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "repository_access_pk" PRIMARY KEY("tenant_id","user_id","account_generation","repository"),
	CONSTRAINT "repository_access_level" CHECK (access_level in ('read','write') and installation_generation > 0)
);
--> statement-breakpoint
ALTER TABLE "repository_access" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "oauth_codes" ADD COLUMN "account_generation" uuid;--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD COLUMN "account_generation" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "account_generation" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "settings_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_identity_generation" UNIQUE("id","account_generation");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_grants" ADD CONSTRAINT "grant_member_generation" FOREIGN KEY ("tenant_id","user_id","account_generation") REFERENCES "public"."memberships"("tenant_id","user_id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "member_account_generation" FOREIGN KEY ("user_id","account_generation") REFERENCES "public"."users"("id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_consents" ADD CONSTRAINT "consent_account_generation" FOREIGN KEY ("user_id","account_generation") REFERENCES "public"."users"("id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_access" ADD CONSTRAINT "repository_access_member" FOREIGN KEY ("tenant_id","user_id","account_generation") REFERENCES "public"."memberships"("tenant_id","user_id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_tenant_time" ON "audit_events" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "tenant_grants_lookup" ON "tenant_grants" USING btree ("tenant_id","token_hash");--> statement-breakpoint
CREATE INDEX "memberships_by_account" ON "memberships" USING btree ("user_id","account_generation");--> statement-breakpoint
CREATE INDEX "personal_consents_expiry" ON "personal_consents" USING btree ("expires_at");--> statement-breakpoint

CREATE POLICY "read_tenant_events" ON "audit_events" AS PERMISSIVE FOR SELECT TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "append_tenant_event" ON "audit_events" AS PERMISSIVE FOR INSERT TO public WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "tenant_grants" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "memberships" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "own_memberships" ON "memberships" AS PERMISSIVE FOR SELECT TO public USING (user_id = current_setting('tokpop.account', true));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "organizations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "repository_access" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
UPDATE users SET account_generation = '00000000-0000-0000-0000-000000000001';
--> statement-breakpoint
UPDATE oauth_codes c SET account_generation = u.account_generation FROM users u WHERE u.id = c.user_id;
--> statement-breakpoint
UPDATE oauth_tokens t SET account_generation = u.account_generation FROM users u WHERE u.id = t.user_id;
--> statement-breakpoint
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE repository_access FORCE ROW LEVEL SECURITY;
