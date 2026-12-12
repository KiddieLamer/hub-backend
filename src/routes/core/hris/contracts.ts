import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { hrContracts, tenantMembers } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAuditTx } from '../../../lib/audit'
import { parsePagination, paginated } from '../../../lib/pagination'
import { count } from 'drizzle-orm'

type Variables = AuthVariables & TenantVariables

const contractsRouter = new Hono<{ Variables: Variables }>()
contractsRouter.use('*', authMiddleware)
contractsRouter.use('*', tenantMiddleware)
contractsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
contractsRouter.use('*', requireModuleAccess('hris:read', 'hris:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class ContractError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

function todayWIB(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())
}

const moneyString = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Nominal harus desimal skala-2')

const createContractSchema = z.object({
  userId: z.string().uuid(),
  wageBasic: moneyString,
  startDate: z.string().min(1),
  endDate: z.string().optional(),
  notes: z.string().max(5000).optional(),
})

const contractStatusSchema = z.object({
  status: z.enum(['open', 'closed', 'cancelled']),
})

const TRANSITIONS: Record<string, string[]> = {
  draft: ['open', 'cancelled'],
  open: ['closed', 'cancelled'],
  closed: [],
  cancelled: [],
}

async function assertMember(tx: Tx, tenantId: string, userId: string) {
  const m = await tx.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId), isNull(tenantMembers.deletedAt)),
    columns: { userId: true },
  })
  if (!m) throw new ContractError(404, 'User not found in this tenant')
}

type LockedContract = { id: string; userId: string; status: string }

async function lockContract(tx: Tx, tenantId: string, id: string): Promise<LockedContract | null> {
  const rows = await tx.execute(sql`
    select id, user_id, status from hr_contracts
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return { id: String(r.id), userId: String(r.user_id), status: String(r.status) }
}

contractsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const pagination = parsePagination(c)
  const conditions = [eq(hrContracts.tenantId, tenant.tenantId), isNull(hrContracts.deletedAt)]
  const userId = c.req.query('userId')
  const status = c.req.query('status')
  if (userId) conditions.push(eq(hrContracts.userId, userId))
  if (status) conditions.push(eq(hrContracts.status, status))
  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.hrContracts.findMany({
      where,
      orderBy: (fields, { desc: d }) => [d(fields.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(hrContracts).where(where),
  ])
  return c.json(paginated('contracts', data, Number(total), pagination))
})

contractsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const contract = await db.query.hrContracts.findFirst({
    where: and(eq(hrContracts.id, id), eq(hrContracts.tenantId, tenant.tenantId), isNull(hrContracts.deletedAt)),
  })
  if (!contract) return c.json({ error: 'Contract not found' }, 404)
  return c.json({ contract })
})

contractsRouter.post('/', validate(createContractSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createContractSchema>(c, 'json')!

  if (body.endDate && body.endDate < body.startDate) {
    return c.json({ error: 'Rentang tanggal kontrak tidak valid' }, 400)
  }

  try {
    const contract = await db.transaction(async (tx) => {
      // Hub-admin boleh membuat kontrak untuk dirinya tanpa baris
      // membership; target orang lain tetap wajib member aktif tenant.
      if (!(authUser.platformRole === 'hub-admin' && body.userId === authUser.id)) {
        await assertMember(tx, tenant.tenantId, body.userId)
      }
      const [row] = await tx.insert(hrContracts).values({
        tenantId: tenant.tenantId,
        userId: body.userId,
        wageBasic: body.wageBasic,
        startDate: body.startDate,
        endDate: body.endDate ?? null,
        notes: body.notes ?? null,
        createdBy: authUser.id,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'hr_contract.create', module: 'hris', recordId: row.id,
        newValues: { userId: body.userId, wageBasic: body.wageBasic, startDate: body.startDate, status: row.status },
      }, auditMeta(c))
      return row
    })
    return c.json({ contract }, 201)
  } catch (e) {
    if (e instanceof ContractError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

contractsRouter.patch('/:id/status', validate(contractStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof contractStatusSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockContract(tx, tenant.tenantId, id)
      if (!row) throw new ContractError(404, 'Contract not found')
      if (!(TRANSITIONS[row.status] ?? []).includes(body.status)) {
        throw new ContractError(409, `Transisi ${row.status} ke ${body.status} tidak diizinkan`)
      }
      const [out] = await tx.update(hrContracts)
        .set({ status: body.status, updatedAt: new Date() })
        .where(eq(hrContracts.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'hr_contract.status', module: 'hris', recordId: id,
        oldValues: { status: row.status }, newValues: { status: body.status },
      }, auditMeta(c))
      return out
    })
    return c.json({ contract: updated })
  } catch (e) {
    if (e instanceof ContractError) return c.json({ error: e.message }, e.status)
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Karyawan ini sudah memiliki kontrak open lain' }, 409)
    }
    throw e
  }
})

// Transisi waktu on-demand (belum ada scheduler di app — dipanggil manual/
// job terjadwal eksternal): buka draft yang tanggal mulainya tercapai
// (lewati bila user sudah punya kontrak open), tutup yang berakhir.
contractsRouter.post('/run-transitions', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const today = todayWIB()

  const counts = await db.transaction(async (tx) => {
    let opened = 0
    let closed = 0
    let skipped = 0

    const dueToOpen = await tx.execute(sql`
      select id, user_id from hr_contracts
      where tenant_id = ${tenant.tenantId} and status = 'draft' and deleted_at is null
        and start_date <= ${today}
      order by start_date, id
      for update
    `)
    for (const r of dueToOpen as unknown as Array<{ id: string; user_id: string }>) {
      const conflict = await tx.execute(sql`
        select id from hr_contracts
        where tenant_id = ${tenant.tenantId} and user_id = ${r.user_id}
          and status = 'open' and deleted_at is null
        limit 1
      `)
      if ((conflict as unknown as unknown[]).length > 0) { skipped++; continue }
      await tx.update(hrContracts)
        .set({ status: 'open', updatedAt: new Date() })
        .where(eq(hrContracts.id, r.id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'hr_contract.auto_open', module: 'hris', recordId: r.id,
        oldValues: { status: 'draft' }, newValues: { status: 'open' },
      }, auditMeta(c))
      opened++
    }

    const dueToClose = await tx.execute(sql`
      select id from hr_contracts
      where tenant_id = ${tenant.tenantId} and status = 'open' and deleted_at is null
        and end_date is not null and end_date < ${today}
      for update
    `)
    for (const r of dueToClose as unknown as Array<{ id: string }>) {
      await tx.update(hrContracts)
        .set({ status: 'closed', updatedAt: new Date() })
        .where(eq(hrContracts.id, r.id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'hr_contract.auto_close', module: 'hris', recordId: r.id,
        oldValues: { status: 'open' }, newValues: { status: 'closed' },
      }, auditMeta(c))
      closed++
    }

    return { opened, closed, skipped }
  })

  return c.json({ ok: true, today, ...counts })
})

contractsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockContract(tx, tenant.tenantId, id)
      if (!row) throw new ContractError(404, 'Contract not found')
      if (row.status !== 'draft') {
        throw new ContractError(409, `Kontrak berstatus ${row.status} tidak dapat dihapus`)
      }
      await tx.update(hrContracts)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(hrContracts.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'hr_contract.delete', module: 'hris', recordId: id,
        oldValues: { status: row.status },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof ContractError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Contract deleted' })
})

export default contractsRouter
