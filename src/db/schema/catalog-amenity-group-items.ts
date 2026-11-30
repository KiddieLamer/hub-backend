import { pgTable, uuid, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogAmenityGroups } from './catalog-amenity-groups'
import { catalogAmenities } from './catalog-amenities'

/** Isi group: relasi many-to-many group ↔ amenity preset. */
export const catalogAmenityGroupItems = pgTable(
  'catalog_amenity_group_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    groupId: uuid('group_id').references(() => catalogAmenityGroups.id, { onDelete: 'cascade' }).notNull(),
    amenityId: uuid('amenity_id').references(() => catalogAmenities.id, { onDelete: 'cascade' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('catalog_amenity_group_items_uniq').on(table.groupId, table.amenityId)],
)

export type CatalogAmenityGroupItem = typeof catalogAmenityGroupItems.$inferSelect
export type NewCatalogAmenityGroupItem = typeof catalogAmenityGroupItems.$inferInsert
