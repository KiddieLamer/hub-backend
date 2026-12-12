import { pgTable, uuid, varchar, date, timestamp, integer, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { users } from './users'
import { tenants } from './tenants'

export const attendances = pgTable('attendances', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  attendanceDate: date('attendance_date').notNull(),
  checkInTime: timestamp('check_in_time'),
  checkInLatLong: varchar('check_in_lat_long', { length: 100 }),
  checkInPhotoUrl: varchar('check_in_photo_url'),
  checkOutTime: timestamp('check_out_time'),
  checkOutLatLong: varchar('check_out_lat_long', { length: 100 }),
  checkOutPhotoUrl: varchar('check_out_photo_url'),
  status: varchar('status', { length: 20 }).default('present').notNull(),
  lateMinutes: integer('late_minutes').default(0).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  manualEditedAt: timestamp('manual_edited_at'),
  manualEditedBy: uuid('manual_edited_by').references(() => users.id, { onDelete: 'set null' }),
  deletedAt: timestamp('deleted_at'),
}, (table) => ({
  tenantUserDateUq: uniqueIndex('attendances_tenant_user_date_uq')
    .on(table.tenantId, table.userId, table.attendanceDate)
    .where(sql`${table.deletedAt} is null`),
}))

export type Attendance = typeof attendances.$inferSelect
export type NewAttendance = typeof attendances.$inferInsert
