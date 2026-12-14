import { pgTable, uuid, varchar, text, decimal } from 'drizzle-orm/pg-core'
import { invoices } from './invoices'
import { catalogItems } from './catalog-items'
import { financeTaxCodes } from './finance-extras'

export const invoiceItems = pgTable('invoice_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'cascade' }).notNull(),
  originalItemId: uuid('original_item_id'),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'set null' }),
  itemName: varchar('item_name', { length: 255 }).notNull(),
  description: text('description'),
  quantity: decimal('quantity', { precision: 10, scale: 2 }).notNull(),
  unitPrice: decimal('unit_price', { precision: 15, scale: 2 }).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  // Snapshot pajak per line (P1): tarif/kode dibekukan saat dokumen dibuat
  // agar perubahan master finance_tax_codes tidak mengubah dokumen lama.
  taxCodeId: uuid('tax_code_id').references(() => financeTaxCodes.id, { onDelete: 'set null' }),
  taxCodeSnapshot: varchar('tax_code_snapshot', { length: 50 }),
  taxRateSnapshot: decimal('tax_rate_snapshot', { precision: 5, scale: 2 }),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
})

export type InvoiceItem = typeof invoiceItems.$inferSelect
export type NewInvoiceItem = typeof invoiceItems.$inferInsert
