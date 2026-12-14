ALTER TABLE "clients" ADD COLUMN "fiscal_position_id" uuid;--> statement-breakpoint
ALTER TABLE "finance_tax_codes" ADD COLUMN "cash_basis" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "discount_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "currency" varchar(10) DEFAULT 'IDR' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "lock_date" date;