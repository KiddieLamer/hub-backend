import { pgTable, uuid, varchar, date, decimal, timestamp, unique } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { assets } from './assets'
import { journalEntries } from './journal'

/**
 * Baris jadwal penyusutan per aset per periode (padanan Depreciation
 * Board Odoo). Draft dibuat oleh generate; posting menerbitkan
 * jurnal Dr Beban Penyusutan / Cr Akumulasi Penyusutan.
 */
export const assetDepreciationLines = pgTable('asset_depreciation_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  assetId: uuid('asset_id').references(() => assets.id, { onDelete: 'cascade' }).notNull(),
  period: varchar('period', { length: 7 }).notNull(), // YYYY-MM
  scheduledDate: date('scheduled_date').notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  status: varchar('status', { length: 20 }).default('draft').notNull(), // draft | posted
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  postedAt: timestamp('posted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('asset_depreciation_asset_period_unique').on(table.assetId, table.period),
])

export type AssetDepreciationLine = typeof assetDepreciationLines.$inferSelect
export type NewAssetDepreciationLine = typeof assetDepreciationLines.$inferInsert
