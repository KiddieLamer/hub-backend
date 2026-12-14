CREATE TABLE "pos_table_bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"table_id" uuid NOT NULL,
	"name" varchar(255) NOT NULL,
	"phone" varchar(50),
	"starts_at" timestamp NOT NULL,
	"guests" integer DEFAULT 0 NOT NULL,
	"status" varchar(30) DEFAULT 'booked' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "enable_tips" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "enable_preparation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_configs" ADD COLUMN "self_order_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sale_lines" ADD COLUMN "course" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "kitchen_stage" varchar(30) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "next_course" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "tip_amount" numeric(15, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_table_bookings" ADD CONSTRAINT "pos_table_bookings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_table_bookings" ADD CONSTRAINT "pos_table_bookings_table_id_pos_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."pos_tables"("id") ON DELETE cascade ON UPDATE no action;