ALTER TABLE "payroll_profiles" DROP CONSTRAINT "payroll_profiles_user_id_unique";--> statement-breakpoint
ALTER TABLE "attendances" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "leave_types" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "overtime_requests" ADD COLUMN "amount" numeric(15, 2);--> statement-breakpoint
ALTER TABLE "overtime_requests" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "payroll_items" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "payroll_profiles" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "payrolls" ADD COLUMN "voided_at" timestamp;--> statement-breakpoint
ALTER TABLE "payrolls" ADD COLUMN "voided_by" uuid;--> statement-breakpoint
ALTER TABLE "payrolls" ADD COLUMN "void_reason" text;--> statement-breakpoint
ALTER TABLE "payrolls" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "shifts" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "payrolls" ADD CONSTRAINT "payrolls_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attendances_tenant_user_date_uq" ON "attendances" USING btree ("tenant_id","user_id","attendance_date") WHERE "attendances"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_profiles_tenant_user_uq" ON "payroll_profiles" USING btree ("tenant_id","user_id") WHERE "payroll_profiles"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "payrolls_tenant_user_period_uq" ON "payrolls" USING btree ("tenant_id","user_id","period_year","period_month") WHERE "payrolls"."deleted_at" is null;