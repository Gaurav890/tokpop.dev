CREATE TABLE "branch_alerts" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"id" text NOT NULL,
	"reason" text NOT NULL,
	"before_oid" text NOT NULL,
	"head_oid" text NOT NULL,
	"epoch" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branch_alerts_tenant_id_repository_generation_id_pk" PRIMARY KEY("tenant_id","repository","generation","id")
);
--> statement-breakpoint
ALTER TABLE "branch_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "branch_cursors" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"target" text NOT NULL,
	"cursor_oid" text NOT NULL,
	"inventory" jsonb NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"phase" text DEFAULT 'idle' NOT NULL,
	"walk_tip" text,
	"walk_next" text,
	"depth" integer DEFAULT 0 NOT NULL,
	"pending" jsonb,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"heads_checked_at" timestamp with time zone,
	"delivery_cursor" text,
	"deliveries_checked_at" timestamp with time zone,
	CONSTRAINT "branch_cursors_tenant_id_repository_generation_pk" PRIMARY KEY("tenant_id","repository","generation")
);
--> statement-breakpoint
ALTER TABLE "branch_cursors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "branch_open_heads" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"pr" integer NOT NULL,
	"base_oid" text NOT NULL,
	"head_oid" text NOT NULL,
	"preview_pending" boolean DEFAULT true NOT NULL,
	CONSTRAINT "branch_open_heads_tenant_id_repository_generation_pr_pk" PRIMARY KEY("tenant_id","repository","generation","pr")
);
--> statement-breakpoint
ALTER TABLE "branch_open_heads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "branch_path" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"depth" integer NOT NULL,
	"oid" text NOT NULL,
	"parent_oid" text NOT NULL,
	CONSTRAINT "branch_path_tenant_id_repository_generation_depth_pk" PRIMARY KEY("tenant_id","repository","generation","depth"),
	CONSTRAINT "branch_path_tenant_id_repository_generation_oid_unique" UNIQUE("tenant_id","repository","generation","oid")
);
--> statement-breakpoint
ALTER TABLE "branch_path" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "delivery_repairs" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"delivery" text NOT NULL,
	"provider_id" text NOT NULL,
	"attempts" integer NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_repairs_tenant_id_repository_generation_delivery_pk" PRIMARY KEY("tenant_id","repository","generation","delivery")
);
--> statement-breakpoint
ALTER TABLE "delivery_repairs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "landed_changes" (
	"tenant_id" text NOT NULL,
	"repository" text NOT NULL,
	"generation" integer NOT NULL,
	"landed_oid" text NOT NULL,
	"before_oid" text NOT NULL,
	"epoch" integer NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text NOT NULL,
	"record" jsonb NOT NULL,
	CONSTRAINT "landed_changes_tenant_id_repository_generation_epoch_landed_oid_pk" PRIMARY KEY("tenant_id","repository","generation","epoch","landed_oid")
);
--> statement-breakpoint
ALTER TABLE "landed_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch_alerts" ADD CONSTRAINT "branch_alerts_tenant_id_repository_generation_branch_cursors_tenant_id_repository_generation_fk" FOREIGN KEY ("tenant_id","repository","generation") REFERENCES "public"."branch_cursors"("tenant_id","repository","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch_cursors" ADD CONSTRAINT "branch_cursors_tenant_id_repository_installed_repositories_tenant_id_repository_fk" FOREIGN KEY ("tenant_id","repository") REFERENCES "public"."installed_repositories"("tenant_id","repository") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch_open_heads" ADD CONSTRAINT "branch_open_heads_tenant_id_repository_generation_branch_cursors_tenant_id_repository_generation_fk" FOREIGN KEY ("tenant_id","repository","generation") REFERENCES "public"."branch_cursors"("tenant_id","repository","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch_path" ADD CONSTRAINT "branch_path_tenant_id_repository_generation_branch_cursors_tenant_id_repository_generation_fk" FOREIGN KEY ("tenant_id","repository","generation") REFERENCES "public"."branch_cursors"("tenant_id","repository","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_repairs" ADD CONSTRAINT "delivery_repairs_tenant_id_repository_generation_branch_cursors_tenant_id_repository_generation_fk" FOREIGN KEY ("tenant_id","repository","generation") REFERENCES "public"."branch_cursors"("tenant_id","repository","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "landed_changes" ADD CONSTRAINT "landed_changes_tenant_id_repository_generation_branch_cursors_tenant_id_repository_generation_fk" FOREIGN KEY ("tenant_id","repository","generation") REFERENCES "public"."branch_cursors"("tenant_id","repository","generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delivery_repair_time" ON "delivery_repairs" USING btree ("tenant_id","repository","requested_at");--> statement-breakpoint
CREATE POLICY "tenant_context" ON "branch_alerts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "branch_cursors" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "branch_open_heads" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "branch_path" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "delivery_repairs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));--> statement-breakpoint
CREATE POLICY "tenant_context" ON "landed_changes" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('tokpop.tenant', true), '')) WITH CHECK (tenant_id = nullif(current_setting('tokpop.tenant', true), ''));
--> statement-breakpoint
ALTER TABLE branch_cursors FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE branch_path FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE landed_changes FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE branch_alerts FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE branch_open_heads FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE delivery_repairs FORCE ROW LEVEL SECURITY;
