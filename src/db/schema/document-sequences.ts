import { pgTable, uuid, varchar, integer, timestamp, unique } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'

/**
 * Sequence nomor dokumen per tenant per periode (YYYY-MM).
 * docType: 'invoice' | 'quotation' | 'payment'. Alokasi selalu di dalam
 * transaksi pembuatan dokumen lewat lib/document-sequences.ts.
 */
export const documentSequences = pgTable('document_sequences', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  docType: varchar('doc_type', { length: 20 }).notNull(),
  period: varchar('period', { length: 7 }).notNull(),
  lastNumber: integer('last_number').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  unique('document_sequences_tenant_type_period_unique').on(table.tenantId, table.docType, table.period),
])

export type DocumentSequence = typeof documentSequences.$inferSelect
export type NewDocumentSequence = typeof documentSequences.$inferInsert
