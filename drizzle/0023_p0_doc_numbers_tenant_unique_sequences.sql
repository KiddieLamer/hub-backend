CREATE TABLE "document_sequences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"doc_type" varchar(20) NOT NULL,
	"period" varchar(7) NOT NULL,
	"last_number" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "document_sequences_tenant_type_period_unique" UNIQUE("tenant_id","doc_type","period")
);
--> statement-breakpoint
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_invoice_number_unique";--> statement-breakpoint
ALTER TABLE "payments_received" DROP CONSTRAINT "payments_received_payment_number_unique";--> statement-breakpoint
ALTER TABLE "quotations" DROP CONSTRAINT "quotations_quotation_number_unique";--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
UPDATE "payments_received" SET "tenant_id" = "invoices"."tenant_id" FROM "invoices" WHERE "invoices"."id" = "payments_received"."invoice_id";--> statement-breakpoint
ALTER TABLE "payments_received" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "voided_at" timestamp;--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "voided_by" uuid;--> statement-breakpoint
ALTER TABLE "payments_received" ADD COLUMN "void_reason" text;--> statement-breakpoint
ALTER TABLE "document_sequences" ADD CONSTRAINT "document_sequences_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments_received" ADD CONSTRAINT "payments_received_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments_received" ADD CONSTRAINT "payments_received_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenant_number_unique" UNIQUE("tenant_id","invoice_number");--> statement-breakpoint
ALTER TABLE "payments_received" ADD CONSTRAINT "payments_tenant_number_unique" UNIQUE("tenant_id","payment_number");--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_tenant_number_unique" UNIQUE("tenant_id","quotation_number");--> statement-breakpoint
INSERT INTO "document_sequences" ("tenant_id", "doc_type", "period", "last_number")
SELECT "tenant_id", 'invoice', substr("invoice_number", 5, 7), MAX(split_part("invoice_number", '-', 3)::int)
FROM "invoices"
WHERE "invoice_number" ~ '^INV-[0-9]{4}-[0-9]{2}-[0-9]+$'
GROUP BY "tenant_id", substr("invoice_number", 5, 7)
ON CONFLICT ("tenant_id", "doc_type", "period") DO NOTHING;