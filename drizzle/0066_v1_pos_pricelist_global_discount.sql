CREATE TABLE "pos_pricelist_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"pricelist_id" uuid NOT NULL,
	"catalog_item_id" uuid NOT NULL,
	"price" numeric(15, 2) NOT NULL,
	CONSTRAINT "pos_pricelist_items_pricelist_item_uq" UNIQUE("pricelist_id","catalog_item_id")
);
--> statement-breakpoint
CREATE TABLE "pos_pricelists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" varchar(255) NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "default_pricelist_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "global_discount_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "order_discount_pct" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "order_discount_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "pricelist_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_pricelist_items" ADD CONSTRAINT "pos_pricelist_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_pricelist_items" ADD CONSTRAINT "pos_pricelist_items_pricelist_id_pos_pricelists_id_fk" FOREIGN KEY ("pricelist_id") REFERENCES "public"."pos_pricelists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_pricelist_items" ADD CONSTRAINT "pos_pricelist_items_catalog_item_id_catalog_items_id_fk" FOREIGN KEY ("catalog_item_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_pricelists" ADD CONSTRAINT "pos_pricelists_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;