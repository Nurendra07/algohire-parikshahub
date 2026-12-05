CREATE TABLE "results"."entries" (
	"revision" integer NOT NULL,
	"application_no" bigint NOT NULL,
	"rank" integer NOT NULL,
	"normalised_c" integer NOT NULL,
	"raw_q" integer NOT NULL,
	"wrong" integer NOT NULL,
	"shift" integer NOT NULL,
	"sheet_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"norm_version" integer NOT NULL,
	"dob_hash" text NOT NULL,
	"prev_revision" integer,
	"prev_rank" integer,
	"prev_normalised_c" integer,
	CONSTRAINT "entries_revision_application_no_pk" PRIMARY KEY("revision","application_no")
);
--> statement-breakpoint
CREATE TABLE "results"."inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "results"."outbox" (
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
CREATE TABLE "results"."revisions" (
	"revision" serial PRIMARY KEY NOT NULL,
	"norm_version" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"gate" jsonb NOT NULL,
	"entries" integer,
	"changed_from_previous" integer,
	"duplicate_roll_numbers" integer,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "results"."outbox" USING btree ("seq") WHERE "results"."outbox"."published_at" is null;