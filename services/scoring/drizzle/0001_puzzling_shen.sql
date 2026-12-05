CREATE TABLE "scoring"."objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"application_id" uuid NOT NULL,
	"application_no" bigint NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"proposed" jsonb NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "objections_once_per_question" ON "scoring"."objections" USING btree ("application_no","shift","question");--> statement-breakpoint
CREATE INDEX "objections_question" ON "scoring"."objections" USING btree ("shift","question","status");