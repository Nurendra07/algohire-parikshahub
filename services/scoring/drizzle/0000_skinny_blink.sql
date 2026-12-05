CREATE TABLE "scoring"."answer_keys" (
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"key" jsonb NOT NULL,
	"reason" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "answer_keys_shift_version_pk" PRIMARY KEY("shift","version")
);
--> statement-breakpoint
CREATE TABLE "scoring"."inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."marks" (
	"norm_version" integer NOT NULL,
	"sheet_id" text NOT NULL,
	"application_no" bigint NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"raw_q" integer NOT NULL,
	"wrong" integer NOT NULL,
	"normalised_c" integer NOT NULL,
	CONSTRAINT "marks_norm_version_sheet_id_pk" PRIMARY KEY("norm_version","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."normalisations" (
	"version" serial PRIMARY KEY NOT NULL,
	"key_versions" jsonb NOT NULL,
	"stats" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scoring"."outbox" (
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
CREATE TABLE "scoring"."rescore_chunks" (
	"run_id" uuid NOT NULL,
	"chunk_no" integer NOT NULL,
	"first_sheet_id" text NOT NULL,
	"last_sheet_id" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rescore_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "scoring"."rescore_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"reason" text NOT NULL,
	"step" text NOT NULL,
	"total_sheets" integer NOT NULL,
	"chunks" integer NOT NULL,
	"norm_version" integer,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scoring"."scores" (
	"sheet_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"shift" integer NOT NULL,
	"application_no" bigint NOT NULL,
	"raw_q" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"outcome" text NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_sheet_id_key_version_pk" PRIMARY KEY("sheet_id","key_version")
);
--> statement-breakpoint
CREATE TABLE "scoring"."sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"application_no" bigint,
	"shift" integer,
	"status" text NOT NULL,
	"marks" text,
	"unreadable" jsonb NOT NULL,
	"image_key" text NOT NULL,
	"sha256" text NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "marks_application" ON "scoring"."marks" USING btree ("application_no");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "scoring"."outbox" USING btree ("seq") WHERE "scoring"."outbox"."published_at" is null;--> statement-breakpoint
CREATE INDEX "scores_shift_version" ON "scoring"."scores" USING btree ("shift","key_version");--> statement-breakpoint
CREATE INDEX "sheets_shift_status" ON "scoring"."sheets" USING btree ("shift","status");--> statement-breakpoint
CREATE INDEX "sheets_application" ON "scoring"."sheets" USING btree ("application_no");