import { pgTable, uuid, varchar, text, decimal, timestamp } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogRecipes } from './catalog-recipes'
import { assets } from './assets'

/** Komponen recipe: asset (dari modul Assets), manual, atau suggested. */
export const catalogRecipeLines = pgTable('catalog_recipe_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  recipeId: uuid('recipe_id').references(() => catalogRecipes.id, { onDelete: 'cascade' }).notNull(),
  componentType: varchar('component_type', { length: 20 }).default('asset').notNull(),
  assetId: uuid('asset_id').references(() => assets.id, { onDelete: 'set null' }),
  manualName: varchar('manual_name', { length: 255 }),
  manualCategory: varchar('manual_category', { length: 100 }),
  manualUnit: varchar('manual_unit', { length: 50 }).default('pcs'),
  manualUnitCost: decimal('manual_unit_cost', { precision: 15, scale: 2 }).default('0.00'),
  quantity: decimal('quantity', { precision: 12, scale: 4 }).default('1').notNull(),
  quantityUnit: varchar('quantity_unit', { length: 50 }).default('pcs'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type CatalogRecipeLine = typeof catalogRecipeLines.$inferSelect
export type NewCatalogRecipeLine = typeof catalogRecipeLines.$inferInsert
