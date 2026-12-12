import { pgTable, uuid, varchar, text, date, decimal, timestamp, integer, unique } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { clients } from './clients'
import { users } from './users'

/**
 * P1-d/P2-d — kontrak partner/client. Invoice tergenerasi menunjuk ke
 * kontrak lewat invoices.partner_contract_id; billedAmount adalah
 * akumulasi server dari invoice tersebut (bukan input klien).
 * Lihat docs/ranpo-hub-wave-d-flow.md §2.
 */
export const partnerContracts = pgTable('partner_contracts', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  contractNumber: varchar('contract_number', { length: 100 }).notNull(),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'restrict' }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  billingType: varchar('billing_type', { length: 20 }).default('fixed').notNull(),
  contractValue: decimal('contract_value', { precision: 15, scale: 2 }).default('0.00').notNull(),
  billedAmount: decimal('billed_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  // Recurrence Fase Berikutnya (T-REC): hanya relevan saat
  // billing_type='recurring'. nextBillingDate null = tidak aktif.
  billingInterval: varchar('billing_interval', { length: 20 }), // monthly | quarterly | yearly
  nextBillingDate: date('next_billing_date'),
  lastGeneratedDate: date('last_generated_date'),
  billingDueDays: integer('billing_due_days').default(30).notNull(),
  startDate: date('start_date'),
  endDate: date('end_date'),
  status: varchar('status', { length: 20 }).default('draft').notNull(),
  description: text('description'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, (table) => [
  unique('partner_contracts_tenant_number_unique').on(table.tenantId, table.contractNumber),
])

export type PartnerContract = typeof partnerContracts.$inferSelect
export type NewPartnerContract = typeof partnerContracts.$inferInsert
