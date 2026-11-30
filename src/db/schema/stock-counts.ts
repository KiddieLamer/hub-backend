import { pgTable, uuid, varchar, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { catalogLocations } from './catalog-locations'

/** Sesi stock opname: draft → approved / cancelled. */
export const stockCounts = pgTable(
  'stock_counts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    locationId: uuid('location_id').references(() => catalogLocations.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 20 }).default('draft').notNull(),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('stock_counts_tenant_code_uniq').on(table.tenantId, table.code)],
)

export type StockCount = typeof stockCounts.$inferSelect
export type NewStockCount = typeof stockCounts.$inferInsert
