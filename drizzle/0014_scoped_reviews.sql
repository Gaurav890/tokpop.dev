CREATE TABLE "review_cases" (
	"tenant_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"repository" text NOT NULL,
	"evaluation" uuid NOT NULL,
	"item_index" integer NOT NULL,
	"scope_digest" text NOT NULL,
	"requested_by" text NOT NULL,
	"requester_generation" uuid NOT NULL,
	"reason" text NOT NULL,
	"redacted_note" text,
	"state" text NOT NULL,
	"reviewed_by" text,
	"disposition" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "review_cases_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "review_cases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "review_cases" ADD CONSTRAINT "review_cases_tenant_id_evaluation_repository_previews_tenant_id_id_fk" FOREIGN KEY ("tenant_id","evaluation") REFERENCES "public"."repository_previews"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_case_scope" ON "review_cases" USING btree ("tenant_id","repository","scope_digest","state");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "review_cases" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));