import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, gte, lte, isNull, sql, SQL, count } from 'drizzle-orm'
import { db } from '../../../db'
import { attendances } from '../../../db/schema'
import { recordAuditTx } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const attendancesRouter = new Hono<{ Variables: Variables }>()
attendancesRouter.use('*', authMiddleware)
attendancesRouter.use('*', tenantMiddleware)
// Platform scope '*': mutasi ditolak 400; GET memakai tenant sentinel
// (uuid nol) agar query tidak melempar error uuid-'*' dan hasil kosong.
attendancesRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
attendancesRouter.use('*', requireModuleAccess('hris:read', 'hris:write'))

/** Tanggal hari ini dalam WIB (Asia/Jakarta), format YYYY-MM-DD. */
function todayWIB(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())
}

const checkInSchema = z.object({
  clockIn: z.string().optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
  photoUrl: z.string().optional(),
})

const checkOutSchema = z.object({
  clockOut: z.string().optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
  photoUrl: z.string().optional(),
})

attendancesRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { userId, startDate, endDate } = c.req.query()

  const conditions: SQL[] = [eq(attendances.tenantId, tenant.tenantId), isNull(attendances.deletedAt)]
  if (userId) conditions.push(eq(attendances.userId, userId))
  if (startDate) conditions.push(gte(attendances.attendanceDate, startDate))
  if (endDate) conditions.push(lte(attendances.attendanceDate, endDate))

  const whereClause = and(...conditions)
  const pagination = parsePagination(c)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.attendances.findMany({
      where: whereClause,
      orderBy: (fields, { desc }) => [desc(fields.attendanceDate)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(attendances).where(whereClause),
  ])

  return c.json(paginated('attendances', data, Number(total), pagination))
})

attendancesRouter.post('/check-in', validate(checkInSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { latitude, longitude, photoUrl } = getValidated<typeof checkInSchema>(c, 'json')!
  const today = todayWIB()

  try {
    const attendance = await db.transaction(async (tx) => {
      const [row] = await tx.insert(attendances).values({
        tenantId: tenant.tenantId,
        userId: authUser.id,
        attendanceDate: today,
        checkInTime: new Date(),
        checkInLatLong: latitude && longitude ? `${latitude},${longitude}` : null,
        checkInPhotoUrl: photoUrl,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'attendance.check_in', module: 'hris', recordId: row.id,
        newValues: { attendanceDate: today, status: row.status },
      }, { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null })
      return row
    })
    return c.json({ attendance }, 201)
  } catch (e) {
    // Unique parsial (tenant, user, tanggal) — check-in ganda termasuk race.
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Already checked in today' }, 400)
    }
    throw e
  }
})

const correctionSchema = z.object({
  checkInTime: z.string().datetime().optional(),
  checkOutTime: z.string().datetime().nullable().optional(),
})

// Koreksi manual waktu absensi (T-HR-3): hanya privileged (owner/admin/
// hub-admin); check-out harus setelah check-in; perubahan ditandai
// manualEditedAt/By + audit transaksional.
attendancesRouter.patch('/:id', validate(correctionSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user') as { id: string; platformRole?: string }
  if (authUser.platformRole !== 'hub-admin' && !['owner', 'admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }
  const { id } = c.req.param()
  const body = getValidated<typeof correctionSchema>(c, 'json')!

  const result = await db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      select id, check_in_time, check_out_time from attendances
      where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
      for update
    `)
    const row = (rows as unknown as Array<Record<string, unknown>>)[0] as
      | { id: string; check_in_time: string | null; check_out_time: string | null }
      | undefined
    if (!row) return { error: 'Attendance not found', status: 404 as const }

    const nextIn = body.checkInTime ? new Date(body.checkInTime) : row.check_in_time ? new Date(String(row.check_in_time)) : null
    const nextOut = body.checkOutTime === null ? null : body.checkOutTime ? new Date(body.checkOutTime) : row.check_out_time ? new Date(String(row.check_out_time)) : null
    if (nextIn && nextOut && nextOut <= nextIn) {
      return { error: 'check-out harus setelah check-in', status: 400 as const }
    }

    const [updated] = await tx.update(attendances)
      .set({
        ...(body.checkInTime ? { checkInTime: new Date(body.checkInTime) } : {}),
        ...(body.checkOutTime !== undefined ? { checkOutTime: body.checkOutTime ? new Date(body.checkOutTime) : null } : {}),
        manualEditedAt: new Date(),
        manualEditedBy: authUser.id,
        updatedAt: new Date(),
      })
      .where(eq(attendances.id, id))
      .returning()
    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'attendance.correct', module: 'hris', recordId: id,
      oldValues: { checkInTime: row.check_in_time, checkOutTime: row.check_out_time },
      newValues: { checkInTime: updated.checkInTime, checkOutTime: updated.checkOutTime },
    }, { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null })
    return { attendance: updated }
  })

  if ('error' in result) return c.json({ error: result.error }, result.status)
  return c.json({ attendance: result.attendance })
})

attendancesRouter.post('/check-out', validate(checkOutSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { latitude, longitude, photoUrl } = getValidated<typeof checkOutSchema>(c, 'json')!
  const today = todayWIB()

  const result = await db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      select id, check_out_time from attendances
      where tenant_id = ${tenant.tenantId} and user_id = ${authUser.id}
        and attendance_date = ${today} and deleted_at is null
      for update
    `)
    const existing = (rows as unknown as Array<Record<string, unknown>>)[0] as
      | { id: string; check_out_time: string | null }
      | undefined
    if (!existing) return { error: 'No check-in found today', status: 400 as const }
    if (existing.check_out_time) return { error: 'Already checked out today', status: 400 as const }

    const [updated] = await tx
      .update(attendances)
      .set({
        checkOutTime: new Date(),
        checkOutLatLong: latitude && longitude ? `${latitude},${longitude}` : null,
        checkOutPhotoUrl: photoUrl,
        updatedAt: new Date(),
      })
      .where(eq(attendances.id, existing.id))
      .returning()
    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'attendance.check_out', module: 'hris', recordId: updated.id,
      newValues: { attendanceDate: today },
    }, { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null })
    return { attendance: updated }
  })

  if ('error' in result) return c.json({ error: result.error }, result.status)
  return c.json({ attendance: result.attendance })
})

export default attendancesRouter
