CREATE TABLE "repository_setup" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"base_oid" text NOT NULL,
	"inventory_digest" text NOT NULL,
	"observation" jsonb NOT NULL,
	"classification" jsonb,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repository_setup_tenant_id_repository_pk" PRIMARY KEY("tenant_id","repository")
);
--> statement-breakpoint
ALTER TABLE "repository_setup" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "repository_setup" ADD CONSTRAINT "repository_setup_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "repository_setup" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));