import { pgTable, uuid, varchar, integer, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { users } from './users'
import { leaveTypes } from './leave-types'

/**
 * Alokasi jatah cuti per karyawan per tahun (padanan Allocations
 * Time Off Odoo). Bila baris alokasi ada untuk (user, tipe, tahun),
 * saldo dihitung dari total alokasi; bila belum ada, fallback ke
 * kuota global leave_types.total_quota (perilaku lama).
 */
export const leaveAllocations = pgTable('leave_allocations', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  leaveTypeId: uuid('leave_type_id').references(() => leaveTypes.id, { onDelete: 'cascade' }).notNull(),
  year: integer('year').notNull(),
  allocatedDays: integer('allocated_days').notNull(),
  notes: text('notes'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => [
  uniqueIndex('leave_allocations_tenant_user_type_year_uq')
    .on(table.tenantId, table.userId, table.leaveTypeId, table.year)
    .where(sql`${table.deletedAt} is null`),
])

export type LeaveAllocation = typeof leaveAllocations.$inferSelect
export type NewLeaveAllocation = typeof leaveAllocations.$inferInsert
