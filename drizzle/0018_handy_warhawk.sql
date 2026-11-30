CREATE TABLE "catalog_recipe_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"recipe_id" uuid NOT NULL,
	"component_type" varchar(20) DEFAULT 'asset' NOT NULL,
	"asset_id" uuid,
	"manual_name" varchar(255),
	"manual_category" varchar(100),
	"manual_unit" varchar(50) DEFAULT 'pcs',
	"manual_unit_cost" numeric(15, 2) DEFAULT '0.00',
	"quantity" numeric(12, 4) DEFAULT '1' NOT NULL,
	"quantity_unit" varchar(50) DEFAULT 'pcs',
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_recipes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"name" varchar(255) NOT NULL,
	"output_qty" numeric(12, 4) DEFAULT '1' NOT NULL,
	"output_unit" varchar(50) DEFAULT 'pcs' NOT NULL,
	"recipe_mode" varchar(20) DEFAULT 'active' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"linked_to" uuid,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "catalog_recipe_lines" ADD CONSTRAINT "catalog_recipe_lines_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_recipe_lines" ADD CONSTRAINT "catalog_recipe_lines_recipe_id_catalog_recipes_id_fk" FOREIGN KEY ("recipe_id") REFERENCES "public"."catalog_recipes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_recipe_lines" ADD CONSTRAINT "catalog_recipe_lines_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_recipes" ADD CONSTRAINT "catalog_recipes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_recipes" ADD CONSTRAINT "catalog_recipes_product_id_catalog_items_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."catalog_items"("id") ON DELETE cascade ON UPDATE no action;