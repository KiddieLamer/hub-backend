import { pgTable, uuid, varchar, text, date, decimal, timestamp, boolean, unique, uniqueIndex, index, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { users } from './users'
import { clients } from './clients'
import { financeTaxCodes } from './finance-extras'
import { analyticAccounts } from './analytic-accounts'

/**
 * P2 — pencatatan akuntansi dasar (proyeksi jurnal dari peristiwa invoice/payment).
 * Entri terposting immutable; koreksi hanya lewat entri reversal. Lihat
 * docs/ranpo-hub-crm-finance-flow.md §5.
 */
export const accounts = pgTable('accounts', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  code: varchar('code', { length: 20 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  type: varchar('type', { length: 30 }).notNull(), // receivable | cash | revenue | tax_payable
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('accounts_tenant_code_unique').on(table.tenantId, table.code),
])

export type Account = typeof accounts.$inferSelect
export type NewAccount = typeof accounts.$inferInsert
export type AccountType = 'receivable' | 'cash' | 'revenue' | 'tax_payable' | 'inventory' | 'payable' | 'expense' | 'fixed_asset' | 'accumulated_depreciation'

export const journalEntries = pgTable('journal_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  journalNumber: varchar('journal_number', { length: 100 }).notNull(),
  entryDate: date('entry_date').notNull(),
  sourceType: varchar('source_type', { length: 30 }).notNull(), // invoice_issued | invoice_payment | payment_void | invoice_cancel
  sourceId: uuid('source_id').notNull(),
  sourceNumber: varchar('source_number', { length: 100 }),
  reversalOfId: uuid('reversal_of_id').references((): AnyPgColumn => journalEntries.id, { onDelete: 'set null' }),
  reversedById: uuid('reversed_by_id').references((): AnyPgColumn => journalEntries.id, { onDelete: 'set null' }),
  memo: text('memo'),
  prevHash: varchar('prev_hash', { length: 64 }),
  entryHash: varchar('entry_hash', { length: 64 }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  numberUq: unique('journal_entries_tenant_number_unique').on(table.tenantId, table.journalNumber),
  // Satu entri non-reversal per peristiwa sumber (idempotensi posting).
  // Pengecualian pos_sale_refund: refund parsial boleh berkali-kali
  // per penjualan (baris sale dikunci FOR UPDATE sebagai penjaga).
  sourceUq: uniqueIndex('journal_entries_source_uq')
    .on(table.tenantId, table.sourceType, table.sourceId)
    .where(sql`${table.reversalOfId} is null and ${table.sourceType} <> 'pos_sale_refund'`),
  // Satu reversal per entri asal.
  reversalUq: uniqueIndex('journal_entries_reversal_uq')
    .on(table.tenantId, table.reversalOfId)
    .where(sql`${table.reversalOfId} is not null`),
  tenantDateIdx: index('journal_entries_tenant_date_idx').on(table.tenantId, table.entryDate),
}))

export type JournalEntry = typeof journalEntries.$inferSelect
export type NewJournalEntry = typeof journalEntries.$inferInsert

export const journalLines = pgTable('journal_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id, { onDelete: 'cascade' }).notNull(),
  accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'restrict' }).notNull(),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'set null' }),
  taxCodeId: uuid('tax_code_id').references(() => financeTaxCodes.id, { onDelete: 'set null' }),
  analyticAccountId: uuid('analytic_account_id').references(() => analyticAccounts.id, { onDelete: 'set null' }),
  debit: decimal('debit', { precision: 15, scale: 2 }).default('0.00').notNull(),
  credit: decimal('credit', { precision: 15, scale: 2 }).default('0.00').notNull(),
  description: text('description'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  tenantEntryIdx: index('journal_lines_tenant_entry_idx').on(table.tenantId, table.journalEntryId),
}))

export type JournalLine = typeof journalLines.$inferSelect
export type NewJournalLine = typeof journalLines.$inferInsert
