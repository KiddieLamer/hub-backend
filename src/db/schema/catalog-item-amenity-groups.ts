import { pgTable, uuid, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogItems } from './catalog-items'
import { catalogAmenityGroups } from './catalog-amenity-groups'

/** Item memakai banyak group amenity; perubahan group langsung terlihat di item. */
export const catalogItemAmenityGroups = pgTable(
  'catalog_item_amenity_groups',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    itemId: uuid('item_id').references(() => catalogItems.id, { onDelete: 'cascade' }).notNull(),
    groupId: uuid('group_id').references(() => catalogAmenityGroups.id, { onDelete: 'cascade' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('catalog_item_amenity_groups_uniq').on(table.itemId, table.groupId)],
)

export type CatalogItemAmenityGroup = typeof catalogItemAmenityGroups.$inferSelect
export type NewCatalogItemAmenityGroup = typeof catalogItemAmenityGroups.$inferInsert
