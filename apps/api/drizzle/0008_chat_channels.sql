CREATE TABLE "chat_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"external_user_id" text NOT NULL,
	"display_name" text,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"event_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"claimed_at" timestamp with time zone,
	"outcome" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_link_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"token_hash" text NOT NULL,
	"external_user_id" text NOT NULL,
	"display_name" text NOT NULL,
	"conversation" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_link_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "chat_accounts" ADD CONSTRAINT "chat_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_accounts_external_idx" ON "chat_accounts" USING btree ("channel","external_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_accounts_user_idx" ON "chat_accounts" USING btree ("user_id","channel");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_events_event_idx" ON "chat_events" USING btree ("channel","event_id");--> statement-breakpoint
CREATE INDEX "chat_events_status_idx" ON "chat_events" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "chat_link_tokens_user_idx" ON "chat_link_tokens" USING btree ("channel","external_user_id");--> statement-breakpoint
-- Slack becomes the first chat channel. Its data moves to the chat tables.
INSERT INTO "chat_accounts" ("user_id", "channel", "external_user_id", "display_name", "linked_at")
SELECT "id", 'slack', "slack_user_id", "slack_name", coalesce("slack_linked_at", "created_at") FROM "users" WHERE "slack_user_id" IS NOT NULL;--> statement-breakpoint
INSERT INTO "chat_link_tokens" ("channel", "token_hash", "external_user_id", "display_name", "conversation", "expires_at", "used_at", "created_at")
SELECT 'slack', "token_hash", "slack_user_id", "slack_name", "slack_channel", "expires_at", "used_at", "created_at" FROM "slack_link_tokens";--> statement-breakpoint
INSERT INTO "chat_events" ("channel", "event_id", "payload", "status", "claimed_at", "outcome", "created_at")
SELECT 'slack', "event_id", "payload", "status", "claimed_at", "outcome", "created_at" FROM "slack_events";--> statement-breakpoint
-- The old places are emptied, not kept as copies: the previous release still starts on this database,
-- but a link removed from now on can never come back by rolling back. They are dropped in the next release.
UPDATE "users" SET "slack_user_id" = NULL, "slack_name" = NULL, "slack_linked_at" = NULL WHERE "slack_user_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "slack_link_tokens";--> statement-breakpoint
DELETE FROM "slack_events";--> statement-breakpoint
-- A chat channel's saved settings are kept under "channel.<id>". Moved, so a disconnection is never undone by a rollback.
UPDATE "settings" SET "key" = 'channel.slack' WHERE "key" = 'slack';--> statement-breakpoint
-- Notification choices name the chat channel "chat" rather than "slack".
UPDATE "settings" SET "value" = (
  SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'object' AND e.value ? 'slack' THEN (e.value - 'slack') || jsonb_build_object('chat', e.value -> 'slack') ELSE e.value END)
  FROM jsonb_each("settings"."value") e
) WHERE "key" = 'notifications' AND jsonb_typeof("value") = 'object' AND "value" <> '{}'::jsonb;--> statement-breakpoint
UPDATE "users" SET "notifications" = (
  SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'object' AND e.value ? 'slack' THEN (e.value - 'slack') || jsonb_build_object('chat', e.value -> 'slack') ELSE e.value END)
  FROM jsonb_each("users"."notifications") e
) WHERE jsonb_typeof("notifications") = 'object' AND "notifications" <> '{}'::jsonb;
