import { pgTable, uuid, varchar, date, decimal, integer, boolean, timestamp, unique } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { financeTaxCodes } from './finance-extras'
import { accounts } from './journal'
import { clients } from './clients'

/** Fiscal position: pemetaan pajak/akun per pelanggan/wilayah (ala Odoo). */
export const fiscalPositions = pgTable('fiscal_positions', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type FiscalPosition = typeof fiscalPositions.$inferSelect
export type NewFiscalPosition = typeof fiscalPositions.$inferInsert

export const fiscalPositionTaxMappings = pgTable('fiscal_position_tax_mappings', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  positionId: uuid('position_id').references(() => fiscalPositions.id, { onDelete: 'cascade' }).notNull(),
  taxCodeInId: uuid('tax_code_in_id').references(() => financeTaxCodes.id, { onDelete: 'cascade' }).notNull(),
  taxCodeOutId: uuid('tax_code_out_id').references(() => financeTaxCodes.id, { onDelete: 'cascade' }).notNull(),
}, (table) => [
  unique('fiscal_position_tax_mappings_uq').on(table.positionId, table.taxCodeInId),
])

export type FiscalPositionTaxMapping = typeof fiscalPositionTaxMappings.$inferSelect
export type NewFiscalPositionTaxMapping = typeof fiscalPositionTaxMappings.$inferInsert

/** Kurs valuta asing terhadap IDR (1 unit asing = rate IDR). */
export const exchangeRates = pgTable('exchange_rates', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  currency: varchar('currency', { length: 10 }).notNull(),
  rate: decimal('rate', { precision: 15, scale: 6 }).notNull(),
  rateDate: date('rate_date').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  unique('exchange_rates_tenant_currency_date_uq').on(table.tenantId, table.currency, table.rateDate),
])

export type ExchangeRate = typeof exchangeRates.$inferSelect
export type NewExchangeRate = typeof exchangeRates.$inferInsert

/** Pembayaran pajak (setoran PPN) per periode untuk tax return. */
export const taxPayments = pgTable('tax_payments', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  period: varchar('period', { length: 7 }).notNull(), // YYYY-MM
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  paymentDate: date('payment_date').notNull(),
  method: varchar('method', { length: 50 }).default('bank_transfer').notNull(),
  reference: varchar('reference', { length: 100 }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type TaxPayment = typeof taxPayments.$inferSelect
export type NewTaxPayment = typeof taxPayments.$inferInsert

/** Pinjaman bank: pokok + bunga, jadwal anuitas per bulan. */
export const loans = pgTable('loans', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  principal: decimal('principal', { precision: 15, scale: 2 }).notNull(),
  annualRate: decimal('annual_rate', { precision: 5, scale: 2 }).notNull(),
  termMonths: integer('term_months').notNull(),
  startDate: date('start_date').notNull(),
  bankAccountId: uuid('bank_account_id').references(() => accounts.id, { onDelete: 'set null' }),
  loanAccountId: uuid('loan_account_id').references(() => accounts.id, { onDelete: 'set null' }),
  disbursedAt: timestamp('disbursed_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
})

export type Loan = typeof loans.$inferSelect
export type NewLoan = typeof loans.$inferInsert

export const loanInstallments = pgTable('loan_installments', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  loanId: uuid('loan_id').references(() => loans.id, { onDelete: 'cascade' }).notNull(),
  dueDate: date('due_date').notNull(),
  principalAmount: decimal('principal_amount', { precision: 15, scale: 2 }).notNull(),
  interestAmount: decimal('interest_amount', { precision: 15, scale: 2 }).notNull(),
  totalAmount: decimal('total_amount', { precision: 15, scale: 2 }).notNull(),
  paidAmount: decimal('paid_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  paidAt: timestamp('paid_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type LoanInstallment = typeof loanInstallments.$inferSelect
export type NewLoanInstallment = typeof loanInstallments.$inferInsert

/** Model rekonsiliasi bank: aturan cocokkan transaksi statement ke akun. */
export const reconciliationModels = pgTable('reconciliation_models', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  matchText: varchar('match_text', { length: 255 }),
  matchAmount: decimal('match_amount', { precision: 15, scale: 2 }),
  accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'restrict' }).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type ReconciliationModel = typeof reconciliationModels.$inferSelect
export type NewReconciliationModel = typeof reconciliationModels.$inferInsert

/** Penangguhan pendapatan/beban: diakui bertahap per bulan. */
export const deferrals = pgTable('deferrals', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  kind: varchar('kind', { length: 20 }).notNull(), // revenue | expense
  name: varchar('name', { length: 255 }).notNull(),
  accountCode: varchar('account_code', { length: 20 }).notNull(),
  totalAmount: decimal('total_amount', { precision: 15, scale: 2 }).notNull(),
  recognizedAmount: decimal('recognized_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  startDate: date('start_date').notNull(),
  months: integer('months').notNull(),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'set null' }),
  isActive: boolean('is_active').default(true).notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type Deferral = typeof deferrals.$inferSelect
export type NewDeferral = typeof deferrals.$inferInsert

/** Penutupan tahun buku: lock date + catatan penutupan (tanpa jurnal closing). */
export const fiscalClosings = pgTable('fiscal_closings', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  fiscalYear: integer('fiscal_year').notNull(),
  lockDate: date('lock_date').notNull(),
  closedBy: uuid('closed_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  unique('fiscal_closings_tenant_year_uq').on(table.tenantId, table.fiscalYear),
])

export type FiscalClosing = typeof fiscalClosings.$inferSelect
export type NewFiscalClosing = typeof fiscalClosings.$inferInsert

