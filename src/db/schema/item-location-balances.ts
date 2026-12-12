import { pgTable, uuid, integer, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogItems } from './catalog-items'
import { catalogLocations } from './catalog-locations'

/**
 * Saldo stok per lokasi (P2-catalog). Saldo tunai tetap
 * `catalog_items.stock_quantity`; tabel ini adalah rinciannya per lokasi —
 * selisih total terhadap Σ di sini adalah stok "belum teralokasi lokasi".
 */
export const itemLocationBalances = pgTable('item_location_balances', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  itemId: uuid('item_id').references(() => catalogItems.id, { onDelete: 'restrict' }).notNull(),
  locationId: uuid('location_id').references(() => catalogLocations.id, { onDelete: 'restrict' }).notNull(),
  quantity: integer('quantity').default(0).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('item_location_balances_tenant_item_loc_unique').on(table.tenantId, table.itemId, table.locationId),
])

export type ItemLocationBalance = typeof itemLocationBalances.$inferSelect
export type NewItemLocationBalance = typeof itemLocationBalances.$inferInsert
