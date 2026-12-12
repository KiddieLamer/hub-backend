import { pgTable, uuid, integer, decimal, index } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { purchaseOrders } from './purchase-orders'
import { catalogItems } from './catalog-items'

/**
 * Lines PO kanonik (P1-catalog) di bawah purchase_orders.
 * quantityReceived hanya berubah lewat receiving GR (transaksional).
 */
export const poLines = pgTable('po_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  poId: uuid('po_id').references(() => purchaseOrders.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'restrict' }).notNull(),
  quantityOrdered: integer('quantity_ordered').notNull(),
  quantityReceived: integer('quantity_received').default(0).notNull(),
  unitCost: decimal('unit_cost', { precision: 15, scale: 2 }).notNull(),
  totalCost: decimal('total_cost', { precision: 15, scale: 2 }).notNull(),
}, (table) => [
  index('po_lines_tenant_po_idx').on(table.tenantId, table.poId),
])

export type PoLine = typeof poLines.$inferSelect
export type NewPoLine = typeof poLines.$inferInsert
