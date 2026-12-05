CREATE TABLE "notifications"."campaigns" (
	"id" uuid PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"message_key" text NOT NULL,
	"text" text NOT NULL,
	"status" text NOT NULL,
	"limit_n" integer,
	"receipt_timeout_ms" integer NOT NULL,
	"recipients" integer,
	"reached" integer,
	"unreached" integer,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "campaigns_message_key_unique" UNIQUE("message_key")
);
--> statement-breakpoint
CREATE TABLE "notifications"."deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"campaign_id" uuid NOT NULL,
	"application_no" bigint NOT NULL,
	"phone" text NOT NULL,
	"channel" text NOT NULL,
	"status" text NOT NULL,
	"vendor_message_id" text,
	"queued_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "notifications"."inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "notifications"."outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"stream" text NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "deliveries_once_per_channel" ON "notifications"."deliveries" USING btree ("campaign_id","application_no","channel");--> statement-breakpoint
CREATE INDEX "deliveries_status" ON "notifications"."deliveries" USING btree ("campaign_id","channel","status");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "notifications"."outbox" USING btree ("seq") WHERE "notifications"."outbox"."published_at" is null;