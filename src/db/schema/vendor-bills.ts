import { pgTable, uuid, varchar, text, date, decimal, integer, jsonb, timestamp, unique, boolean } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { vendors } from './vendors'
import { purchaseOrders } from './purchase-orders'
import { poLines } from './po-lines'
import { catalogItems } from './catalog-items'
import { users } from './users'
import { invoices } from './invoices'

/** Syarat pembayaran (payment terms): cicilan bertahap + diskon tunai opsional. */
export const paymentTerms = pgTable('payment_terms', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  lines: jsonb('lines').$type<Array<{ percent: number; days: number }>>().default([]).notNull(),
  cashDiscountPct: decimal('cash_discount_pct', { precision: 5, scale: 2 }),
  cashDiscountDays: integer('cash_discount_days'),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type PaymentTerm = typeof paymentTerms.$inferSelect
export type NewPaymentTerm = typeof paymentTerms.$inferInsert

/** Tagihan vendor (Odoo Vendor Bills): hutang dari pembelian, 3-way match PO/GR. */
export const vendorBills = pgTable('vendor_bills', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  billNumber: varchar('bill_number', { length: 100 }).notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id, { onDelete: 'restrict' }).notNull(),
  poId: uuid('po_id').references(() => purchaseOrders.id, { onDelete: 'set null' }),
  paymentTermId: uuid('payment_term_id').references(() => paymentTerms.id, { onDelete: 'set null' }),
  billDate: date('bill_date').notNull(),
  dueDate: date('due_date').notNull(),
  reference: varchar('reference', { length: 100 }),
  status: varchar('status', { length: 30 }).default('draft').notNull(), // draft | posted | partially_paid | paid | cancelled
  subtotal: decimal('subtotal', { precision: 15, scale: 2 }).notNull(),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  withholdingRate: decimal('withholding_rate', { precision: 5, scale: 2 }),
  withholdingAmount: decimal('withholding_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  grandTotal: decimal('grand_total', { precision: 15, scale: 2 }).notNull(),
  amountPaid: decimal('amount_paid', { precision: 15, scale: 2 }).default('0.00').notNull(),
  currency: varchar('currency', { length: 10 }).default('IDR').notNull(),
  exchangeRate: decimal('exchange_rate', { precision: 15, scale: 6 }).default('1.000000').notNull(),
  notes: text('notes'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => [
  unique('vendor_bills_tenant_number_unique').on(table.tenantId, table.billNumber),
])

export type VendorBill = typeof vendorBills.$inferSelect
export type NewVendorBill = typeof vendorBills.$inferInsert

export const vendorBillLines = pgTable('vendor_bill_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  billId: uuid('bill_id').references(() => vendorBills.id, { onDelete: 'cascade' }).notNull(),
  poLineId: uuid('po_line_id').references(() => poLines.id, { onDelete: 'set null' }),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'set null' }),
  itemName: varchar('item_name', { length: 255 }).notNull(),
  quantity: decimal('quantity', { precision: 15, scale: 2 }).notNull(),
  unitPrice: decimal('unit_price', { precision: 15, scale: 2 }).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  taxRateSnapshot: decimal('tax_rate_snapshot', { precision: 5, scale: 2 }).default('0.00').notNull(),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  accountCode: varchar('account_code', { length: 20 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type VendorBillLine = typeof vendorBillLines.$inferSelect
export type NewVendorBillLine = typeof vendorBillLines.$inferInsert

export const vendorBillPayments = pgTable('vendor_bill_payments', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  paymentNumber: varchar('payment_number', { length: 100 }).notNull(),
  billId: uuid('bill_id').references(() => vendorBills.id, { onDelete: 'restrict' }).notNull(),
  paidBy: uuid('paid_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  cashReceivedAmount: decimal('cash_received_amount', { precision: 15, scale: 2 }),
  exchangeRate: decimal('exchange_rate', { precision: 15, scale: 6 }),
  fxDiffAmount: decimal('fx_diff_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  paymentDate: timestamp('payment_date').defaultNow().notNull(),
  paymentMethod: varchar('payment_method', { length: 50 }).default('bank_transfer').notNull(),
  referenceNumber: varchar('reference_number', { length: 100 }),
  checkNumber: varchar('check_number', { length: 100 }),
  checkDate: date('check_date'),
  proofUrl: text('proof_url'),
  voidedAt: timestamp('voided_at'),
  voidedBy: uuid('voided_by').references(() => users.id, { onDelete: 'set null' }),
  voidReason: text('void_reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('vendor_bill_payments_tenant_number_unique').on(table.tenantId, table.paymentNumber),
])

export type VendorBillPayment = typeof vendorBillPayments.$inferSelect
export type NewVendorBillPayment = typeof vendorBillPayments.$inferInsert

/** Cicilan termin pembayaran per invoice (dibangun dari payment term). */
export const invoiceInstallments = pgTable('invoice_installments', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'cascade' }).notNull(),
  dueDate: date('due_date').notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  paidAmount: decimal('paid_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type InvoiceInstallment = typeof invoiceInstallments.$inferSelect
export type NewInvoiceInstallment = typeof invoiceInstallments.$inferInsert
