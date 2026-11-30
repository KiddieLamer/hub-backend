import { pgTable, uuid, integer, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { stockCounts } from './stock-counts'
import { catalogItems } from './catalog-items'

/** Baris opname: system_qty di-snapshot saat sesi dibuka, physical_qty diisi user. */
export const stockCountLines = pgTable(
  'stock_count_lines',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    countId: uuid('count_id').references(() => stockCounts.id, { onDelete: 'cascade' }).notNull(),
    itemId: uuid('item_id').references(() => catalogItems.id, { onDelete: 'cascade' }).notNull(),
    systemQty: integer('system_qty').notNull(),
    physicalQty: integer('physical_qty'),
    variance: integer('variance').default(0).notNull(),
    notes: text('notes'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('stock_count_lines_uniq').on(table.countId, table.itemId)],
)

export type StockCountLine = typeof stockCountLines.$inferSelect
export type NewStockCountLine = typeof stockCountLines.$inferInsert
