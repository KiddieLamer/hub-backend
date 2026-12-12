CREATE TABLE "analytic_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" varchar(50) NOT NULL,
	"name" varchar(255) NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "analytic_accounts_tenant_code_unique" UNIQUE("tenant_id","code")
);
--> statement-breakpoint
ALTER TABLE "journal_lines" ADD COLUMN "analytic_account_id" uuid;--> statement-breakpoint
ALTER TABLE "analytic_accounts" ADD CONSTRAINT "analytic_accounts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_analytic_account_id_analytic_accounts_id_fk" FOREIGN KEY ("analytic_account_id") REFERENCES "public"."analytic_accounts"("id") ON DELETE set null ON UPDATE no action;