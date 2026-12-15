import { pgTable, uuid, varchar, text, date, decimal, timestamp, unique, integer } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { clients } from './clients'
import { users } from './users'
import { partnerContracts } from './partner-contracts'

export const invoices = pgTable('invoices', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  invoiceNumber: varchar('invoice_number', { length: 100 }).notNull(),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'restrict' }).notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  partnerContractId: uuid('partner_contract_id').references(() => partnerContracts.id, { onDelete: 'set null' }),
  // Sumber quotation/SO untuk invoice hasil konversi (down payment & final).
  // Tanpa FK (menghindari siklus schema quotations↔invoices); kepemilikan
  // tenant divalidasi di handler konversi.
  quotationId: uuid('quotation_id'),
  issueDate: date('issue_date').notNull(),
  dueDate: date('due_date').notNull(),
  status: varchar('status', { length: 50 }).default('draft').notNull(),
  invoiceType: varchar('invoice_type', { length: 20 }).default('invoice').notNull(),
  reversalOfId: uuid('reversal_of_id'),
  creditedAmount: decimal('credited_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  currency: varchar('currency', { length: 10 }).default('IDR').notNull(),
  exchangeRate: decimal('exchange_rate', { precision: 15, scale: 6 }).default('1.000000').notNull(),
  paymentTermId: uuid('payment_term_id'),
  cashDiscountPct: decimal('cash_discount_pct', { precision: 5, scale: 2 }),
  cashDiscountDays: integer('cash_discount_days'),

  subtotal: decimal('subtotal', { precision: 15, scale: 2 }).notNull(),
  taxRate: decimal('tax_rate', { precision: 5, scale: 2 }).default('11.00').notNull(),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  discountAmount: decimal('discount_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  grandTotal: decimal('grand_total', { precision: 15, scale: 2 }).notNull(),
  amountPaid: decimal('amount_paid', { precision: 15, scale: 2 }).default('0.00').notNull(),
  notes: text('notes'),

  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => [
  unique('invoices_tenant_number_unique').on(table.tenantId, table.invoiceNumber),
])

export type Invoice = typeof invoices.$inferSelect
export type NewInvoice = typeof invoices.$inferInsert
