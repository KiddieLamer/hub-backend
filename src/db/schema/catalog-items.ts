import { pgTable, uniqueIndex, uuid, varchar, text, boolean, decimal, integer, timestamp, jsonb } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { catalogCategories } from './catalog-categories'

export const catalogItems = pgTable('catalog_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  itemCode: varchar('item_code', { length: 100 }).notNull(),
  barcode: varchar('barcode', { length: 100 }),
  name: varchar('name', { length: 255 }).notNull(),
  type: varchar('type', { length: 50 }).notNull(),
  categoryId: uuid('category_id').references(() => catalogCategories.id, { onDelete: 'set null' }),
  description: text('description'),
  price: decimal('price', { precision: 15, scale: 2 }).notNull(),
  costPrice: decimal('cost_price', { precision: 15, scale: 2 }).default('0.00').notNull(),
  unit: varchar('unit', { length: 50 }).default('pcs').notNull(),
  isTrackInventory: boolean('is_track_inventory').default(false).notNull(),
  trackSerial: boolean('track_serial').default(false).notNull(),
  stockQuantity: integer('stock_quantity').default(0).notNull(),
  minQty: integer('min_qty'),
  maxQty: integer('max_qty'),
  status: varchar('status', { length: 20 }).default('active').notNull(),
  imageUrl: text('image_url'),
  /** Semua gambar item; elemen pertama = gambar utama (cover). */
  imageUrls: jsonb('image_urls').$type<string[]>().default([]).notNull(),
  saleWarn: varchar('sale_warn', { length: 20 }).default('none').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [uniqueIndex('catalog_items_tenant_code_unique').on(table.tenantId, table.itemCode)])

export type CatalogItem = typeof catalogItems.$inferSelect
export type NewCatalogItem = typeof catalogItems.$inferInsert
