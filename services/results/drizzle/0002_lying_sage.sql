CREATE TABLE "results"."departments" (
	"id" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"posts" integer NOT NULL,
	"webhook_url" text NOT NULL,
	"secret" text NOT NULL,
	"last_seq" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "results"."dept_notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"department_id" integer NOT NULL,
	"revision" integer NOT NULL,
	"seq" integer NOT NULL,
	"body" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "results"."selections" (
	"revision" integer NOT NULL,
	"department_id" integer NOT NULL,
	"application_no" bigint NOT NULL,
	"rank" integer NOT NULL,
	CONSTRAINT "selections_revision_department_id_application_no_pk" PRIMARY KEY("revision","department_id","application_no")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "dept_once_per_revision" ON "results"."dept_notifications" USING btree ("department_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "dept_seq" ON "results"."dept_notifications" USING btree ("department_id","seq");