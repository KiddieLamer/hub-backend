CREATE TABLE "catalog_amenity_group_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"amenity_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_amenity_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" varchar(150) NOT NULL,
	"code" varchar(50),
	"description" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_item_amenity_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "catalog_amenity_group_items" ADD CONSTRAINT "catalog_amenity_group_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_amenity_group_items" ADD CONSTRAINT "catalog_amenity_group_items_group_id_catalog_amenity_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."catalog_amenity_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_amenity_group_items" ADD CONSTRAINT "catalog_amenity_group_items_amenity_id_catalog_amenities_id_fk" FOREIGN KEY ("amenity_id") REFERENCES "public"."catalog_amenities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_amenity_groups" ADD CONSTRAINT "catalog_amenity_groups_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_item_amenity_groups" ADD CONSTRAINT "catalog_item_amenity_groups_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_item_amenity_groups" ADD CONSTRAINT "catalog_item_amenity_groups_item_id_catalog_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_item_amenity_groups" ADD CONSTRAINT "catalog_item_amenity_groups_group_id_catalog_amenity_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."catalog_amenity_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_amenity_group_items_uniq" ON "catalog_amenity_group_items" USING btree ("group_id","amenity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_amenity_groups_tenant_code_uniq" ON "catalog_amenity_groups" USING btree ("tenant_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_item_amenity_groups_uniq" ON "catalog_item_amenity_groups" USING btree ("item_id","group_id");