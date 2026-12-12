import { pgTable, uuid, varchar, text, date, decimal, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { users } from './users'

/**
 * T-HR (keputusan Q8): kontrak kerja sebagai sumber wage payroll.
 * Satu kontrak berstatus 'open' per (tenant, user); payroll draft
 * men-snapshot wageBasic dari kontrak open saat pembuatan.
 */
export const hrContracts = pgTable('hr_contracts', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  wageBasic: decimal('wage_basic', { precision: 15, scale: 2 }).notNull(),
  startDate: date('start_date').notNull(),
  endDate: date('end_date'),
  status: varchar('status', { length: 20 }).default('draft').notNull(),
  notes: text('notes'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => ({
  oneOpenUq: uniqueIndex('hr_contracts_one_open_uq')
    .on(table.tenantId, table.userId)
    .where(sql`${table.status} = 'open' and ${table.deletedAt} is null`),
}))

export type HrContract = typeof hrContracts.$inferSelect
export type NewHrContract = typeof hrContracts.$inferInsert
