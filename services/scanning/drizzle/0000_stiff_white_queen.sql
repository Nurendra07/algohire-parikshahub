CREATE TABLE "scanning"."inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "scanning"."outbox" (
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
CREATE TABLE "scanning"."sheet_conflicts" (
	"sheet_id" text NOT NULL,
	"sha256" text NOT NULL,
	"upload_id" uuid NOT NULL,
	"image_key" text NOT NULL,
	"detected_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sheet_conflicts_sheet_id_sha256_pk" PRIMARY KEY("sheet_id","sha256")
);
--> statement-breakpoint
CREATE TABLE "scanning"."sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"application_no" bigint,
	"shift" integer,
	"status" text NOT NULL,
	"marks" text,
	"image_key" text NOT NULL,
	"first_upload_id" uuid NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scanning"."upload_parts" (
	"upload_id" uuid NOT NULL,
	"offset" integer NOT NULL,
	"length" integer NOT NULL,
	"sha256" text NOT NULL,
	"object_key" text NOT NULL,
	CONSTRAINT "upload_parts_upload_id_offset_pk" PRIMARY KEY("upload_id","offset")
);
--> statement-breakpoint
CREATE TABLE "scanning"."uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"batch_sha256" text NOT NULL,
	"total_bytes" integer NOT NULL,
	"manifest" jsonb NOT NULL,
	"received_bytes" integer DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"ingest_result" jsonb,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"ingested_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "scanning"."upload_parts" ADD CONSTRAINT "upload_parts_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "scanning"."uploads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "scanning"."outbox" USING btree ("seq") WHERE "scanning"."outbox"."published_at" is null;--> statement-breakpoint
CREATE INDEX "uploads_batch_sha" ON "scanning"."uploads" USING btree ("batch_sha256");