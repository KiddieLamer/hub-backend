import { pgTable, uuid, varchar, text, timestamp, boolean, integer, jsonb, index } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { chatMessages } from './chat'

/**
 * Konfigurasi AI level platform — satu key dipakai semua tenant (keputusan
 * produk). Hanya hub-admin yang bisa membaca/mengubah lewat /api/ai/admin.
 * `apiKeyEnc` tersimpan terenkripsi AES-256-GCM (lib/crypto.ts) dan tidak
 * pernah dikembalikan ke frontend. Kolom waktu timestamptz (alasan sama dengan
 * chat_messages): kuota bulanan & deteksi run macet membandingkan waktu dari
 * aplikasi dengan waktu dari database.
 */
export const aiSettings = pgTable('ai_settings', {
  id: uuid('id').defaultRandom().primaryKey(),
  label: varchar('label', { length: 100 }).default('Default').notNull(),
  baseUrl: text('base_url').notNull(),
  apiKeyEnc: text('api_key_enc').notNull(),
  model: varchar('model', { length: 120 }).notNull(),
  enabled: boolean('enabled').default(true).notNull(),
  // 0 = tanpa batas. Dihitung dari jumlah ai_runs per tenant per bulan.
  monthlyRequestLimitPerTenant: integer('monthly_request_limit_per_tenant').default(0).notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

export type AiSettings = typeof aiSettings.$inferSelect
export type NewAiSettings = typeof aiSettings.$inferInsert

export type AiToolCallRecord = { tool: string; ok: boolean }

/**
 * Satu baris per permintaan AI — untuk audit pemakaian, kuota, dan
 * pemecahan masalah. Isi percakapan tetap di chat_messages (milik tenant);
 * di sini hanya metadata.
 */
export const aiRuns = pgTable(
  'ai_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    // User yang me-@ AI — AI bertindak dengan izin user ini.
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    triggerMessageId: uuid('trigger_message_id').references(() => chatMessages.id, { onDelete: 'set null' }),
    model: varchar('model', { length: 120 }),
    status: varchar('status', { length: 20 }).default('running').notNull(), // running | completed | failed
    toolCalls: jsonb('tool_calls').$type<AiToolCallRecord[]>().default([]).notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    errorMessage: text('error_message'),
    durationMs: integer('duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    tenantMonthIdx: index('ai_runs_tenant_created_idx').on(table.tenantId, table.createdAt),
  }),
)

export type AiRun = typeof aiRuns.$inferSelect
export type NewAiRun = typeof aiRuns.$inferInsert
