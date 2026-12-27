CREATE TABLE "artifact_observations" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"artifact_digest" text NOT NULL,
	"facts" jsonb NOT NULL,
	"source_reference" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "artifact_observations_tenant_id_repository_artifact_digest_pk" PRIMARY KEY("tenant_id","repository","artifact_digest")
);
--> statement-breakpoint
ALTER TABLE "artifact_observations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "repository_previews" (
	"tenant_id" text NOT NULL,
	"id" uuid NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"pr" integer NOT NULL,
	"base_oid" text NOT NULL,
	"head_oid" text NOT NULL,
	"actor" text NOT NULL,
	"policy_digest" text NOT NULL,
	"evidence_digest" text NOT NULL,
	"outcome" jsonb NOT NULL,
	"provider_check" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repository_previews_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "repository_previews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "artifact_observations" ADD CONSTRAINT "artifact_observations_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_previews" ADD CONSTRAINT "repository_previews_tenant_id_id_policy_evaluations_tenant_id_id_fk" FOREIGN KEY ("tenant_id","id") REFERENCES "public"."policy_evaluations"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository_previews" ADD CONSTRAINT "repository_previews_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "repository_previews_pr" ON "repository_previews" USING btree ("tenant_id","repository","pr","created_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "artifact_observations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "repository_previews" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));