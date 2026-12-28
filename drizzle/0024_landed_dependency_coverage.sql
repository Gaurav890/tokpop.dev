CREATE TABLE "coverage_baselines" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"minutes" integer NOT NULL,
	"sample_count" integer NOT NULL,
	"actor" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coverage_baselines_tenant_id_repository_generation_pk" PRIMARY KEY("tenant_id","repository","generation")
);
--> statement-breakpoint
ALTER TABLE "coverage_baselines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coverage_proposals" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"pr" integer NOT NULL,
	"importer" text NOT NULL,
	"name" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"failed_at" timestamp with time zone,
	"fixed_at" timestamp with time zone,
	CONSTRAINT "coverage_proposals_tenant_id_repository_generation_pr_importer_name_pk" PRIMARY KEY("tenant_id","repository","generation","pr","importer","name")
);
--> statement-breakpoint
ALTER TABLE "coverage_proposals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coverage_reviews" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"epoch" integer NOT NULL,
	"landed_oid" text NOT NULL,
	"importer" text NOT NULL,
	"name" text NOT NULL,
	"minutes" integer NOT NULL,
	"actor" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coverage_review_pk" PRIMARY KEY("tenant_id","repository","generation","epoch","landed_oid","importer","name")
);
--> statement-breakpoint
ALTER TABLE "coverage_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coverage_rules" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "coverage_rules_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"observed_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone,
	"rule" jsonb,
	"canaries" jsonb
);
--> statement-breakpoint
ALTER TABLE "coverage_rules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "decision_records" ADD COLUMN "client_source" text;--> statement-breakpoint
ALTER TABLE "coverage_baselines" ADD CONSTRAINT "coverage_baselines_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coverage_proposals" ADD CONSTRAINT "coverage_proposals_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coverage_reviews" ADD CONSTRAINT "coverage_reviews_tenant_id_repository_generation_epoch_landed_oid_landed_changes_tenant_id_repository_generation_epoch_landed_oid_fk" FOREIGN KEY ("tenant_id","repository","generation","epoch","landed_oid") REFERENCES "public"."landed_changes"("tenant_id","repository","generation","epoch","landed_oid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coverage_rules" ADD CONSTRAINT "coverage_rules_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coverage_rule_time" ON "coverage_rules" USING btree ("tenant_id","repository","generation","observed_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "coverage_baselines" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "coverage_proposals" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "coverage_reviews" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "coverage_rules" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE "coverage_proposals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "coverage_rules" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "coverage_baselines" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "coverage_reviews" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION record_coverage_rule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('tokpop.coverage',true) = '1' THEN
    INSERT INTO coverage_rules(tenant_id,repository,generation,observed_at,checked_at,rule,canaries)
    VALUES(NEW.tenant_id,NEW.repository,NEW.generation,clock_timestamp(),NEW.rule_checked_at,NEW.rule_report,NEW.canary_proof);
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER coverage_rule_observation AFTER INSERT OR UPDATE OF rule_report,rule_checked_at,canary_proof ON admission_targets FOR EACH ROW EXECUTE FUNCTION record_coverage_rule();
