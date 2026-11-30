import { pgTable, uuid, varchar, text, decimal, timestamp } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'

/**
 * Lokasi/cabang milik tenant. Bukan field item — satu lokasi bisa dipakai
 * banyak item, dan satu item bisa dipetakan ke banyak lokasi lewat
 * catalogItemLocations.
 */
export const catalogLocations = pgTable('catalog_locations', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 150 }).notNull(),
  address: text('address').notNull(),
  latitude: decimal('latitude', { precision: 10, scale: 7 }),
  longitude: decimal('longitude', { precision: 10, scale: 7 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type CatalogLocation = typeof catalogLocations.$inferSelect
export type NewCatalogLocation = typeof catalogLocations.$inferInsert
