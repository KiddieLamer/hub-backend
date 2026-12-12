ALTER TABLE "stock_movements" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
UPDATE "stock_movements" SET "tenant_id" = "catalog_items"."tenant_id" FROM "catalog_items" WHERE "catalog_items"."id" = "stock_movements"."catalog_item_id";--> statement-breakpoint
ALTER TABLE "stock_movements" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;