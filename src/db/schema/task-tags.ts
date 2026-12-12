import { pgTable, uuid, varchar, timestamp } from 'drizzle-orm/pg-core'
import { projects } from './projects'
import { tenants } from './tenants'

export const taskTags = pgTable('task_tags', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 50 }).notNull(),
  colorCode: varchar('color_code', { length: 20 }).default('#EF4444').notNull(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  deletedAt: timestamp('deleted_at'),
})

export type TaskTag = typeof taskTags.$inferSelect
export type NewTaskTag = typeof taskTags.$inferInsert
