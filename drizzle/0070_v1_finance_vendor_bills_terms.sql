ALTER TABLE "invoices" ADD COLUMN "invoice_type" varchar(20) DEFAULT 'invoice' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "reversal_of_id" uuid;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "credited_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "currency" varchar(10) DEFAULT 'IDR' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "exchange_rate" numeric(15, 6) DEFAULT '1.000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "payment_term_id" uuid;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "cash_discount_pct" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "cash_discount_days" integer;