ALTER TABLE "catalog_items" DROP CONSTRAINT "catalog_items_item_code_unique";--> statement-breakpoint
ALTER TABLE "goods_receipts" DROP CONSTRAINT "goods_receipts_gr_number_unique";--> statement-breakpoint
ALTER TABLE "pos" DROP CONSTRAINT "pos_po_number_unique";--> statement-breakpoint
ALTER TABLE "purchase_orders" DROP CONSTRAINT "purchase_orders_po_number_unique";--> statement-breakpoint
ALTER TABLE "purchase_requests" DROP CONSTRAINT "purchase_requests_pr_number_unique";--> statement-breakpoint
ALTER TABLE "suppliers" DROP CONSTRAINT "suppliers_supplier_code_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_items_tenant_code_unique" ON "catalog_items" USING btree ("tenant_id","item_code");--> statement-breakpoint
CREATE UNIQUE INDEX "goods_receipts_tenant_number_unique" ON "goods_receipts" USING btree ("tenant_id","gr_number");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_tenant_number_unique" ON "pos" USING btree ("tenant_id","po_number");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_orders_tenant_number_unique" ON "purchase_orders" USING btree ("tenant_id","po_number");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_requests_tenant_number_unique" ON "purchase_requests" USING btree ("tenant_id","pr_number");--> statement-breakpoint
CREATE UNIQUE INDEX "suppliers_tenant_code_unique" ON "suppliers" USING btree ("tenant_id","supplier_code");