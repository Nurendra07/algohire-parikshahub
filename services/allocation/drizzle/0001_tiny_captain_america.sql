CREATE TABLE "allocation"."seat_moves" (
	"run_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"role" text NOT NULL,
	"from_seat_id" integer NOT NULL,
	"to_seat_id" integer,
	"reason" text NOT NULL,
	CONSTRAINT "seat_moves_run_id_application_id_role_pk" PRIMARY KEY("run_id","application_id","role")
);
--> statement-breakpoint
ALTER TABLE "allocation"."runs" ADD COLUMN "amends_run_id" uuid;--> statement-breakpoint
ALTER TABLE "allocation"."runs" ADD COLUMN "cancelled_centre_id" integer;--> statement-breakpoint
ALTER TABLE "allocation"."runs" ADD COLUMN "reason" text;