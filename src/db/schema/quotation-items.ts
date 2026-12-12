import { pgTable, uuid, varchar, text, decimal, timestamp } from 'drizzle-orm/pg-core'
import { quotations } from './quotations'
import { catalogItems } from './catalog-items'
import { financeTaxCodes } from './finance-extras'

export const quotationItems = pgTable('quotation_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  quotationId: uuid('quotation_id').references(() => quotations.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'set null' }),
  itemName: varchar('item_name', { length: 255 }).notNull(),
  description: text('description'),
  quantity: decimal('quantity', { precision: 10, scale: 2 }).notNull(),
  unit: varchar('unit', { length: 50 }).default('pcs').notNull(),
  unitPrice: decimal('unit_price', { precision: 15, scale: 2 }).notNull(),
  unitCostPrice: decimal('unit_cost_price', { precision: 15, scale: 2 }).default('0.00').notNull(),
  totalPrice: decimal('total_price', { precision: 15, scale: 2 }).notNull(),
  // Snapshot pajak per line (P1), disalin ke invoice_items saat konversi.
  taxCodeId: uuid('tax_code_id').references(() => financeTaxCodes.id, { onDelete: 'set null' }),
  taxCodeSnapshot: varchar('tax_code_snapshot', { length: 50 }),
  taxRateSnapshot: decimal('tax_rate_snapshot', { precision: 5, scale: 2 }),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type QuotationItem = typeof quotationItems.$inferSelect
export type NewQuotationItem = typeof quotationItems.$inferInsert
