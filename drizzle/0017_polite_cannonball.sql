CREATE TABLE "catalog_amenities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"name" varchar(255) NOT NULL,
	"category" integer NOT NULL,
	"icon" varchar(80) DEFAULT 'Sparkles' NOT NULL,
	"code" varchar(50) NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "catalog_amenities" ADD CONSTRAINT "catalog_amenities_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_amenities_tenant_code_uniq" ON "catalog_amenities" USING btree ("tenant_id","code");