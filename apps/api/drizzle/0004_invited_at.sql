-- An admin may now add someone without emailing the invitation yet. Everyone
-- added before this version was invited when they were added.
ALTER TABLE "users" ADD COLUMN "invited_at" timestamp with time zone;--> statement-breakpoint
UPDATE "users" SET "invited_at" = "created_at";
