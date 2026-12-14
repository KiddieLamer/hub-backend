CREATE TABLE "payroll_work_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"payroll_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"work_type" varchar(20) NOT NULL,
	"work_date" date NOT NULL,
	"duration_days" numeric(10, 2) DEFAULT '0.00' NOT NULL,
	"duration_hours" numeric(10, 2) DEFAULT '0.00' NOT NULL,
	"amount" numeric(15, 2),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payroll_work_entries" ADD CONSTRAINT "payroll_work_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_work_entries" ADD CONSTRAINT "payroll_work_entries_payroll_id_payrolls_id_fk" FOREIGN KEY ("payroll_id") REFERENCES "public"."payrolls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_work_entries" ADD CONSTRAINT "payroll_work_entries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;