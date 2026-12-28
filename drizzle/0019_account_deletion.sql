CREATE TABLE "blob_deletion" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "coop_participant_user_idx" ON "coop_participant" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "coop_participant_workout_idx" ON "coop_participant" USING btree ("workout_id");--> statement-breakpoint
CREATE INDEX "notification_actor_idx" ON "notification" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "notification_post_idx" ON "notification" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "notification_workout_idx" ON "notification" USING btree ("workout_id");--> statement-breakpoint
CREATE INDEX "pr_workout_set_idx" ON "personal_record" USING btree ("workout_set_id");--> statement-breakpoint
CREATE INDEX "pr_workout_idx" ON "personal_record" USING btree ("workout_id");--> statement-breakpoint
CREATE INDEX "post_comment_user_idx" ON "post_comment" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "post_like_user_idx" ON "post_like" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "routine_exercise_exercise_idx" ON "routine_exercise" USING btree ("exercise_id");--> statement-breakpoint
CREATE INDEX "workout_routine_idx" ON "workout" USING btree ("routine_id");--> statement-breakpoint
CREATE INDEX "workout_exercise_exercise_idx" ON "workout_exercise" USING btree ("exercise_id");