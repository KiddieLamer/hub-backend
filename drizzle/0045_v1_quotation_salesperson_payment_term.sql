ALTER TABLE "quotations" ADD COLUMN "sales_person_id" uuid;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "payment_term" varchar(20) DEFAULT '30d' NOT NULL;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_sales_person_id_users_id_fk" FOREIGN KEY ("sales_person_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;