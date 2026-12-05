CREATE TABLE "scoring"."attendance" (
	"application_no" bigint PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"centre_id" integer NOT NULL,
	"status" text NOT NULL,
	"recorded_at" timestamp (3) with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scoring"."sheets" ADD COLUMN "flag_reason" text;--> statement-breakpoint
ALTER TABLE "scoring"."sheets" ADD COLUMN "flagged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scoring"."sheets" ADD COLUMN "status_before_flag" text;