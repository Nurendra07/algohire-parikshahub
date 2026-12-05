CREATE TABLE "admitcards"."card_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"allocation_run_id" uuid NOT NULL,
	"status" text NOT NULL,
	"after_application_id" uuid,
	"limit_n" integer,
	"total" integer,
	"chunks" integer,
	"created_at" timestamp with time zone NOT NULL,
	"planned_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"duration_ms" integer
);
--> statement-breakpoint
CREATE TABLE "admitcards"."cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"application_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"card_run_id" uuid NOT NULL,
	"allocation_run_id" uuid NOT NULL,
	"chunk_no" integer NOT NULL,
	"priority" integer DEFAULT 10 NOT NULL,
	"status" text NOT NULL,
	"application_no" bigint NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"photo_key" text,
	"centre_id" integer NOT NULL,
	"centre_name" text NOT NULL,
	"district" integer NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"object_key" text,
	"sha256" text,
	"queued_at" timestamp with time zone NOT NULL,
	"generated_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"invalid_reason" text
);
--> statement-breakpoint
CREATE TABLE "admitcards"."inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "admitcards"."outbox" (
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
CREATE TABLE "admitcards"."settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cards_version_once" ON "admitcards"."cards" USING btree ("application_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "cards_one_valid" ON "admitcards"."cards" USING btree ("application_id") WHERE "admitcards"."cards"."status" <> 'invalid';--> statement-breakpoint
CREATE INDEX "cards_chunk" ON "admitcards"."cards" USING btree ("card_run_id","chunk_no","status");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "admitcards"."outbox" USING btree ("seq") WHERE "admitcards"."outbox"."published_at" is null;