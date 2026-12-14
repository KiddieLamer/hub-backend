import { pgTable, uuid, varchar, text, decimal, timestamp, unique } from 'drizzle-orm/pg-core'
import { invoices } from './invoices'
import { users } from './users'
import { tenants } from './tenants'

export const paymentsReceived = pgTable('payments_received', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  paymentNumber: varchar('payment_number', { length: 100 }).notNull(),
  invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'restrict' }).notNull(),
  receivedBy: uuid('received_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  cashReceivedAmount: decimal('cash_received_amount', { precision: 15, scale: 2 }),
  exchangeRate: decimal('exchange_rate', { precision: 15, scale: 6 }),
  fxDiffAmount: decimal('fx_diff_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  discountAmount: decimal('discount_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  paymentDate: timestamp('payment_date').defaultNow().notNull(),
  paymentMethod: varchar('payment_method', { length: 50 }).default('bank_transfer').notNull(),
  referenceNumber: varchar('reference_number', { length: 100 }),
  proofUrl: text('proof_url'),
  // Void: baris pembayaran tidak pernah dihapus/diubah amount-nya; koreksi lewat void.
  voidedAt: timestamp('voided_at'),
  voidedBy: uuid('voided_by').references(() => users.id, { onDelete: 'set null' }),
  voidReason: text('void_reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('payments_tenant_number_unique').on(table.tenantId, table.paymentNumber),
])

export type PaymentReceived = typeof paymentsReceived.$inferSelect
export type NewPaymentReceived = typeof paymentsReceived.$inferInsert
