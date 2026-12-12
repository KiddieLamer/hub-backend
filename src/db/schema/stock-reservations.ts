import { pgTable, uuid, varchar, integer, timestamp, index } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogItems } from './catalog-items'
import { catalogLocations } from './catalog-locations'
import { users } from './users'

/**
 * Reservasi stok (P2-catalog): kuantitas item (opsional per lokasi) yang
 * dijaga dari mutasi keluar lain sampai released/consumed. Reference
 * longgar (type + id) — pemilik reservasi (POS/booking/manual) bukan FK.
 */
export const stockReservations = pgTable('stock_reservations', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  itemId: uuid('item_id').references(() => catalogItems.id, { onDelete: 'restrict' }).notNull(),
  locationId: uuid('location_id').references(() => catalogLocations.id, { onDelete: 'set null' }),
  quantity: integer('quantity').notNull(),
  status: varchar('status', { length: 20 }).default('active').notNull(), // active | released | consumed
  referenceType: varchar('reference_type', { length: 30 }).default('manual').notNull(),
  referenceId: uuid('reference_id'),
  expiresAt: timestamp('expires_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('stock_reservations_tenant_item_status_idx').on(table.tenantId, table.itemId, table.status),
])

export type StockReservation = typeof stockReservations.$inferSelect
export type NewStockReservation = typeof stockReservations.$inferInsert
