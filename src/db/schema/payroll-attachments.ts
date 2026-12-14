import { pgTable, uuid, varchar, date, decimal, text, timestamp } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'

/**
 * Salary Attachments (padanan Odoo): pinjaman/potongan berjalan
 * per karyawan yang dipotong otomatis per periode payslip sebesar
 * installment (atau sisa bila lebih kecil) sampai lunas.
 */
export const payrollAttachments = pgTable('payroll_attachments', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  totalAmount: decimal('total_amount', { precision: 15, scale: 2 }).notNull(),
  installmentAmount: decimal('installment_amount', { precision: 15, scale: 2 }).notNull(),
  remainingAmount: decimal('remaining_amount', { precision: 15, scale: 2 }).notNull(),
  startDate: date('start_date').notNull(),
  status: varchar('status', { length: 20 }).default('active').notNull(), // active | completed | cancelled
  notes: text('notes'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
})

export type PayrollAttachment = typeof payrollAttachments.$inferSelect
export type NewPayrollAttachment = typeof payrollAttachments.$inferInsert
