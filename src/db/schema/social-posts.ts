import { pgTable, uuid, varchar, text, timestamp } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { users } from './users'
import { tasks } from './tasks'
import { projects } from './projects'

/**
 * P1-d — entitas posting sosial per task+channel. Menggantikan mock
 * deterministik FE: satu task social_media dapat punya banyak posting
 * (draft/scheduled/published) per channel dari tasks.channels.
 * Lihat docs/ranpo-hub-wave-d-flow.md §2.
 */
export const socialPosts = pgTable('social_posts', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }).notNull(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }).notNull(),
  channel: varchar('channel', { length: 40 }).notNull(),
  caption: text('caption'),
  externalUrl: text('external_url'),
  metricsPreview: varchar('metrics_preview', { length: 100 }),
  status: varchar('status', { length: 20 }).default('draft').notNull(),
  scheduledAt: timestamp('scheduled_at'),
  publishedAt: timestamp('published_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
})

export type SocialPost = typeof socialPosts.$inferSelect
export type NewSocialPost = typeof socialPosts.$inferInsert
