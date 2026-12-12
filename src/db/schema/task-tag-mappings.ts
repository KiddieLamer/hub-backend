import { pgTable, uuid, unique } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { tasks } from './tasks'
import { taskTags } from './task-tags'

export const taskTagMappings = pgTable('task_tag_mappings', {
  taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }).notNull(),
  tagId: uuid('tag_id').references(() => taskTags.id, { onDelete: 'cascade' }).notNull(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
}, (table) => [
  unique('task_tag_mappings_task_tag_unique').on(table.taskId, table.tagId),
])

export type TaskTagMapping = typeof taskTagMappings.$inferSelect
export type NewTaskTagMapping = typeof taskTagMappings.$inferInsert
