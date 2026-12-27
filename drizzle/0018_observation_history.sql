CREATE TABLE "artifact_observation_history" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"digest" text NOT NULL,
	"report" jsonb NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_observation_history_tenant_id_digest_pk" PRIMARY KEY("tenant_id","digest")
);
--> statement-breakpoint
ALTER TABLE "artifact_observation_history" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "artifact_observation_history" ADD CONSTRAINT "artifact_observation_history_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_context" ON "artifact_observation_history" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));