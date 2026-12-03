CREATE TABLE "connector_user_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connector_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"config_encrypted" text NOT NULL,
	"set_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "connectors" ADD COLUMN "user_credentials" text DEFAULT 'fallback' NOT NULL;--> statement-breakpoint
ALTER TABLE "connector_user_credentials" ADD CONSTRAINT "connector_user_credentials_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_user_credentials" ADD CONSTRAINT "connector_user_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_user_credentials_unique" ON "connector_user_credentials" USING btree ("connector_id","user_id");--> statement-breakpoint
CREATE INDEX "connector_user_credentials_user_idx" ON "connector_user_credentials" USING btree ("user_id");