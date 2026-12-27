ALTER TABLE "decision_links" ADD COLUMN "access_mode" text DEFAULT 'read' NOT NULL;
--> statement-breakpoint
UPDATE "decision_links" SET "access_mode"='write' WHERE "writable";
