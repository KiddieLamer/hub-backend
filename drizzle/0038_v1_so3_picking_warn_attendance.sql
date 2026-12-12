CREATE TABLE "stock_picking_moves" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"picking_id" uuid NOT NULL,
	"catalog_item_id" uuid NOT NULL,
	"source_location_id" uuid,
	"destination_location_id" uuid,
	"reservation_id" uuid,
	"quantity_demand" integer NOT NULL,
	"quantity_reserved" integer DEFAULT 0 NOT NULL,
	"quantity_done" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_pickings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"picking_number" varchar(100) NOT NULL,
	"type" varchar(20) NOT NULL,
	"origin" varchar(100),
	"partner_id" uuid,
	"scheduled_date" date,
	"backorder_of_id" uuid,
	"cancelled_at" timestamp,
	"cancelled_by" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "stock_pickings_tenant_number_unique" UNIQUE("tenant_id","picking_number")
);
--> statement-breakpoint
ALTER TABLE "catalog_items" ADD COLUMN "sale_warn" varchar(20) DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "sale_warn" varchar(20) DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD CONSTRAINT "stock_picking_moves_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD CONSTRAINT "stock_picking_moves_picking_id_stock_pickings_id_fk" FOREIGN KEY ("picking_id") REFERENCES "public"."stock_pickings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD CONSTRAINT "stock_picking_moves_catalog_item_id_catalog_items_id_fk" FOREIGN KEY ("catalog_item_id") REFERENCES "public"."catalog_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD CONSTRAINT "stock_picking_moves_source_location_id_catalog_locations_id_fk" FOREIGN KEY ("source_location_id") REFERENCES "public"."catalog_locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD CONSTRAINT "stock_picking_moves_destination_location_id_catalog_locations_id_fk" FOREIGN KEY ("destination_location_id") REFERENCES "public"."catalog_locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_picking_moves" ADD CONSTRAINT "stock_picking_moves_reservation_id_stock_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."stock_reservations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_pickings" ADD CONSTRAINT "stock_pickings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_pickings" ADD CONSTRAINT "stock_pickings_backorder_of_id_stock_pickings_id_fk" FOREIGN KEY ("backorder_of_id") REFERENCES "public"."stock_pickings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_pickings" ADD CONSTRAINT "stock_pickings_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_pickings" ADD CONSTRAINT "stock_pickings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;