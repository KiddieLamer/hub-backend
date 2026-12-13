import { pgTable, uuid, varchar, date, decimal, integer, timestamp, unique, uniqueIndex, index } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { vendors } from './vendors'
import { purchaseRequests } from './purchase-requests'
import { purchaseOrders } from './purchase-orders'
import { catalogItems } from './catalog-items'

/**
 * RFQ (Request for Quotation) pengadaan: satu RFQ per vendor, dibuat
 * dari PR yang sudah approved, dikirim ke vendor, penawaran vendor
 * dibandingkan, lalu yang terpilih dikonversi menjadi PO kanonis.
 * Akses endpoint khusus `procurement:write` (peran Purchase) — bukan
 * sekadar read umum.
 */
export const purchaseRfqs = pgTable('purchase_rfqs', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  rfqNumber: varchar('rfq_number', { length: 100 }).notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id, { onDelete: 'restrict' }).notNull(),
  buyerId: uuid('buyer_id').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  purchaseRequestId: uuid('purchase_request_id').references(() => purchaseRequests.id, { onDelete: 'set null' }),
  sourceDocument: varchar('source_document', { length: 100 }),
  deadline: date('deadline'),
  status: varchar('status', { length: 20 }).default('draft').notNull(), // draft | sent | converted | cancelled
  sentAt: timestamp('sent_at'),
  convertedAt: timestamp('converted_at'),
  convertedPoId: uuid('converted_po_id').references(() => purchaseOrders.id, { onDelete: 'set null' }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => [
  uniqueIndex('purchase_rfqs_tenant_number_unique').on(table.tenantId, table.rfqNumber),
])

export type PurchaseRfq = typeof purchaseRfqs.$inferSelect
export type NewPurchaseRfq = typeof purchaseRfqs.$inferInsert

export const rfqLines = pgTable('rfq_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  rfqId: uuid('rfq_id').references(() => purchaseRfqs.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'set null' }),
  itemName: varchar('item_name', { length: 255 }).notNull(),
  quantity: integer('quantity').notNull(),
  unitPrice: decimal('unit_price', { precision: 15, scale: 2 }).notNull(),
  totalCost: decimal('total_cost', { precision: 15, scale: 2 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('rfq_lines_tenant_rfq_idx').on(table.tenantId, table.rfqId),
])

export type RfqLine = typeof rfqLines.$inferSelect
export type NewRfqLine = typeof rfqLines.$inferInsert
