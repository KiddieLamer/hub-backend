import { pgTable, uuid, varchar, boolean, timestamp, unique } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'

/**
 * P1-reporting — dimensi analitik tunggal pada jurnal (bukan distribusi
 * multi-plan). Satu akun analitik per dimensi departemen; journal_lines yang
 * tidak terisi memakai null ("Tanpa analitik" pada laporan).
 * Lihat docs/ranpo-hub-accounting-reporting-flow.md §2.5.
 */
export const analyticAccounts = pgTable('analytic_accounts', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  code: varchar('code', { length: 50 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('analytic_accounts_tenant_code_unique').on(table.tenantId, table.code),
])

export type AnalyticAccount = typeof analyticAccounts.$inferSelect
export type NewAnalyticAccount = typeof analyticAccounts.$inferInsert
