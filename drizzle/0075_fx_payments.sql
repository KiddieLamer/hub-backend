ALTER TABLE "vendor_bills" ADD COLUMN "currency" varchar(10) DEFAULT 'IDR' NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "exchange_rate" numeric(15, 6) DEFAULT '1.000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "cash_received_amount" decimal(15, 2);--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "exchange_rate" numeric(15, 6);--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "fx_diff_amount" decimal(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bill_payments" ADD COLUMN "cash_received_amount" decimal(15, 2);--> statement-breakpoint
ALTER TABLE "vendor_bill_payments" ADD COLUMN "exchange_rate" numeric(15, 6);--> statement-breakpoint
ALTER TABLE "vendor_bill_payments" ADD COLUMN "fx_diff_amount" decimal(15, 2) DEFAULT '0.00' NOT NULL;
