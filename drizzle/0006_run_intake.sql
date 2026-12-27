CREATE TABLE "effort_runs" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"owner" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"repository" text NOT NULL,
	"installation" text NOT NULL,
	"installation_generation" integer NOT NULL,
	"decision" text NOT NULL,
	"state" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"request_key" text NOT NULL,
	"request_hash" text NOT NULL,
	CONSTRAINT "effort_runs_tenant_id_run_id_pk" PRIMARY KEY("tenant_id","run_id"),
	CONSTRAINT "effort_runs_tenant_id_owner_device_id_request_key_unique" UNIQUE("tenant_id","owner","device_id","request_key")
);
--> statement-breakpoint
ALTER TABLE "effort_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "meter_batches" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"stream_id" uuid NOT NULL,
	"request_key" text NOT NULL,
	"batch" text NOT NULL,
	"body_hash" text NOT NULL,
	"ack" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meter_batches_tenant_id_run_id_stream_id_request_key_pk" PRIMARY KEY("tenant_id","run_id","stream_id","request_key"),
	CONSTRAINT "meter_batches_tenant_id_run_id_stream_id_batch_unique" UNIQUE("tenant_id","run_id","stream_id","batch")
);
--> statement-breakpoint
ALTER TABLE "meter_batches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "meter_source_catalog" (
	"source" text NOT NULL,
	"adapter" integer NOT NULL,
	"model" text NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	CONSTRAINT "meter_source_catalog_source_adapter_model_pk" PRIMARY KEY("source","adapter","model")
);
--> statement-breakpoint
CREATE TABLE "meter_devices" (
	"tenant_id" text NOT NULL,
	"device_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"account_generation" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "meter_devices_tenant_id_device_id_pk" PRIMARY KEY("tenant_id","device_id"),
	CONSTRAINT "meter_devices_tenant_id_device_id_user_id_account_generation_unique" UNIQUE("tenant_id","device_id","user_id","account_generation"),
	CONSTRAINT "meter_devices_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "meter_devices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "meter_grants" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"token_hash" text NOT NULL,
	"audience" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "meter_grants_tenant_id_run_id_pk" PRIMARY KEY("tenant_id","run_id"),
	CONSTRAINT "meter_grants_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "meter_contribute_only" CHECK (audience='run:contribute' AND revision>0)
);
--> statement-breakpoint
ALTER TABLE "meter_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "meter_outbox" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"stream_id" uuid NOT NULL,
	"work_key" text NOT NULL,
	"kind" text NOT NULL,
	"fence" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meter_outbox_tenant_id_run_id_stream_id_work_key_kind_pk" PRIMARY KEY("tenant_id","run_id","stream_id","work_key","kind")
);
--> statement-breakpoint
ALTER TABLE "meter_outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "meter_choices" (
	"tenant_id" text NOT NULL,
	"decision" text NOT NULL,
	"repository" text NOT NULL,
	"receipt" jsonb NOT NULL,
	CONSTRAINT "meter_choices_tenant_id_decision_pk" PRIMARY KEY("tenant_id","decision")
);
--> statement-breakpoint
ALTER TABLE "meter_choices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "run_gaps" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"stream_id" uuid NOT NULL,
	"code" text NOT NULL,
	"first_seq" integer NOT NULL,
	"last_seq" integer NOT NULL,
	CONSTRAINT "run_gaps_tenant_id_run_id_stream_id_code_first_seq_pk" PRIMARY KEY("tenant_id","run_id","stream_id","code","first_seq")
);
--> statement-breakpoint
ALTER TABLE "run_gaps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "run_segments" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"segment" integer NOT NULL,
	"attempt" integer NOT NULL,
	"artifact" text NOT NULL,
	"identity" jsonb NOT NULL,
	"decision" text NOT NULL,
	CONSTRAINT "run_segments_tenant_id_run_id_segment_attempt_pk" PRIMARY KEY("tenant_id","run_id","segment","attempt")
);
--> statement-breakpoint
ALTER TABLE "run_segments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "source_leases" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"stream_id" uuid NOT NULL,
	"span_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"segment" integer NOT NULL,
	"source" text NOT NULL,
	"adapter" integer NOT NULL,
	"model" text NOT NULL,
	"basis" text NOT NULL,
	"fence" integer NOT NULL,
	"ticket_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "source_leases_tenant_id_run_id_stream_id_pk" PRIMARY KEY("tenant_id","run_id","stream_id"),
	CONSTRAINT "source_leases_ticket_hash_unique" UNIQUE("ticket_hash")
);
--> statement-breakpoint
ALTER TABLE "source_leases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "usage_events" (
	"tenant_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"stream_id" uuid NOT NULL,
	"event" text NOT NULL,
	"rev" integer NOT NULL,
	"seq" integer NOT NULL,
	"digest" text NOT NULL,
	"units" jsonb NOT NULL,
	"coverage" text NOT NULL,
	"gap_codes" jsonb NOT NULL,
	"time_bucket" timestamp with time zone NOT NULL,
	"duration_ms" integer,
	"rate_key" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "usage_events_tenant_id_run_id_stream_id_event_rev_pk" PRIMARY KEY("tenant_id","run_id","stream_id","event","rev"),
	CONSTRAINT "usage_events_tenant_id_run_id_stream_id_seq_unique" UNIQUE("tenant_id","run_id","stream_id","seq")
);
--> statement-breakpoint
ALTER TABLE "usage_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "effort_runs" ADD CONSTRAINT "effort_runs_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "effort_runs" ADD CONSTRAINT "effort_runs_tenant_id_device_id_owner_account_generation_meter_devices_tenant_id_device_id_user_id_account_generation_fk" FOREIGN KEY ("tenant_id","device_id","owner","account_generation") REFERENCES "public"."meter_devices"("tenant_id","device_id","user_id","account_generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "effort_runs" ADD CONSTRAINT "effort_runs_tenant_id_decision_meter_choices_tenant_id_decision_fk" FOREIGN KEY ("tenant_id","decision") REFERENCES "public"."meter_choices"("tenant_id","decision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "effort_runs" ADD CONSTRAINT "effort_runs_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_batches" ADD CONSTRAINT "meter_batches_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_batches" ADD CONSTRAINT "meter_batches_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_devices" ADD CONSTRAINT "meter_devices_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_devices" ADD CONSTRAINT "meter_devices_tenant_id_user_id_account_generation_memberships_tenant_id_user_id_account_generation_fk" FOREIGN KEY ("tenant_id","user_id","account_generation") REFERENCES "public"."memberships"("tenant_id","user_id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_grants" ADD CONSTRAINT "meter_grants_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_grants" ADD CONSTRAINT "meter_grants_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_outbox" ADD CONSTRAINT "meter_outbox_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_outbox" ADD CONSTRAINT "meter_outbox_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_choices" ADD CONSTRAINT "meter_choices_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_choices" ADD CONSTRAINT "meter_choices_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_gaps" ADD CONSTRAINT "run_gaps_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_gaps" ADD CONSTRAINT "run_gaps_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_segments" ADD CONSTRAINT "run_segments_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_segments" ADD CONSTRAINT "run_segments_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_segments" ADD CONSTRAINT "run_segments_tenant_id_decision_meter_choices_tenant_id_decision_fk" FOREIGN KEY ("tenant_id","decision") REFERENCES "public"."meter_choices"("tenant_id","decision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_leases" ADD CONSTRAINT "source_leases_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_leases" ADD CONSTRAINT "source_leases_tenant_id_run_id_segment_attempt_run_segments_tenant_id_run_id_segment_attempt_fk" FOREIGN KEY ("tenant_id","run_id","segment","attempt") REFERENCES "public"."run_segments"("tenant_id","run_id","segment","attempt") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_leases" ADD CONSTRAINT "source_leases_source_adapter_model_meter_source_catalog_source_adapter_model_fk" FOREIGN KEY ("source","adapter","model") REFERENCES "public"."meter_source_catalog"("source","adapter","model") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_tenant_id_organizations_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_events_expiry" ON "usage_events" USING btree ("expires_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "effort_runs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "meter_batches" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "meter_devices" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "meter_grants" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "meter_outbox" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "meter_choices" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "run_gaps" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "run_segments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "source_leases" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "usage_events" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE effort_runs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE meter_batches FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE meter_devices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE meter_grants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE meter_outbox FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE meter_choices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE run_gaps FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE run_segments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE source_leases FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE usage_events FORCE ROW LEVEL SECURITY;
