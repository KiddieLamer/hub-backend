import { pgTable, uuid, integer, text, index } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { goodsReceipts } from './goods-receipts'
import { poLines } from './po-lines'
import { catalogItems } from './catalog-items'

/**
 * Lines penerimaan barang (P1-catalog): satu baris per po_line yang diterima
 * pada GR ini. Immutable sesudah dibuat — koreksi lewat movement penyesuaian.
 */
export const goodsReceiptLines = pgTable('goods_receipt_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  grId: uuid('gr_id').references(() => goodsReceipts.id, { onDelete: 'cascade' }).notNull(),
  poLineId: uuid('po_line_id').references(() => poLines.id, { onDelete: 'restrict' }).notNull(),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'restrict' }).notNull(),
  quantityReceived: integer('quantity_received').notNull(),
  notes: text('notes'),
}, (table) => [
  index('goods_receipt_lines_tenant_gr_idx').on(table.tenantId, table.grId),
])

export type GoodsReceiptLine = typeof goodsReceiptLines.$inferSelect
export type NewGoodsReceiptLine = typeof goodsReceiptLines.$inferInsert
