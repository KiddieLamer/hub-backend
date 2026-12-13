import { pgTable, uuid, varchar, text, date, timestamp, jsonb, unique, index } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'

/**
 * Chatter dokumen (padanan Odoo Discuss chatter): pesan user/system,
 * followers, dan aktivitas terjadwal yang menempel pada record
 * generik `(record_type, record_id)` — saat ini quotations.
 */
export type MessageTracking = { field: string; old: string; new: string }

export const documentMessages = pgTable('document_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  recordType: varchar('record_type', { length: 30 }).notNull(),
  recordId: uuid('record_id').notNull(),
  authorId: uuid('author_id').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  kind: varchar('kind', { length: 20 }).notNull(), // message | note | system
  body: text('body').notNull(),
  tracking: jsonb('tracking').$type<MessageTracking>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('document_messages_record_idx').on(table.tenantId, table.recordType, table.recordId, table.createdAt),
])

export type DocumentMessage = typeof documentMessages.$inferSelect
export type NewDocumentMessage = typeof documentMessages.$inferInsert

export const documentFollowers = pgTable('document_followers', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  recordType: varchar('record_type', { length: 30 }).notNull(),
  recordId: uuid('record_id').notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  unique('document_followers_unique').on(table.tenantId, table.recordType, table.recordId, table.userId),
])

export type DocumentFollower = typeof documentFollowers.$inferSelect
export type NewDocumentFollower = typeof documentFollowers.$inferInsert

export const documentActivities = pgTable('document_activities', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  recordType: varchar('record_type', { length: 30 }).notNull(),
  recordId: uuid('record_id').notNull(),
  authorId: uuid('author_id').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
  summary: text('summary').notNull(),
  dueDate: date('due_date'),
  doneAt: timestamp('done_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('document_activities_record_idx').on(table.tenantId, table.recordType, table.recordId),
])

export type DocumentActivity = typeof documentActivities.$inferSelect
export type NewDocumentActivity = typeof documentActivities.$inferInsert
