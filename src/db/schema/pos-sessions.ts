import { pgTable, uuid, varchar, decimal, timestamp, boolean, unique, uniqueIndex, integer } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { catalogItems } from './catalog-items'
import { users } from './users'
import { accounts } from './journal'

/**
 * V1 POS Session (keputusan Q1–Q4 di docs/odoo-adoption/05-open-questions.md):
 * satu config implisit per tenant, satu sesi aktif (opening_control/
 * opened/closing_control) per tenant, jurnal per-sale dipertahankan.
 */
/** Toko/outlet (multi-store ala Odoo Shop): register POS menempel ke toko. */
export const posStores = pgTable('pos_stores', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  address: varchar('address', { length: 500 }),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type PosStore = typeof posStores.$inferSelect
export type NewPosStore = typeof posStores.$inferInsert

export const posConfigs = pgTable('pos_configs', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  cashRoundingIncrement: decimal('cash_rounding_increment', { precision: 15, scale: 2 }).default('0.00').notNull(),
  taxEnabled: boolean('tax_enabled').default(false).notNull(),
  taxRate: decimal('tax_rate', { precision: 5, scale: 2 }),
  businessType: varchar('business_type', { length: 20 }).default('retail').notNull(),
  enableFloorPlan: boolean('enable_floor_plan').default(false).notNull(),
  globalDiscountEnabled: boolean('global_discount_enabled').default(false).notNull(),
  loyaltyEnabled: boolean('loyalty_enabled').default(false).notNull(),
  loyaltyEarnAmount: decimal('loyalty_earn_amount', { precision: 15, scale: 2 }).default('10000.00').notNull(),
  loyaltyPointValue: decimal('loyalty_point_value', { precision: 15, scale: 2 }).default('100.00').notNull(),
  enableTips: boolean('enable_tips').default(false).notNull(),
  enablePreparation: boolean('enable_preparation').default(false).notNull(),
  selfOrderEnabled: boolean('self_order_enabled').default(false).notNull(),
  enableShipLater: boolean('enable_ship_later').default(false).notNull(),
  receiptHeader: varchar('receipt_header', { length: 500 }).default('').notNull(),
  receiptFooter: varchar('receipt_footer', { length: 500 }).default('').notNull(),
  differenceAccountId: uuid('difference_account_id').references(() => accounts.id, { onDelete: 'set null' }),
  storeId: uuid('store_id').references(() => posStores.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('pos_configs_tenant_unique').on(table.tenantId),
])

export type PosConfig = typeof posConfigs.$inferSelect
export type NewPosConfig = typeof posConfigs.$inferInsert

export const posSessions = pgTable('pos_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  sessionNumber: varchar('session_number', { length: 100 }).notNull(),
  openedBy: uuid('opened_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  state: varchar('state', { length: 20 }).default('opening_control').notNull(),
  openingCash: decimal('opening_cash', { precision: 15, scale: 2 }).default('0.00').notNull(),
  storeId: uuid('store_id').references(() => posStores.id, { onDelete: 'set null' }),
  expectedCash: decimal('expected_cash', { precision: 15, scale: 2 }),
  countedCash: decimal('counted_cash', { precision: 15, scale: 2 }),
  difference: decimal('difference', { precision: 15, scale: 2 }),
  managerFlagged: boolean('manager_flagged').default(false).notNull(),
  openedAt: timestamp('opened_at'),
  closedAt: timestamp('closed_at'),
  closedBy: uuid('closed_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('pos_sessions_tenant_number_unique').on(table.tenantId, table.sessionNumber),
  uniqueIndex('pos_sessions_one_active_uq')
    .on(table.tenantId)
    .where(sql`${table.state} in ('opening_control', 'opened', 'closing_control')`),
])

export type PosSession = typeof posSessions.$inferSelect
export type NewPosSession = typeof posSessions.$inferInsert

/**
 * Cash In/Out laci kas (ala Odoo): uang masuk/keluar di luar penjualan
 * (mis. bayar vendor kecil, setor modal). Jurnalnya ke akun selisih
 * kas 9101; closing sesi memasukkannya ke ekspektasi kas.
 */
export const posCashMovements = pgTable('pos_cash_movements', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  sessionId: uuid('session_id').references(() => posSessions.id, { onDelete: 'cascade' }).notNull(),
  direction: varchar('direction', { length: 10 }).notNull(), // in | out
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  reason: varchar('reason', { length: 255 }).notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type PosCashMovement = typeof posCashMovements.$inferSelect
export type NewPosCashMovement = typeof posCashMovements.$inferInsert

/** Meja resto (floor plan): hanya dipakai bila config.enableFloorPlan. */
export const posTables = pgTable('pos_tables', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  seats: integer('seats').default(0).notNull(),
  sortOrder: integer('sort_order').default(0).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type PosTable = typeof posTables.$inferSelect
export type NewPosTable = typeof posTables.$inferInsert

export const posPricelists = pgTable('pos_pricelists', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  isDefault: boolean('is_default').default(false).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type PosPricelist = typeof posPricelists.$inferSelect
export type NewPosPricelist = typeof posPricelists.$inferInsert

export const posPricelistItems = pgTable('pos_pricelist_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  pricelistId: uuid('pricelist_id').references(() => posPricelists.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'cascade' }).notNull(),
  price: decimal('price', { precision: 15, scale: 2 }).notNull(),
}, (table) => [
  unique('pos_pricelist_items_pricelist_item_uq').on(table.pricelistId, table.catalogItemId),
])

export type PosPricelistItem = typeof posPricelistItems.$inferSelect
export type NewPosPricelistItem = typeof posPricelistItems.$inferInsert

export const posGiftcards = pgTable('pos_giftcards', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  code: varchar('code', { length: 50 }).notNull(),
  balance: decimal('balance', { precision: 15, scale: 2 }).default('0.00').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('pos_giftcards_tenant_code_uq').on(table.tenantId, table.code),
])

export type PosGiftcard = typeof posGiftcards.$inferSelect
export type NewPosGiftcard = typeof posGiftcards.$inferInsert
