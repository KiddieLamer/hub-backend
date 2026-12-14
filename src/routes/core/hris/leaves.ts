import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { eq, and, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { leaveTypes, leaveRequests, leaveAllocations, tenantMembers, users } from '../../../db/schema'
import { recordAuditTx } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccessExcept, hasModulePermission } from '../../../middleware/rbac'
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

/** Hari kerja (Sen-Jum) inklusif dalam UTC — padanan hitungan Time Off Odoo. */
function workingDays(startYmd: string, endYmd: string): number {
  const parse = (v: string) => {
    const [y, m, d] = v.slice(0, 10).split('-').map(Number)
    return Date.UTC(y, (m ?? 1) - 1, d ?? 1)
  }
  let ms = parse(startYmd)
  const end = parse(endYmd)
  let count = 0
  while (ms <= end) {
    const day = new Date(ms).getUTCDay()
    if (day >= 1 && day <= 5) count += 1
    ms += 86_400_000
  }
  return count
}

type Balance = { mode: 'allocation' | 'quota'; limit: number; taken: number; reserved: number; remaining: number }

async function sumDays(tx: Tx, tenantId: string, userId: string, leaveTypeId: string, year: number, status: string): Promise<number> {
  const rows = await tx.execute(sql`
    select coalesce(sum(total_days), 0) as total from leave_requests
    where tenant_id = ${tenantId} and user_id = ${userId}
      and leave_type_id = ${leaveTypeId} and status = ${status}
      and deleted_at is null and to_char(start_date, 'YYYY') = ${String(year)}
  `)
  return Number((rows as unknown as Array<Record<string, unknown>>)[0]?.total ?? 0)
}

async function getBalance(tx: Tx, tenantId: string, userId: string, leaveTypeId: string, year: number): Promise<Balance> {
  const allocRows = await tx.select({ allocatedDays: leaveAllocations.allocatedDays }).from(leaveAllocations)
    .where(and(eq(leaveAllocations.tenantId, tenantId), eq(leaveAllocations.userId, userId), eq(leaveAllocations.leaveTypeId, leaveTypeId), eq(leaveAllocations.year, year), isNull(leaveAllocations.deletedAt)))
  const taken = await sumDays(tx, tenantId, userId, leaveTypeId, year, 'approved')
  const reserved = await sumDays(tx, tenantId, userId, leaveTypeId, year, 'pending')
  if (allocRows.length > 0) {
    const allocated = allocRows.reduce((acc, r) => acc + Number(r.allocatedDays), 0)
    return { mode: 'allocation', limit: allocated, taken, reserved, remaining: allocated - taken - reserved }
  }
  const type = await tx.query.leaveTypes.findFirst({
    where: and(eq(leaveTypes.id, leaveTypeId), eq(leaveTypes.tenantId, tenantId), isNull(leaveTypes.deletedAt)),
    columns: { totalQuota: true },
  })
  const quota = Number(type?.totalQuota ?? 0)
  return { mode: 'quota', limit: quota, taken, reserved, remaining: quota - taken - reserved }
}

