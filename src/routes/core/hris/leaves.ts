import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { eq, and, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { leaveTypes, leaveRequests } from '../../../db/schema'
import { recordAuditTx } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccessExcept } from '../../../middleware/rbac'
import { requireApprover } from '../../../lib/approvals'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const leavesRouter = new Hono<{ Variables: Variables }>()
leavesRouter.use('*', authMiddleware)
leavesRouter.use('*', tenantMiddleware)
leavesRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
leavesRouter.use('*', requireModuleAccessExcept('hris:read', 'hris:write', [{ suffix: '/approve' }, { suffix: '/reject' }]))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class LeaveError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: Context) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

type LockedLeave = {
  id: string; userId: string; leaveTypeId: string | null; startDate: string; endDate: string
  totalDays: number; status: string
}

async function lockLeaveRow(tx: Tx, tenantId: string, id: string): Promise<LockedLeave | null> {
  const rows = await tx.execute(sql`
    select id, user_id, leave_type_id, start_date, end_date, total_days, status
    from leave_requests
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return {
    id: String(r.id), userId: String(r.user_id),
    leaveTypeId: (r.leave_type_id as string | null) ?? null,
    startDate: String(r.start_date).slice(0, 10), endDate: String(r.end_date).slice(0, 10),
    totalDays: Number(r.total_days), status: String(r.status),
  }
}

function canManageLeave(c: Context, row: LockedLeave): boolean {
  const authUser = c.get('user') as { id: string; platformRole?: string }
  const tenant = c.get('tenant') as { tenantRole?: string }
  return authUser.id === row.userId
    || authUser.platformRole === 'hub-admin'
    || tenant.tenantRole === 'owner'
    || tenant.tenantRole === 'admin'
}

const leaveTypeSchema = z.object({
  name: z.string().min(1).max(100),
  isPaid: z.boolean().default(true),
  totalQuota: z.number().min(0),
  description: z.string().max(500).optional(),
})

const leaveRequestSchema = z.object({
  leaveTypeId: z.string().uuid(),
  startDate: z.string(),
  endDate: z.string(),
  totalDays: z.number().min(1),
  reason: z.string().min(1),
  attachmentUrl: z.string().url().optional(),
})

// Leave Types
leavesRouter.get('/types', async (c) => {
  const tenant = c.get('tenant')
  const data = await db.query.leaveTypes.findMany({
    where: and(eq(leaveTypes.tenantId, tenant.tenantId), isNull(leaveTypes.deletedAt)),
  })
  return c.json({ leaveTypes: data })
})

leavesRouter.post('/types', validate(leaveTypeSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof leaveTypeSchema>(c, 'json')!

  const [leaveType] = await db.insert(leaveTypes).values({
    ...body,
    tenantId: tenant.tenantId,
  }).returning()

  return c.json({ leaveType }, 201)
})

leavesRouter.patch('/types/:id', validate(leaveTypeSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof leaveTypeSchema>(c, 'json')!

  const [updated] = await db
    .update(leaveTypes)
    .set({ ...body })
    .where(and(eq(leaveTypes.id, id), eq(leaveTypes.tenantId, tenant.tenantId), isNull(leaveTypes.deletedAt)))
    .returning()

  if (!updated) {
    return c.json({ error: 'Leave type not found' }, 404)
  }

  return c.json({ leaveType: updated })
})

leavesRouter.delete('/types/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const [deleted] = await db
    .update(leaveTypes)
    .set({ deletedAt: new Date() })
    .where(and(eq(leaveTypes.id, id), eq(leaveTypes.tenantId, tenant.tenantId), isNull(leaveTypes.deletedAt)))
    .returning({ id: leaveTypes.id })

  if (!deleted) {
    return c.json({ error: 'Leave type not found' }, 404)
  }

  return c.json({ message: 'Leave type deleted' })
})

// Leave Requests
leavesRouter.get('/requests', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const data = await db.query.leaveRequests.findMany({
    where: and(eq(leaveRequests.tenantId, tenant.tenantId), eq(leaveRequests.userId, authUser.id), isNull(leaveRequests.deletedAt)),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
  })
  return c.json({ leaveRequests: data })
})

leavesRouter.post('/requests', validate(leaveRequestSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof leaveRequestSchema>(c, 'json')!

  const startMs = Date.parse(body.startDate)
  const endMs = Date.parse(body.endDate)
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return c.json({ error: 'Rentang tanggal cuti tidak valid' }, 400)
  }
  // Otoritas server: totalDays dihitung inklusif dari rentang (input klien
  // tetap diterima schema lama tetapi tidak dipercaya).
  const totalDays = Math.floor((endMs - startMs) / 86_400_000) + 1

  try {
    const request = await db.transaction(async (tx) => {
      const type = await tx.query.leaveTypes.findFirst({
        where: and(eq(leaveTypes.id, body.leaveTypeId), eq(leaveTypes.tenantId, tenant.tenantId), isNull(leaveTypes.deletedAt)),
        columns: { id: true },
      })
      if (!type) throw new LeaveError(404, 'Leave type not found in this tenant')

      const overlap = await tx.execute(sql`
        select id from leave_requests
        where tenant_id = ${tenant.tenantId} and user_id = ${authUser.id}
          and deleted_at is null and status in ('pending', 'approved')
          and start_date <= ${body.endDate} and end_date >= ${body.startDate}
        limit 1
      `)
      if ((overlap as unknown as unknown[]).length > 0) {
        throw new LeaveError(409, 'Rentang cuti tumpang tindih dengan pengajuan lain')
      }

      const [row] = await tx.insert(leaveRequests).values({
        leaveTypeId: body.leaveTypeId,
        startDate: body.startDate,
        endDate: body.endDate,
        totalDays,
        reason: body.reason,
        attachmentUrl: body.attachmentUrl ?? null,
        tenantId: tenant.tenantId,
        userId: authUser.id,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'leave.create', module: 'hris', recordId: row.id,
        newValues: { leaveTypeId: body.leaveTypeId, startDate: body.startDate, endDate: body.endDate, totalDays, status: row.status },
      }, auditMeta(c))
      return row
    })
    return c.json({ leaveRequest: request }, 201)
  } catch (e) {
    if (e instanceof LeaveError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

leavesRouter.delete('/requests/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockLeaveRow(tx, tenant.tenantId, id)
      if (!row) throw new LeaveError(404, 'Leave request not found')
      if (!canManageLeave(c, row)) throw new LeaveError(404, 'Leave request not found')
      if (!['pending', 'rejected'].includes(row.status)) {
        throw new LeaveError(409, `Pengajuan berstatus ${row.status} tidak dapat dihapus`)
      }
      await tx.update(leaveRequests)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(leaveRequests.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'leave.delete', module: 'hris', recordId: id,
        oldValues: { status: row.status },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof LeaveError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Leave request deleted' })
})

async function leaveRequester(c: Context) {
  const tenant = c.get('tenant') as { tenantId: string }
  const { id } = c.req.param()
  const req = await db.query.leaveRequests.findFirst({
    where: and(eq(leaveRequests.id, id), eq(leaveRequests.tenantId, tenant.tenantId), isNull(leaveRequests.deletedAt)),
    columns: { userId: true },
  })
  return req ? { requesterUserId: req.userId } : null
}

leavesRouter.patch(
  '/requests/:id/approve',
  requireApprover(leaveRequester, { permission: 'hris:approve' }),
  async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockLeaveRow(tx, tenant.tenantId, id)
      if (!row) throw new LeaveError(404, 'Leave request not found')
      if (row.status !== 'pending') {
        throw new LeaveError(409, `Pengajuan berstatus ${row.status} tidak dapat disetujui`)
      }

      if (row.leaveTypeId) {
        const type = await tx.query.leaveTypes.findFirst({
          where: and(eq(leaveTypes.id, row.leaveTypeId), eq(leaveTypes.tenantId, tenant.tenantId), isNull(leaveTypes.deletedAt)),
          columns: { totalQuota: true },
        })
        if (type && type.totalQuota > 0) {
          const year = row.startDate.slice(0, 4)
          const usedRows = await tx.execute(sql`
            select coalesce(sum(total_days), 0) as used from leave_requests
            where tenant_id = ${tenant.tenantId} and user_id = ${row.userId}
              and leave_type_id = ${row.leaveTypeId} and status = 'approved'
              and deleted_at is null and to_char(start_date, 'YYYY') = ${year}
          `)
          const used = Number((usedRows as unknown as Array<Record<string, unknown>>)[0]?.used ?? 0)
          if (used + row.totalDays > type.totalQuota) {
            throw new LeaveError(409, 'Kuota cuti tidak mencukupi')
          }
        }
      }

      const [out] = await tx.update(leaveRequests)
        .set({ status: 'approved', approvedBy: authUser.id, updatedAt: new Date() })
        .where(eq(leaveRequests.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'leave.approve', module: 'hris', recordId: id,
        oldValues: { status: row.status }, newValues: { status: 'approved', totalDays: row.totalDays },
      }, auditMeta(c))
      return out
    })
    return c.json({ leaveRequest: updated })
  } catch (e) {
    if (e instanceof LeaveError) return c.json({ error: e.message }, e.status)
    throw e
  }
  },
)

leavesRouter.patch(
  '/requests/:id/reject',
  requireApprover(leaveRequester, { permission: 'hris:approve' }),
  async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockLeaveRow(tx, tenant.tenantId, id)
      if (!row) throw new LeaveError(404, 'Leave request not found')
      if (row.status !== 'pending') {
        throw new LeaveError(409, `Pengajuan berstatus ${row.status} tidak dapat ditolak`)
      }
      const [out] = await tx.update(leaveRequests)
        .set({ status: 'rejected', approvedBy: authUser.id, updatedAt: new Date() })
        .where(eq(leaveRequests.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'leave.reject', module: 'hris', recordId: id,
        oldValues: { status: row.status }, newValues: { status: 'rejected' },
      }, auditMeta(c))
      return out
    })
    return c.json({ leaveRequest: updated })
  } catch (e) {
    if (e instanceof LeaveError) return c.json({ error: e.message }, e.status)
    throw e
  }
  },
)

export default leavesRouter
