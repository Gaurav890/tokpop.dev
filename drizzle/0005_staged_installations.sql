CREATE TABLE "github_inbox" (
	"tenant_id" text NOT NULL,
	"delivery" uuid NOT NULL,
	"installation" text NOT NULL,
	"generation" integer NOT NULL,
	"event" text NOT NULL,
	"normalized" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_inbox_tenant_id_delivery_pk" PRIMARY KEY("tenant_id","delivery"),
	CONSTRAINT "github_inbox_delivery_unique" UNIQUE("delivery")
);
--> statement-breakpoint
ALTER TABLE "github_inbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "github_outbox" (
	"tenant_id" text NOT NULL,
	"delivery" uuid NOT NULL,
	"generation" integer NOT NULL,
	"lane" text NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_outbox_tenant_id_delivery_pk" PRIMARY KEY("tenant_id","delivery")
);
--> statement-breakpoint
ALTER TABLE "github_outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "install_states" (
	"tenant_id" text NOT NULL,
	"state_hash" text NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"repository" text NOT NULL,
	"target" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "install_states_tenant_id_state_hash_pk" PRIMARY KEY("tenant_id","state_hash")
);
--> statement-breakpoint
ALTER TABLE "install_states" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "installation_routes" (
	"installation" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	CONSTRAINT "installation_routes_tenant_id_installation_unique" UNIQUE("tenant_id","installation")
);
--> statement-breakpoint
CREATE TABLE "app_installations" (
	"tenant_id" text NOT NULL,
	"installation" text NOT NULL,
	"app" text NOT NULL,
	"generation" integer NOT NULL,
	"state" text NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_installations_tenant_id_installation_pk" PRIMARY KEY("tenant_id","installation")
);
--> statement-breakpoint
ALTER TABLE "app_installations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "installed_repositories" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"installation" text NOT NULL,
	"generation" integer NOT NULL,
	"target" text NOT NULL,
	CONSTRAINT "installed_repositories_tenant_id_repository_pk" PRIMARY KEY("tenant_id","repository")
);
--> statement-breakpoint
ALTER TABLE "installed_repositories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "github_inbox" ADD CONSTRAINT "github_inbox_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_inbox" ADD CONSTRAINT "github_inbox_tenant_id_installation_app_installations_tenant_id_installation_fk" FOREIGN KEY ("tenant_id","installation") REFERENCES "public"."app_installations"("tenant_id","installation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_outbox" ADD CONSTRAINT "github_outbox_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_outbox" ADD CONSTRAINT "github_outbox_tenant_id_delivery_github_inbox_tenant_id_delivery_fk" FOREIGN KEY ("tenant_id","delivery") REFERENCES "public"."github_inbox"("tenant_id","delivery") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "install_states" ADD CONSTRAINT "install_states_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "install_states" ADD CONSTRAINT "install_states_tenant_id_user_id_account_generation_memberships_tenant_id_user_id_account_generation_fk" FOREIGN KEY ("tenant_id","user_id","account_generation") REFERENCES "public"."memberships"("tenant_id","user_id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installation_routes" ADD CONSTRAINT "installation_routes_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_installations" ADD CONSTRAINT "app_installations_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_installations" ADD CONSTRAINT "app_installations_tenant_id_installation_installation_routes_tenant_id_installation_fk" FOREIGN KEY ("tenant_id","installation") REFERENCES "public"."installation_routes"("tenant_id","installation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installed_repositories" ADD CONSTRAINT "installed_repositories_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installed_repositories" ADD CONSTRAINT "installed_repositories_tenant_id_installation_app_installations_tenant_id_installation_fk" FOREIGN KEY ("tenant_id","installation") REFERENCES "public"."app_installations"("tenant_id","installation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_outbox_available" ON "github_outbox" USING btree ("lane","available_at");--> statement-breakpoint
CREATE INDEX "installations_state" ON "app_installations" USING btree ("tenant_id","state");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "github_inbox" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "github_outbox" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "install_states" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "app_installations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "installed_repositories" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE github_inbox FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE github_outbox FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE install_states FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE app_installations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE installed_repositories FORCE ROW LEVEL SECURITY;
