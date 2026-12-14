import { pgTable, uuid, varchar, boolean, integer, decimal, timestamp } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'

/**
 * Template penyusutan per kelas aset (padanan Asset Models Odoo):
 * metode, durasi, % residu, dan akun-akun jurnal penyusutan.
 * Kode akun disimpan sebagai kode CoA (resolusi per tenant saat posting).
 */
export const assetModels = pgTable('asset_models', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  category: varchar('category', { length: 100 }),
  method: varchar('method', { length: 20 }).default('linear').notNull(), // linear | declining
  durationMonths: integer('duration_months').notNull(),
  residualPct: decimal('residual_pct', { precision: 5, scale: 2 }).default('0.00').notNull(),
  assetAccountCode: varchar('asset_account_code', { length: 20 }).default('1501').notNull(),
  depreciationAccountCode: varchar('depreciation_account_code', { length: 20 }).default('6103').notNull(),
  accumulatedAccountCode: varchar('accumulated_account_code', { length: 20 }).default('1591').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
})

export type AssetModel = typeof assetModels.$inferSelect
export type NewAssetModel = typeof assetModels.$inferInsert
