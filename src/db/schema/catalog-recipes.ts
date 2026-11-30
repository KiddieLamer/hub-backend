import { pgTable, uuid, varchar, text, decimal, boolean, timestamp } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogItems } from './catalog-items'

/** Recipe / Bill of Materials untuk menu produk — satu tenant, satu atau banyak recipe per item. */
export const catalogRecipes = pgTable('catalog_recipes', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  productId: uuid('product_id').references(() => catalogItems.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  outputQty: decimal('output_qty', { precision: 12, scale: 4 }).default('1').notNull(),
  outputUnit: varchar('output_unit', { length: 50 }).default('pcs').notNull(),
  recipeMode: varchar('recipe_mode', { length: 20 }).default('active').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  linkedTo: uuid('linked_to'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type CatalogRecipe = typeof catalogRecipes.$inferSelect
export type NewCatalogRecipe = typeof catalogRecipes.$inferInsert
