ALTER TABLE "partner_contracts" ADD COLUMN "billing_interval" varchar(20);--> statement-breakpoint
ALTER TABLE "partner_contracts" ADD COLUMN "next_billing_date" date;--> statement-breakpoint
ALTER TABLE "partner_contracts" ADD COLUMN "last_generated_date" date;--> statement-breakpoint
ALTER TABLE "partner_contracts" ADD COLUMN "billing_due_days" integer DEFAULT 30 NOT NULL;