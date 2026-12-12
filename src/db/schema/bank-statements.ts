import { pgTable, uuid, varchar, text, date, decimal, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { users } from './users'
import { journalEntries } from './journal'

/**
 * T-BANK-2 — Bank statement import tahap pertama. Keputusan teradopsi
 * 12 Des 2026: B1 impor lewat payload lines (parser CSV menyusul di
 * lapisan UI); B2 jurnal bank memakai akun kas existing `1001` (label
 * bank hanya teks); B3 setiap line terposting ke akun penampungan
 * `1009` sampai matching T-BANK-3. Statement/line tidak pernah
 * dihapus lewat API; koreksi jurnal hanya lewat reversal existing.
 */
export const bankStatements = pgTable('bank_statements', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  statementNumber: varchar('statement_number', { length: 100 }).notNull(),
  bankName: varchar('bank_name', { length: 255 }),
  accountNumber: varchar('account_number', { length: 100 }),
  periodStart: date('period_start').notNull(),
  periodEnd: date('period_end').notNull(),
  sourceFileName: varchar('source_file_name', { length: 255 }),
  externalRef: varchar('external_ref', { length: 100 }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('bank_statements_tenant_number_unique').on(table.tenantId, table.statementNumber),
])

export type BankStatement = typeof bankStatements.$inferSelect
export type NewBankStatement = typeof bankStatements.$inferInsert

export const bankStatementLines = pgTable('bank_statement_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  statementId: uuid('statement_id').references(() => bankStatements.id, { onDelete: 'cascade' }).notNull(),
  lineDate: date('line_date').notNull(),
  description: text('description').notNull(),
  // Bertanda: positif = uang masuk, negatif = uang keluar (skala-2).
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  reference: varchar('reference', { length: 100 }),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  // T-BANK-3: jurnal existing yang direkonsiliasi dengan line ini
  // (umumnya jurnal invoice_payment). Satu jurnal hanya boleh
  // ter-match ke satu line (unique parsial di bawah).
  matchedJournalEntryId: uuid('matched_journal_entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  matchedClearingEntryId: uuid('matched_clearing_entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  matchedAt: timestamp('matched_at'),
  matchedBy: uuid('matched_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('bank_statement_lines_one_match_uq')
    .on(table.matchedJournalEntryId)
    .where(sql`${table.matchedJournalEntryId} is not null`),
])

export type BankStatementLine = typeof bankStatementLines.$inferSelect
export type NewBankStatementLine = typeof bankStatementLines.$inferInsert
