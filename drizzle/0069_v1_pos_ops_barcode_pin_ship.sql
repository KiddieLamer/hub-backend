ALTER TABLE "catalog_items" ADD COLUMN "barcode" varchar(100);--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "enable_ship_later" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "receipt_header" varchar(500) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "receipt_footer" varchar(500) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "ship_later_date" date;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pos_pin_hash" varchar(255);--> statement-breakpoint
CREATE UNIQUE INDEX "pos_items_tenant_barcode_uq" ON "catalog_items" USING btree ("tenant_id","barcode") WHERE "barcode" is not null;
