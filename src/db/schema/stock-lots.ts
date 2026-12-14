import { pgTable, uuid, varchar, date, integer, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { catalogItems } from './catalog-items'
import { catalogLocations } from './catalog-locations'

/**
 * Stok per lot/batch dan per nomor seri (Serial/Lot tracking ala
 * Odoo). Lot biasa: serial_number null, quantity agregat per
 * (item, lokasi, lot_code). Serial: satu baris per unit, quantity 1,
 * lot_code = nomor seri.
 */
export const stockLots = pgTable('stock_lots', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  itemId: uuid('item_id').references(() => catalogItems.id, { onDelete: 'cascade' }).notNull(),
  locationId: uuid('location_id').references(() => catalogLocations.id, { onDelete: 'set null' }),
  lotCode: varchar('lot_code', { length: 100 }).notNull(),
  serialNumber: varchar('serial_number', { length: 100 }),
  quantity: integer('quantity').default(0).notNull(),
  expiryDate: date('expiry_date'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('stock_lots_tenant_item_serial_uq')
    .on(table.tenantId, table.serialNumber)
    .where(sql`${table.serialNumber} is not null`),
  index('stock_lots_tenant_item_idx').on(table.tenantId, table.itemId),
])

export type StockLot = typeof stockLots.$inferSelect
export type NewStockLot = typeof stockLots.$inferInsert
