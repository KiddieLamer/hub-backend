import { pgTable, uuid, boolean, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogItems } from './catalog-items'
import { catalogLocations } from './catalog-locations'

/** Relasi many-to-many: item katalog <-> lokasi/cabang tenant. */
export const catalogItemLocations = pgTable(
  'catalog_item_locations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    itemId: uuid('item_id').references(() => catalogItems.id, { onDelete: 'cascade' }).notNull(),
    locationId: uuid('location_id').references(() => catalogLocations.id, { onDelete: 'cascade' }).notNull(),
    isPrimary: boolean('is_primary').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('catalog_item_locations_uniq').on(table.itemId, table.locationId)],
)

export type CatalogItemLocation = typeof catalogItemLocations.$inferSelect
export type NewCatalogItemLocation = typeof catalogItemLocations.$inferInsert
