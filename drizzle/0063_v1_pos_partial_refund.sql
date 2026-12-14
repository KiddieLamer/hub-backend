ALTER TABLE "pos_sale_lines" ADD COLUMN "refunded_quantity" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD COLUMN "refunded_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "refunded_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "refunded_tax_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;