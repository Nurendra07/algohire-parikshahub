CREATE TABLE "allocation"."assignments" (
	"run_id" uuid NOT NULL,
	"seat_id" integer NOT NULL,
	"application_id" uuid NOT NULL,
	"role" text NOT NULL,
	"pref_rank" integer NOT NULL,
	CONSTRAINT "assignments_run_id_seat_id_pk" PRIMARY KEY("run_id","seat_id")
);
--> statement-breakpoint
CREATE TABLE "allocation"."candidates" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"application_no" bigint NOT NULL,
	"applied_at" timestamp (3) with time zone NOT NULL,
	"dob" date NOT NULL,
	"district_1" integer NOT NULL,
	"district_2" integer NOT NULL,
	"district_3" integer NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "allocation"."centres" (
	"id" integer PRIMARY KEY NOT NULL,
	"district" integer NOT NULL,
	"name" text NOT NULL,
	"seats_per_shift" integer NOT NULL,
	"ground_floor_seats" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "allocation"."inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "allocation"."outbox" (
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
CREATE TABLE "allocation"."runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"publish" boolean NOT NULL,
	"is_current" boolean DEFAULT false NOT NULL,
	"input_hash" text,
	"result_hash" text,
	"candidates" integer,
	"allocated" integer,
	"unallocated" integer,
	"outside_preference" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"error" text,
	"requested_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "allocation"."seats" (
	"id" serial PRIMARY KEY NOT NULL,
	"centre_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "allocation"."unallocated" (
	"run_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "unallocated_run_id_application_id_pk" PRIMARY KEY("run_id","application_id")
);
--> statement-breakpoint
ALTER TABLE "allocation"."assignments" ADD CONSTRAINT "assignments_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "allocation"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation"."assignments" ADD CONSTRAINT "assignments_seat_id_seats_id_fk" FOREIGN KEY ("seat_id") REFERENCES "allocation"."seats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation"."seats" ADD CONSTRAINT "seats_centre_id_centres_id_fk" FOREIGN KEY ("centre_id") REFERENCES "allocation"."centres"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation"."unallocated" ADD CONSTRAINT "unallocated_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "allocation"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assignments_one_seat_per_role" ON "allocation"."assignments" USING btree ("run_id","application_id","role");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "allocation"."outbox" USING btree ("seq") WHERE "allocation"."outbox"."published_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_one_current" ON "allocation"."runs" USING btree ("is_current") WHERE "allocation"."runs"."is_current";--> statement-breakpoint
CREATE UNIQUE INDEX "seats_unique" ON "allocation"."seats" USING btree ("centre_id","shift","seat_no");--> statement-breakpoint
CREATE INDEX "unallocated_run" ON "allocation"."unallocated" USING btree ("run_id");