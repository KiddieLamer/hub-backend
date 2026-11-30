import { pgTable, uuid, varchar, integer, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'

/** Amenity preset milik tenant — bisa ditambah/diedit, bukan hardcode frontend. */
export const catalogAmenities = pgTable(
  'catalog_amenities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    number: integer('number').notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    category: integer('category').notNull(),
    icon: varchar('icon', { length: 80 }).default('Sparkles').notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('catalog_amenities_tenant_code_uniq').on(table.tenantId, table.code)],
)

export type CatalogAmenity = typeof catalogAmenities.$inferSelect
export type NewCatalogAmenity = typeof catalogAmenities.$inferInsert
