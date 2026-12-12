ALTER TABLE "attendances" ADD COLUMN "manual_edited_at" timestamp;--> statement-breakpoint
ALTER TABLE "attendances" ADD COLUMN "manual_edited_by" uuid;--> statement-breakpoint
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_manual_edited_by_users_id_fk" FOREIGN KEY ("manual_edited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;