CREATE TABLE "workout_sync_cursor" (
	"workout_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"last_seq" integer NOT NULL,
	CONSTRAINT "workout_sync_cursor_workout_id_client_id_pk" PRIMARY KEY("workout_id","client_id")
);
--> statement-breakpoint
ALTER TABLE "workout" ADD COLUMN "revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workout_sync_cursor" ADD CONSTRAINT "workout_sync_cursor_workout_id_workout_id_fk" FOREIGN KEY ("workout_id") REFERENCES "public"."workout"("id") ON DELETE cascade ON UPDATE no action;