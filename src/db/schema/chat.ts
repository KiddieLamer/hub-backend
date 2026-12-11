import { pgTable, uuid, varchar, text, timestamp, jsonb, bigserial, index, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { tenants } from './tenants'
import { projects } from './projects'
import { tasks } from './tasks'
import { users } from './users'

/**
 * Chat per room. Room ditentukan oleh (project_id, task_id):
 *  - task_id NULL  → room project (semua member project)
 *  - task_id terisi → room task (assignee + member project)
 *
 * Isolasi tenant lewat kolom tenant_id; akses peserta dicek di route layer
 * (lib/chat-access.ts), bukan di sini.
 *
 * Kolom waktu memakai timestamptz (beda dari tabel lama): chat sering
 * membandingkan waktu yang dibuat database (default now()) dengan waktu yang
 * ditulis aplikasi (penanda "sudah dibaca"). Dengan `timestamp` polos, bila
 * zona waktu sesi Postgres bukan UTC, keduanya nyaris 7 jam berbeda.
 */
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    // Nomor urut global — kursor polling & urutan tampilan. id (uuid) acak dan
    // created_at berpresisi mikrodetik (client hanya milidetik), jadi keduanya
    // tidak cocok jadi kursor "pesan setelah ini".
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }).notNull(),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    // NULL untuk pesan AI (atau penulis yang sudah dihapus).
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    // 'user' | 'ai' — jawaban AI wajib bertanda supaya UI tidak menyamakannya
    // dengan pesan manusia.
    authorType: varchar('author_type', { length: 20 }).default('user').notNull(),
    body: text('body').notNull(),
    // Hasil parse mention di server: daftar userId peserta room, atau 'ai'.
    mentions: jsonb('mentions').$type<string[]>().default([]).notNull(),
    replyToId: uuid('reply_to_id'),
    aiRunId: uuid('ai_run_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => ({
    // Indeks parsial: query room selalu "task_id IS NULL" atau "task_id = $1".
    projectRoomIdx: index('chat_messages_project_room_idx')
      .on(table.projectId, table.seq)
      .where(sql`${table.taskId} is null`),
    taskRoomIdx: index('chat_messages_task_room_idx')
      .on(table.taskId, table.seq)
      .where(sql`${table.taskId} is not null`),
    tenantIdx: index('chat_messages_tenant_idx').on(table.tenantId, table.createdAt),
  }),
)

/** Penanda "sudah dibaca sampai mana" per user per room. */
export const chatReads = pgTable(
  'chat_reads',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }).notNull(),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    // UNIQUE biasa tidak menahan NULL, jadi room project pakai indeks parsial.
    projectUq: uniqueIndex('chat_reads_project_uq')
      .on(table.userId, table.projectId)
      .where(sql`${table.taskId} is null`),
    taskUq: uniqueIndex('chat_reads_task_uq')
      .on(table.userId, table.taskId)
      .where(sql`${table.taskId} is not null`),
  }),
)

export type ChatMessage = typeof chatMessages.$inferSelect
export type NewChatMessage = typeof chatMessages.$inferInsert
export type ChatRead = typeof chatReads.$inferSelect
export type NewChatRead = typeof chatReads.$inferInsert
