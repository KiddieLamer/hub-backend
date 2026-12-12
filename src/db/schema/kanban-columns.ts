import { pgTable, uuid, varchar, integer, timestamp } from 'drizzle-orm/pg-core'
import { projects } from './projects'
import { tenants } from './tenants'

export const kanbanColumns = pgTable('kanban_columns', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  position: integer('position').notNull(),
  colorCode: varchar('color_code', { length: 20 }).default('#6B7280').notNull(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  deletedAt: timestamp('deleted_at'),
})

export type KanbanColumn = typeof kanbanColumns.$inferSelect
export type NewKanbanColumn = typeof kanbanColumns.$inferInsert
