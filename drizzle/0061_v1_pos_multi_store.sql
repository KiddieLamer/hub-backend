CREATE TABLE "pos_stores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" varchar(255) NOT NULL,
	"address" varchar(500),
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "store_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "store_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_sessions" ADD COLUMN "store_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_stores" ADD CONSTRAINT "pos_stores_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_configs" ADD CONSTRAINT "pos_configs_store_id_pos_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."pos_stores"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_store_id_pos_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."pos_stores"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sessions" ADD CONSTRAINT "pos_sessions_store_id_pos_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."pos_stores"("id") ON DELETE set null ON UPDATE no action;-- Backfill: satu toko default per tenant yang sudah punya config/sesi/penjualan
INSERT INTO pos_stores (id, tenant_id, name)
SELECT gen_random_uuid(), tenant_id, 'Toko Utama'
FROM (
  SELECT tenant_id FROM pos_configs
  UNION SELECT tenant_id FROM pos_sessions
  UNION SELECT tenant_id FROM pos_sales
) t
WHERE NOT EXISTS (SELECT 1 FROM pos_stores ps WHERE ps.tenant_id = t.tenant_id);

UPDATE pos_configs pc SET store_id = ps.id
FROM pos_stores ps
WHERE ps.tenant_id = pc.tenant_id AND pc.store_id IS NULL;

UPDATE pos_sessions ses SET store_id = pc.store_id
FROM pos_configs pc
WHERE pc.tenant_id = ses.tenant_id AND ses.store_id IS NULL AND pc.store_id IS NOT NULL;

UPDATE pos_sales s SET store_id = pc.store_id
FROM pos_configs pc
WHERE pc.tenant_id = s.tenant_id AND s.store_id IS NULL AND pc.store_id IS NOT NULL;
