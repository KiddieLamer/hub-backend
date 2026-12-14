import { pgTable, uuid, varchar, date, decimal, timestamp } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { payrolls } from './payrolls'

/**
 * Work Entries payroll (padanan Work Entries Odoo): baris kehadiran,
 * cuti disetujui, dan lembur per periode yang menjadi dasar
 * komponen payslip. Dihasilkan oleh POST /payroll/generate.
 */
export const payrollWorkEntries = pgTable('payroll_work_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  payrollId: uuid('payroll_id').references(() => payrolls.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  workType: varchar('work_type', { length: 20 }).notNull(), // attendance | leave_paid | leave_unpaid | overtime
  workDate: date('work_date').notNull(),
  durationDays: decimal('duration_days', { precision: 10, scale: 2 }).default('0.00').notNull(),
  durationHours: decimal('duration_hours', { precision: 10, scale: 2 }).default('0.00').notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type PayrollWorkEntry = typeof payrollWorkEntries.$inferSelect
export type NewPayrollWorkEntry = typeof payrollWorkEntries.$inferInsert
