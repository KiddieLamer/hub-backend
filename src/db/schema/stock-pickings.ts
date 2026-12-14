import { pgTable, uuid, varchar, integer, date, timestamp, unique, jsonb } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { catalogItems } from './catalog-items'
import { catalogLocations } from './catalog-locations'
import { stockReservations } from './stock-reservations'
import { quotations } from './quotations'

/**
 * V1 Stock Picking (keputusan Q7): GR existing tetap satu-langkah;
 * picking dua-langkah berlaku untuk delivery/internal baru. State
 * picking diturunkan dari moves (bukan kolom yang ditulis tombol) —
 * kolom state di sini hanya jejak terakhir, pembacaan memakai compute.
 */
export const stockPickings = pgTable('stock_pickings', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  pickingNumber: varchar('picking_number', { length: 100 }).notNull(),
  type: varchar('type', { length: 20 }).notNull(), // receipt | delivery | internal
  origin: varchar('origin', { length: 100 }),
  quotationId: uuid('quotation_id').references(() => quotations.id, { onDelete: 'set null' }),
  partnerId: uuid('partner_id'),
  scheduledDate: date('scheduled_date'),
  backorderOfId: uuid('backorder_of_id').references((): any => stockPickings.id, { onDelete: 'set null' }),
  cancelledAt: timestamp('cancelled_at'),
  cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('stock_pickings_tenant_number_unique').on(table.tenantId, table.pickingNumber),
])

export type StockPicking = typeof stockPickings.$inferSelect
export type NewStockPicking = typeof stockPickings.$inferInsert

export const stockPickingMoves = pgTable('stock_picking_moves', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  pickingId: uuid('picking_id').references(() => stockPickings.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'restrict' }).notNull(),
  sourceLocationId: uuid('source_location_id').references(() => catalogLocations.id, { onDelete: 'set null' }),
  destinationLocationId: uuid('destination_location_id').references(() => catalogLocations.id, { onDelete: 'set null' }),
  reservationId: uuid('reservation_id').references(() => stockReservations.id, { onDelete: 'set null' }),
  quantityDemand: integer('quantity_demand').notNull(),
  quantityReserved: integer('quantity_reserved').default(0).notNull(),
  quantityDone: integer('quantity_done').default(0).notNull(),
  lotCode: varchar('lot_code', { length: 100 }),
  serialNumbers: jsonb('serial_numbers').$type<string[]>().default([]).notNull(),
  lotAllocations: jsonb('lot_allocations').$type<Array<{ lotId: string; lotCode: string; quantity: number }>>().default([]).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type StockPickingMove = typeof stockPickingMoves.$inferSelect
export type NewStockPickingMove = typeof stockPickingMoves.$inferInsert
