import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { eq, and, count, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { overtimeRequests, payrollProfiles } from '../../../db/schema'
import { recordAuditTx } from '../../../lib/audit'
import { divRoundHalfUp, fromCents, lineAmountCents, toCents } from '../../../lib/money'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccessExcept } from '../../../middleware/rbac'
import { requireApprover } from '../../../lib/approvals'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const overtimeRouter = new Hono<{ Variables: Variables }>()
overtimeRouter.use('*', authMiddleware)
overtimeRouter.use('*', tenantMiddleware)
overtimeRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
overtimeRouter.use('*', requireModuleAccessExcept('hris:read', 'hris:write', [{ suffix: '/approve' }, { suffix: '/reject' }]))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class OvertimeError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: Context) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

type LockedOvertime = { id: string; userId: string; totalHours: string; multiplierRate: string; status: string }

async function lockOvertimeRow(tx: Tx, tenantId: string, id: string): Promise<LockedOvertime | null> {
  const rows = await tx.execute(sql`
    select id, user_id, total_hours, multiplier_rate, status from overtime_requests
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return { id: String(r.id), userId: String(r.user_id), totalHours: String(r.total_hours), multiplierRate: String(r.multiplier_rate), status: String(r.status) }
}

function canManageOvertime(c: Context, row: LockedOvertime): boolean {
  const authUser = c.get('user') as { id: string; platformRole?: string }
  const tenant = c.get('tenant') as { tenantRole?: string }
  return authUser.id === row.userId
    || authUser.platformRole === 'hub-admin'
    || tenant.tenantRole === 'owner'
    || tenant.tenantRole === 'admin'
}

/**
 * Snapshot nilai lembur (P1-hris-audit): totalHours × multiplierRate ×
 * (basicSalary profil / 173) dalam cents, semua via helper skala-2 yang ada.
 * Pembagi 173 jam/bulan mengikuti usulan §2.3 dokumen rancangan Gelombang B.
 * Tanpa profil/basicSalary → null (tidak dikarang).
 */
function overtimeAmountCents(totalHours: string, multiplierRate: string, basicSalary: string): bigint {
  const hourlyCents = divRoundHalfUp(toCents(basicSalary), 173n)
  const productScaled4 = toCents(totalHours) * toCents(multiplierRate)
  const units = productScaled4 / 10_000n
  const frac = String(productScaled4 % 10_000n).padStart(4, '0')
  return lineAmountCents(`${units}.${frac}`, fromCents(hourlyCents))
}

const overtimeSchema = z.object({
  overtimeDate: z.string(),
  startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  totalHours: z.number().min(0.5).max(24),
  multiplierRate: z.number().min(1).max(4).default(1.5),
})

overtimeRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const pagination = parsePagination(c)
  const where = and(eq(overtimeRequests.tenantId, tenant.tenantId), eq(overtimeRequests.userId, authUser.id), isNull(overtimeRequests.deletedAt))

  const [data, [{ value: total }]] = await Promise.all([
    db.query.overtimeRequests.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.overtimeDate)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(overtimeRequests).where(where),
  ])

  return c.json(paginated('overtimeRequests', data, Number(total), pagination))
})

overtimeRouter.post('/', validate(overtimeSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof overtimeSchema>(c, 'json')!

  const request = await db.transaction(async (tx) => {
    const [row] = await tx.insert(overtimeRequests).values({
      tenantId: tenant.tenantId,
      userId: authUser.id,
      overtimeDate: body.overtimeDate,
      startTime: body.startTime,
      endTime: body.endTime,
      totalHours: String(body.totalHours),
      multiplierRate: String(body.multiplierRate),
    }).returning()
    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'overtime.create', module: 'hris', recordId: row.id,
      newValues: { overtimeDate: body.overtimeDate, totalHours: String(body.totalHours), multiplierRate: String(body.multiplierRate), status: row.status },
    }, auditMeta(c))
    return row
  })

  return c.json({ overtimeRequest: request }, 201)
})

overtimeRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const overtimeRequest = await db.query.overtimeRequests.findFirst({
    where: and(eq(overtimeRequests.id, id), eq(overtimeRequests.tenantId, tenant.tenantId), isNull(overtimeRequests.deletedAt)),
  })

  if (!overtimeRequest) {
    return c.json({ error: 'Overtime request not found' }, 404)
  }

  return c.json({ overtimeRequest })
})

overtimeRouter.patch('/:id', validate(overtimeSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof overtimeSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockOvertimeRow(tx, tenant.tenantId, id)
      if (!row) throw new OvertimeError(404, 'Overtime request not found')
      if (row.status !== 'pending') {
        throw new OvertimeError(409, `Pengajuan berstatus ${row.status} tidak dapat diubah`)
      }
      const [out] = await tx.update(overtimeRequests)
        .set({ ...body, totalHours: body.totalHours ? String(body.totalHours) : undefined, multiplierRate: body.multiplierRate ? String(body.multiplierRate) : undefined, updatedAt: new Date() })
        .where(eq(overtimeRequests.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'overtime.update', module: 'hris', recordId: id,
        newValues: { totalHours: out.totalHours, multiplierRate: out.multiplierRate },
      }, auditMeta(c))
      return out
    })
    return c.json({ overtimeRequest: updated })
  } catch (e) {
    if (e instanceof OvertimeError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

overtimeRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockOvertimeRow(tx, tenant.tenantId, id)
      if (!row) throw new OvertimeError(404, 'Overtime request not found')
      if (!canManageOvertime(c, row)) throw new OvertimeError(404, 'Overtime request not found')
      if (!['pending', 'rejected'].includes(row.status)) {
        throw new OvertimeError(409, `Pengajuan berstatus ${row.status} tidak dapat dihapus`)
      }
      await tx.update(overtimeRequests)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(overtimeRequests.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'overtime.delete', module: 'hris', recordId: id,
        oldValues: { status: row.status },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof OvertimeError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Overtime request deleted' })
})

async function overtimeRequester(c: Context) {
  const tenant = c.get('tenant') as { tenantId: string }
  const { id } = c.req.param()
  const req = await db.query.overtimeRequests.findFirst({
    where: and(eq(overtimeRequests.id, id), eq(overtimeRequests.tenantId, tenant.tenantId), isNull(overtimeRequests.deletedAt)),
    columns: { userId: true },
  })
  return req ? { requesterUserId: req.userId } : null
}

overtimeRouter.patch(
  '/:id/approve',
  requireApprover(overtimeRequester, { permission: 'hris:approve' }),
  async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockOvertimeRow(tx, tenant.tenantId, id)
      if (!row) throw new OvertimeError(404, 'Overtime request not found')
      if (row.status !== 'pending') {
        throw new OvertimeError(409, `Pengajuan berstatus ${row.status} tidak dapat disetujui`)
      }

      // Snapshot nilai lembur dari profil pemohon (P1); tanpa profil → null.
      let amount: string | null = null
      const profile = await tx.query.payrollProfiles.findFirst({
        where: and(
          eq(payrollProfiles.tenantId, tenant.tenantId),
          eq(payrollProfiles.userId, row.userId),
          isNull(payrollProfiles.deletedAt),
        ),
        columns: { basicSalary: true },
      })
      if (profile) {
        amount = fromCents(overtimeAmountCents(row.totalHours, row.multiplierRate, String(profile.basicSalary)))
      }

      const [out] = await tx.update(overtimeRequests)
        .set({ status: 'approved', amount, approvedBy: authUser.id, updatedAt: new Date() })
        .where(eq(overtimeRequests.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'overtime.approve', module: 'hris', recordId: id,
        oldValues: { status: row.status }, newValues: { status: 'approved', amount },
      }, auditMeta(c))
      return out
    })
    return c.json({ overtimeRequest: updated })
  } catch (e) {
    if (e instanceof OvertimeError) return c.json({ error: e.message }, e.status)
    throw e
  }
  },
)

overtimeRouter.patch(
  '/:id/reject',
  requireApprover(overtimeRequester, { permission: 'hris:approve' }),
  async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockOvertimeRow(tx, tenant.tenantId, id)
      if (!row) throw new OvertimeError(404, 'Overtime request not found')
      if (row.status !== 'pending') {
        throw new OvertimeError(409, `Pengajuan berstatus ${row.status} tidak dapat ditolak`)
      }
      const [out] = await tx.update(overtimeRequests)
        .set({ status: 'rejected', approvedBy: authUser.id, updatedAt: new Date() })
        .where(eq(overtimeRequests.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'overtime.reject', module: 'hris', recordId: id,
        oldValues: { status: row.status }, newValues: { status: 'rejected' },
      }, auditMeta(c))
      return out
    })
    return c.json({ overtimeRequest: updated })
  } catch (e) {
    if (e instanceof OvertimeError) return c.json({ error: e.message }, e.status)
    throw e
  }
  },
)

export default overtimeRouter