function canViewBalances(c: Context, targetUserId: string): boolean {
  const authUser = c.get('user') as { id: string; platformRole?: string }
  const tenant = c.get('tenant') as { tenantRole?: string }
  return authUser.id === targetUserId
    || authUser.platformRole === 'hub-admin'
    || tenant.tenantRole === 'owner'
    || tenant.tenantRole === 'admin'
    || hasModulePermission(c, 'hris:write')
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
  totalDays: z.number().min(0),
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
  // Otoritas server: totalDays = hari kerja (Sen-Jum) inklusif; input
  // klien tidak dipercaya.
  const totalDays = workingDays(body.startDate, body.endDate)
  if (totalDays <= 0) {
    return c.json({ error: 'Rentang cuti tidak mengandung hari kerja' }, 400)
  }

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

      const year = Number(body.startDate.slice(0, 4))
      const balance = await getBalance(tx, tenant.tenantId, authUser.id, body.leaveTypeId, year)
      if (balance.mode === 'allocation' && totalDays > balance.remaining) {
        throw new LeaveError(409, `Saldo cuti tidak mencukupi (sisa ${balance.remaining} hari)`)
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
        const year = Number(row.startDate.slice(0, 4))
        const balance = await getBalance(tx, tenant.tenantId, row.userId, row.leaveTypeId, year)
        if (balance.mode === 'allocation') {
          if (balance.taken + row.totalDays > balance.limit) {
            throw new LeaveError(409, 'Saldo cuti tidak mencukupi')
          }
        } else if (balance.limit > 0) {
          if (balance.taken + row.totalDays > balance.limit) {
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

// Saldo cuti per tipe (My Time ala Odoo): alokasi bila ada, fallback kuota tipe.
leavesRouter.get('/balances', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const targetUserId = c.req.query('userId') || authUser.id
  const year = Number(c.req.query('year') || new Date().getFullYear())
  if (!canViewBalances(c, targetUserId)) {
    return c.json({ error: 'Saldo cuti karyawan lain hanya dapat dilihat HR/approver' }, 403)
  }
  const balances = await db.transaction(async (tx) => {
    const types = await tx.query.leaveTypes.findMany({
      where: and(eq(leaveTypes.tenantId, tenant.tenantId), isNull(leaveTypes.deletedAt)),
      orderBy: (fields, { asc }) => [asc(fields.name)],
    })
    const out = []
    for (const t of types) {
      const b = await getBalance(tx, tenant.tenantId, targetUserId, t.id, year)
      out.push({ leaveTypeId: t.id, name: t.name, isPaid: t.isPaid, mode: b.mode, limit: b.limit, taken: b.taken, reserved: b.reserved, remaining: b.remaining })
    }
    return out
  })
  return c.json({ balances, userId: targetUserId, year })
})

const allocationSchema = z.object({
  userId: z.string().uuid(),
  leaveTypeId: z.string().uuid(),
  year: z.number().int().min(2000).max(2100),
  allocatedDays: z.number().int().min(0),
  notes: z.string().max(500).optional(),
})

// Beri/ubah alokasi jatah tahunan karyawan (hris:write lewat middleware router).
leavesRouter.post('/allocations', validate(allocationSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof allocationSchema>(c, 'json')!

  try {
    const saved = await db.transaction(async (tx) => {
      const type = await tx.query.leaveTypes.findFirst({
        where: and(eq(leaveTypes.id, body.leaveTypeId), eq(leaveTypes.tenantId, tenant.tenantId), isNull(leaveTypes.deletedAt)),
        columns: { id: true },
      })
      if (!type) throw new LeaveError(404, 'Leave type not found in this tenant')

      const member = await tx.query.tenantMembers.findFirst({
        where: and(eq(tenantMembers.userId, body.userId), eq(tenantMembers.tenantId, tenant.tenantId)),
        columns: { userId: true },
      })
      if (!member) throw new LeaveError(404, 'Karyawan bukan member tenant ini')

      const existing = await tx.query.leaveAllocations.findFirst({
        where: and(eq(leaveAllocations.tenantId, tenant.tenantId), eq(leaveAllocations.userId, body.userId), eq(leaveAllocations.leaveTypeId, body.leaveTypeId), eq(leaveAllocations.year, body.year), isNull(leaveAllocations.deletedAt)),
      })
      let allocation
      if (existing) {
        const [row] = await tx.update(leaveAllocations)
          .set({ allocatedDays: body.allocatedDays, notes: body.notes ?? null, updatedAt: new Date() })
          .where(eq(leaveAllocations.id, existing.id))
          .returning()
        allocation = row
      } else {
        const [row] = await tx.insert(leaveAllocations).values({
          tenantId: tenant.tenantId,
          userId: body.userId,
          leaveTypeId: body.leaveTypeId,
          year: body.year,
          allocatedDays: body.allocatedDays,
          notes: body.notes ?? null,
          createdBy: authUser.id,
        }).returning()
        allocation = row
      }
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'leave.allocate', module: 'hris', recordId: allocation.id,
        newValues: { userId: body.userId, leaveTypeId: body.leaveTypeId, year: body.year, allocatedDays: body.allocatedDays },
      }, auditMeta(c))
      return allocation
    })
    return c.json({ allocation: saved }, 201)
  } catch (e) {
    if (e instanceof LeaveError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

leavesRouter.get('/allocations', async (c) => {
  const tenant = c.get('tenant')
  const data = await db.query.leaveAllocations.findMany({
    where: and(eq(leaveAllocations.tenantId, tenant.tenantId), isNull(leaveAllocations.deletedAt)),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
    limit: 500,
  })
  return c.json({ allocations: data })
})

// Daftar pengajuan seluruh tenant untuk management/approver (hris:write).
leavesRouter.get('/requests/management', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select({
    id: leaveRequests.id, userId: leaveRequests.userId, requesterName: users.fullName,
    leaveTypeId: leaveRequests.leaveTypeId, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate,
    totalDays: leaveRequests.totalDays, reason: leaveRequests.reason, status: leaveRequests.status,
    createdAt: leaveRequests.createdAt,
  }).from(leaveRequests)
    .leftJoin(users, eq(users.id, leaveRequests.userId))
    .where(and(eq(leaveRequests.tenantId, tenant.tenantId), isNull(leaveRequests.deletedAt)))
    .orderBy(sql`${leaveRequests.createdAt} desc`)
    .limit(200)
  return c.json({ leaveRequests: rows })
})

export default leavesRouter
