ALTER TABLE "bank_statement_lines" ADD COLUMN "matched_journal_entry_id" uuid;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD COLUMN "matched_at" timestamp;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD COLUMN "matched_by" uuid;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_matched_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("matched_journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_matched_by_users_id_fk" FOREIGN KEY ("matched_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bank_statement_lines_one_match_uq" ON "bank_statement_lines" USING btree ("matched_journal_entry_id") WHERE "bank_statement_lines"."matched_journal_entry_id" is not null;