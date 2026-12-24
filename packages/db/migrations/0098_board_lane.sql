ALTER TABLE "features" ADD COLUMN "board_stage_id" uuid;--> statement-breakpoint
ALTER TABLE "features" ADD CONSTRAINT "features_board_stage_id_stages_id_fk" FOREIGN KEY ("board_stage_id") REFERENCES "public"."stages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
UPDATE "features" SET "board_stage_id" = "current_stage_id" WHERE "current_stage_id" IS NOT NULL;
