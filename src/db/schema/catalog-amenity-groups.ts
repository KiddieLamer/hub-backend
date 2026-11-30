import { pgTable, uuid, varchar, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'

/** Group amenity yang bisa dipakai ulang oleh banyak item. */
export const catalogAmenityGroups = pgTable(
  'catalog_amenity_groups',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    name: varchar('name', { length: 150 }).notNull(),
    code: varchar('code', { length: 50 }),
    description: text('description'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('catalog_amenity_groups_tenant_code_uniq').on(table.tenantId, table.code)],
)

export type CatalogAmenityGroup = typeof catalogAmenityGroups.$inferSelect
export type NewCatalogAmenityGroup = typeof catalogAmenityGroups.$inferInsert
