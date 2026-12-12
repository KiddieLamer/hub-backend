ALTER TABLE "invoice_items" ADD COLUMN "tax_code_id" uuid;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD COLUMN "tax_code_snapshot" varchar(50);--> statement-breakpoint
ALTER TABLE "invoice_items" ADD COLUMN "tax_rate_snapshot" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "invoice_items" ADD COLUMN "tax_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "tax_code_id" uuid;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "tax_code_snapshot" varchar(50);--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "tax_rate_snapshot" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "quotation_items" ADD COLUMN "tax_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_tax_code_id_finance_tax_codes_id_fk" FOREIGN KEY ("tax_code_id") REFERENCES "public"."finance_tax_codes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_tax_code_id_finance_tax_codes_id_fk" FOREIGN KEY ("tax_code_id") REFERENCES "public"."finance_tax_codes"("id") ON DELETE set null ON UPDATE no action;