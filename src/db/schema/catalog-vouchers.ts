import { pgTable, uuid, varchar, text, decimal, integer, date, jsonb, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'

/** Voucher promosi milik tenant — persisten, bukan state lokal. */
export const catalogVouchers = pgTable(
  'catalog_vouchers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    code: varchar('code', { length: 100 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    type: varchar('type', { length: 20 }).notNull(),
    value: decimal('value', { precision: 15, scale: 2 }).notNull(),
    minPurchase: decimal('min_purchase', { precision: 15, scale: 2 }).default('0.00').notNull(),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    status: varchar('status', { length: 20 }).default('active').notNull(),
    scope: varchar('scope', { length: 20 }).default('all').notNull(),
    itemIds: jsonb('item_ids').$type<string[]>().default([]).notNull(),
    quantity: integer('quantity').default(10).notNull(),
    serialPrefix: varchar('serial_prefix', { length: 50 }).notNull(),
    issuedSerials: jsonb('issued_serials').$type<string[]>().default([]).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('catalog_vouchers_tenant_code_uniq').on(table.tenantId, table.code)],
)

export type CatalogVoucher = typeof catalogVouchers.$inferSelect
export type NewCatalogVoucher = typeof catalogVouchers.$inferInsert
