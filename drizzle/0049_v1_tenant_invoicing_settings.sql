ALTER TABLE "tenants" ADD COLUMN "default_sale_tax_id" uuid;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "default_purchase_tax_id" uuid;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "quotation_validity_days" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "sale_warnings_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "lock_confirmed_sales" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "show_margins" boolean DEFAULT false NOT NULL;