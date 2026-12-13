ALTER TABLE "tenants" ADD COLUMN "doc_layout" varchar(20) DEFAULT 'light' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "doc_primary_color" varchar(7) DEFAULT '#714B67' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "doc_secondary_color" varchar(7) DEFAULT '#111827' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "doc_tagline" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "doc_footer" text;