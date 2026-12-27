CREATE TABLE "evidence_approvals" (
	"digest" text NOT NULL,
	"principal" text NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_approvals_digest_principal_pk" PRIMARY KEY("digest","principal")
);
--> statement-breakpoint
CREATE TABLE "evidence_current" (
	"cell" text PRIMARY KEY NOT NULL,
	"digest" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evidence_dependents" (
	"digest" text NOT NULL,
	"evaluation" text NOT NULL,
	"recheck" boolean DEFAULT false NOT NULL,
	CONSTRAINT "evidence_dependents_digest_evaluation_pk" PRIMARY KEY("digest","evaluation")
);
--> statement-breakpoint
CREATE TABLE "evidence_releases" (
	"digest" text PRIMARY KEY NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "evidence_reviewers" (
	"principal" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evidence_snapshots" (
	"digest" text PRIMARY KEY NOT NULL,
	"cell" text NOT NULL,
	"bytes" text NOT NULL,
	"producer" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"qualified" boolean NOT NULL
);
--> statement-breakpoint
ALTER TABLE "evidence_approvals" ADD CONSTRAINT "evidence_approvals_digest_evidence_snapshots_digest_fk" FOREIGN KEY ("digest") REFERENCES "public"."evidence_snapshots"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_approvals" ADD CONSTRAINT "evidence_approvals_principal_evidence_reviewers_principal_fk" FOREIGN KEY ("principal") REFERENCES "public"."evidence_reviewers"("principal") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_current" ADD CONSTRAINT "evidence_current_digest_evidence_releases_digest_fk" FOREIGN KEY ("digest") REFERENCES "public"."evidence_releases"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_dependents" ADD CONSTRAINT "evidence_dependents_digest_evidence_releases_digest_fk" FOREIGN KEY ("digest") REFERENCES "public"."evidence_releases"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_releases" ADD CONSTRAINT "evidence_releases_digest_evidence_snapshots_digest_fk" FOREIGN KEY ("digest") REFERENCES "public"."evidence_snapshots"("digest") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE FUNCTION reject_evidence_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Evidence history is immutable';
END
$$;
--> statement-breakpoint
CREATE TRIGGER immutable_evidence_snapshot BEFORE UPDATE OR DELETE ON evidence_snapshots
FOR EACH ROW EXECUTE FUNCTION reject_evidence_rewrite();
