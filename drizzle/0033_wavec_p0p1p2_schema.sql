CREATE TABLE "pos_sale_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"pos_sale_id" uuid NOT NULL,
	"catalog_item_id" uuid NOT NULL,
	"location_id" uuid,
	"reservation_id" uuid,
	"stock_movement_id" uuid,
	"quantity" integer NOT NULL,
	"unit_price" numeric(15, 2) NOT NULL,
	"unit_cost" numeric(15, 2) DEFAULT '0.00' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos_sales" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"sale_number" varchar(100) NOT NULL,
	"client_id" uuid,
	"sold_by" uuid NOT NULL,
	"payment_method" varchar(30) DEFAULT 'cash' NOT NULL,
	"total" numeric(15, 2) DEFAULT '0.00' NOT NULL,
	"status" varchar(20) DEFAULT 'posted' NOT NULL,
	"sold_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "pos_sales_tenant_number_unique" UNIQUE("tenant_id","sale_number")
);
--> statement-breakpoint
ALTER TABLE "assets" DROP CONSTRAINT "assets_asset_code_unique";--> statement-breakpoint
ALTER TABLE "assets" DROP CONSTRAINT "assets_serial_number_unique";--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_project_code_unique";--> statement-breakpoint
ALTER TABLE "support_tickets" DROP CONSTRAINT "support_tickets_ticket_number_unique";--> statement-breakpoint
ALTER TABLE "asset_logs" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "asset_maintenances" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "kanban_columns" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "kanban_columns" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "project_members" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "project_members" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "project_milestones" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "project_milestones" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "task_assignees" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "task_comments" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "task_comments" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "task_tag_mappings" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "task_tags" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "task_tags" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
UPDATE "tasks" t SET tenant_id = pr.tenant_id FROM projects pr WHERE pr.id = t.project_id;
--> statement-breakpoint
UPDATE "kanban_columns" c SET tenant_id = pr.tenant_id FROM projects pr WHERE pr.id = c.project_id;
--> statement-breakpoint
UPDATE "project_members" m SET tenant_id = pr.tenant_id FROM projects pr WHERE pr.id = m.project_id;
--> statement-breakpoint
UPDATE "project_milestones" m SET tenant_id = pr.tenant_id FROM projects pr WHERE pr.id = m.project_id;
--> statement-breakpoint
UPDATE "task_tags" t SET tenant_id = pr.tenant_id FROM projects pr WHERE pr.id = t.project_id;
--> statement-breakpoint
UPDATE "task_comments" c SET tenant_id = t.tenant_id FROM tasks t WHERE t.id = c.task_id;
--> statement-breakpoint
UPDATE "task_assignees" a SET tenant_id = t.tenant_id FROM tasks t WHERE t.id = a.task_id;
--> statement-breakpoint
UPDATE "task_tag_mappings" m SET tenant_id = t.tenant_id FROM tasks t WHERE t.id = m.task_id;
--> statement-breakpoint
UPDATE "asset_logs" l SET tenant_id = a.tenant_id FROM assets a WHERE a.id = l.asset_id;
--> statement-breakpoint
UPDATE "asset_maintenances" m SET tenant_id = a.tenant_id FROM assets a WHERE a.id = m.asset_id;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD CONSTRAINT "pos_sale_lines_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD CONSTRAINT "pos_sale_lines_pos_sale_id_pos_sales_id_fk" FOREIGN KEY ("pos_sale_id") REFERENCES "public"."pos_sales"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD CONSTRAINT "pos_sale_lines_catalog_item_id_catalog_items_id_fk" FOREIGN KEY ("catalog_item_id") REFERENCES "public"."catalog_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD CONSTRAINT "pos_sale_lines_location_id_catalog_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."catalog_locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD CONSTRAINT "pos_sale_lines_reservation_id_stock_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."stock_reservations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD CONSTRAINT "pos_sale_lines_stock_movement_id_stock_movements_id_fk" FOREIGN KEY ("stock_movement_id") REFERENCES "public"."stock_movements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_sold_by_users_id_fk" FOREIGN KEY ("sold_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_logs" ADD CONSTRAINT "asset_logs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_maintenances" ADD CONSTRAINT "asset_maintenances_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kanban_columns" ADD CONSTRAINT "kanban_columns_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_milestones" ADD CONSTRAINT "project_milestones_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_assignees" ADD CONSTRAINT "task_assignees_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_comments" ADD CONSTRAINT "task_comments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_tag_mappings" ADD CONSTRAINT "task_tag_mappings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_tags" ADD CONSTRAINT "task_tags_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assets_tenant_serial_uq" ON "assets" USING btree ("tenant_id","serial_number") WHERE "assets"."serial_number" is not null and "assets"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "support_tickets_tenant_number_uq" ON "support_tickets" USING btree ("tenant_id","ticket_number") WHERE "support_tickets"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_tenant_code_unique" UNIQUE("tenant_id","asset_code");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_tenant_code_unique" UNIQUE("tenant_id","project_code");--> statement-breakpoint
ALTER TABLE "task_assignees" ADD CONSTRAINT "task_assignees_task_user_unique" UNIQUE("task_id","user_id");--> statement-breakpoint
ALTER TABLE "task_tag_mappings" ADD CONSTRAINT "task_tag_mappings_task_tag_unique" UNIQUE("task_id","tag_id");
--> statement-breakpoint
ALTER TABLE "asset_logs" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "asset_maintenances" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "kanban_columns" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "project_members" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "project_milestones" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_assignees" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_comments" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_tag_mappings" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_tags" ALTER COLUMN "tenant_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "tenant_id" SET NOT NULL;