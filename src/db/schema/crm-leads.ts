import { pgTable, uuid, varchar, text, date, decimal, integer, boolean, timestamp, unique } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { clients } from './clients'
import { quotations } from './quotations'

/**
 * T-CRM (Fase Berikutnya, keputusan C1 12 Des 2026): pipeline penjualan
 * sebagai model leads terpisah — quotations/clients existing tidak
 * diubah skemanya. Stage per tenant dengan probabilitas bawaan
 * (C2: new 10 -> qualified 30 -> proposal 60 -> negotiation 80 ->
 * won 100 / lost 0); kepemilikan per user (sales).
 */
export const leadStages = pgTable('lead_stages', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  probability: integer('probability').notNull(),
  sortOrder: integer('sort_order').default(0).notNull(),
  isWon: boolean('is_won').default(false).notNull(),
  isLost: boolean('is_lost').default(false).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('lead_stages_tenant_name_unique').on(table.tenantId, table.name),
])

export type LeadStage = typeof leadStages.$inferSelect
export type NewLeadStage = typeof leadStages.$inferInsert

export const leads = pgTable('leads', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  type: varchar('type', { length: 20 }).default('lead').notNull(), // lead | opportunity
  title: varchar('title', { length: 255 }).notNull(),
  stageId: uuid('stage_id').references(() => leadStages.id, { onDelete: 'restrict' }).notNull(),
  probability: integer('probability').default(10).notNull(),
  expectedRevenue: decimal('expected_revenue', { precision: 15, scale: 2 }),
  expectedCloseDate: date('expected_close_date'),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'set null' }),
  quotationId: uuid('quotation_id').references(() => quotations.id, { onDelete: 'set null' }),
  ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  source: varchar('source', { length: 100 }),
  description: text('description'),
  lostReason: text('lost_reason'),
  deletedAt: timestamp('deleted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type Lead = typeof leads.$inferSelect
export type NewLead = typeof leads.$inferInsert
