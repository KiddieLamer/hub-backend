import { pgTable, uuid, varchar, decimal, timestamp, boolean, unique, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { users } from './users'
import { accounts } from './journal'

/**
 * V1 POS Session (keputusan Q1–Q4 di docs/odoo-adoption/05-open-questions.md):
 * satu config implisit per tenant, satu sesi aktif (opening_control/
 * opened/closing_control) per tenant, jurnal per-sale dipertahankan.
 */
export const posConfigs = pgTable('pos_configs', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  cashRoundingIncrement: decimal('cash_rounding_increment', { precision: 15, scale: 2 }).default('0.00').notNull(),
  differenceAccountId: uuid('difference_account_id').references(() => accounts.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('pos_configs_tenant_unique').on(table.tenantId),
])

export type PosConfig = typeof posConfigs.$inferSelect
export type NewPosConfig = typeof posConfigs.$inferInsert

export const posSessions = pgTable('pos_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  sessionNumber: varchar('session_number', { length: 100 }).notNull(),
  openedBy: uuid('opened_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  state: varchar('state', { length: 20 }).default('opening_control').notNull(),
  openingCash: decimal('opening_cash', { precision: 15, scale: 2 }).default('0.00').notNull(),
  expectedCash: decimal('expected_cash', { precision: 15, scale: 2 }),
  countedCash: decimal('counted_cash', { precision: 15, scale: 2 }),
  difference: decimal('difference', { precision: 15, scale: 2 }),
  managerFlagged: boolean('manager_flagged').default(false).notNull(),
  openedAt: timestamp('opened_at'),
  closedAt: timestamp('closed_at'),
  closedBy: uuid('closed_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('pos_sessions_tenant_number_unique').on(table.tenantId, table.sessionNumber),
  uniqueIndex('pos_sessions_one_active_uq')
    .on(table.tenantId)
    .where(sql`${table.state} in ('opening_control', 'opened', 'closing_control')`),
])

export type PosSession = typeof posSessions.$inferSelect
export type NewPosSession = typeof posSessions.$inferInsert

/**
 * Cash In/Out laci kas (ala Odoo): uang masuk/keluar di luar penjualan
 * (mis. bayar vendor kecil, setor modal). Jurnalnya ke akun selisih
 * kas 9101; closing sesi memasukkannya ke ekspektasi kas.
 */
export const posCashMovements = pgTable('pos_cash_movements', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  sessionId: uuid('session_id').references(() => posSessions.id, { onDelete: 'cascade' }).notNull(),
  direction: varchar('direction', { length: 10 }).notNull(), // in | out
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  reason: varchar('reason', { length: 255 }).notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type PosCashMovement = typeof posCashMovements.$inferSelect
export type NewPosCashMovement = typeof posCashMovements.$inferInsert
