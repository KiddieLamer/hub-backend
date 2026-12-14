CREATE TABLE "stock_lots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"location_id" uuid,
	"lot_code" varchar(100) NOT NULL,
	"serial_number" varchar(100),
	"quantity" integer DEFAULT 0 NOT NULL,
	"expiry_date" date,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "catalog_items" ADD COLUMN "track_serial" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD COLUMN "lot_code" varchar(100);--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD COLUMN "serial_numbers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD COLUMN "lot_allocations" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_lots" ADD CONSTRAINT "stock_lots_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_lots" ADD CONSTRAINT "stock_lots_item_id_catalog_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_lots" ADD CONSTRAINT "stock_lots_location_id_catalog_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."catalog_locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stock_lots_tenant_item_serial_uq" ON "stock_lots" USING btree ("tenant_id","serial_number") WHERE "stock_lots"."serial_number" is not null;--> statement-breakpoint
CREATE INDEX "stock_lots_tenant_item_idx" ON "stock_lots" USING btree ("tenant_id","item_id");