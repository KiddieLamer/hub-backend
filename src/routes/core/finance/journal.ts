import { Hono } from 'hono'
import { z } from 'zod'
import { and, asc, desc, eq, gte, inArray, lte } from 'drizzle-orm'
import { db } from '../../../db'
import { accounts, journalEntries, journalLines, tenants, fiscalClosings } from '../../../db/schema'
import { recordAudit } from '../../../lib/audit'
import { ensureDefaultAccounts } from '../../../lib/journal'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

function platformGuard(c: any) {
  const tenant = c.get('tenant')
  return tenant?.tenantId === '*'
}

// ── Accounts (master akun tenant) ──────────────────────────────────────────
export const accountsRouter = new Hono<{ Variables: Variables }>()
accountsRouter.use('*', authMiddleware)
accountsRouter.use('*', tenantMiddleware)
accountsRouter.use('*', async (c, next) => {
  if (platformGuard(c) && c.req.method !== 'GET') {
    return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
accountsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

const ACCOUNT_TYPES = ['receivable', 'cash', 'revenue', 'tax_payable'] as const

const createAccountSchema = z.object({
  code: z.string().min(1).max(20),
  name: z.string().min(1).max(255),
  type: z.enum(ACCOUNT_TYPES),
  isActive: z.boolean().default(true),
})

const updateAccountSchema = z.object({
  code: z.string().min(1).max(20).optional(),
  name: z.string().min(1).max(255).optional(),
  type: z.enum(ACCOUNT_TYPES).optional(),
  isActive: z.boolean().optional(),
})

accountsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  if (tenant.tenantId === '*') return c.json({ accounts: [], total: 0 })

  // Seed empat akun default bila tenant belum pernah posting (idempoten).
  await db.transaction(async (tx) => {
    await ensureDefaultAccounts(tx, tenant.tenantId)
  })

  const rows = await db
    .select()
    .from(accounts)
    .where(eq(accounts.tenantId, tenant.tenantId))
    .orderBy(asc(accounts.code))
  return c.json({ accounts: rows, total: rows.length })
})

accountsRouter.post('/', validate(createAccountSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof createAccountSchema>(c, 'json')!
  try {
    const [row] = await db
      .insert(accounts)
      .values({ tenantId: tenant.tenantId, code: body.code, name: body.name, type: body.type, isActive: body.isActive })
      .returning()
    return c.json({ account: row }, 201)
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'Account code already exists in this tenant' }, 409)
    }
    throw err
  }
})

accountsRouter.patch('/:id', validate(updateAccountSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updateAccountSchema>(c, 'json')!
  try {
    const [row] = await db
      .update(accounts)
      .set({ ...body, updatedAt: new Date() })
      .where(and(eq(accounts.id, id), eq(accounts.tenantId, tenant.tenantId)))
      .returning()
    if (!row) return c.json({ error: 'Account not found' }, 404)
    return c.json({ account: row })
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'Account code already exists in this tenant' }, 409)
    }
    throw err
  }
})

// ── Journal entries (read-only; posting hanya lewat peristiwa operasional) ─
export const journalEntriesRouter = new Hono<{ Variables: Variables }>()
journalEntriesRouter.use('*', authMiddleware)
journalEntriesRouter.use('*', tenantMiddleware)
journalEntriesRouter.use('*', async (c, next) => {
  if (platformGuard(c) && c.req.method !== 'GET') {
    return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
journalEntriesRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

function periodBounds(period: string): { from: string; to: string } | null {
  if (period === 'all') return { from: '0001-01-01', to: '9999-12-31' }
  const m = /^(\d{4})-(\d{2})$/.exec(period)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  if (mo < 1 || mo > 12) return null
  const lastDay = new Date(y, mo, 0).getDate()
  return {
    from: `${period}-01`,
    to: `${period}-${String(lastDay).padStart(2, '0')}`,
  }
}

async function entriesWithLines(tenantId: string, rows: Array<typeof journalEntries.$inferSelect>) {
  if (rows.length === 0) return []
  const lines = await db
    .select()
    .from(journalLines)
    .where(and(eq(journalLines.tenantId, tenantId), inArray(journalLines.journalEntryId, rows.map((r) => r.id))))
    .orderBy(asc(journalLines.createdAt))
  const byEntry = new Map<string, typeof lines>()
  for (const line of lines) {
    const arr = byEntry.get(line.journalEntryId) ?? []
    arr.push(line)
    byEntry.set(line.journalEntryId, arr)
  }
  return rows.map((r) => ({ ...r, lines: byEntry.get(r.id) ?? [] }))
}

const lockDateSchema = z.object({ lockDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
journalEntriesRouter.post('/lock-date', validate(lockDateSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof lockDateSchema>(c, 'json')!
  await db.update(tenants).set({ lockDate: body.lockDate }).where(eq(tenants.id, tenant.tenantId))
  await recordAudit(c, tenant.tenantId, { action: 'fiscal.lock_date', module: 'finance', newValues: { lockDate: body.lockDate } })
  return c.json({ lockDate: body.lockDate })
})

const yearEndSchema = z.object({ year: z.number().int().min(2000).max(2100) })
journalEntriesRouter.post('/year-end-close', validate(yearEndSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof yearEndSchema>(c, 'json')!
  const lockDate = `${body.year}-12-31`
  try {
    const saved = await db.transaction(async (tx) => {
      const [row] = await tx.insert(fiscalClosings).values({
        tenantId: tenant.tenantId, fiscalYear: body.year, lockDate, closedBy: authUser.id,
      }).returning()
      await tx.update(tenants).set({ lockDate }).where(eq(tenants.id, tenant.tenantId))
      return row
    })
    await recordAudit(c, tenant.tenantId, { action: 'fiscal.year_end_close', module: 'finance', recordId: saved.id, newValues: { fiscalYear: body.year, lockDate } })
    return c.json({ fiscalClosing: saved }, 201)
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') return c.json({ error: 'Tahun buku sudah ditutup' }, 409)
    throw err
  }
})

journalEntriesRouter.get('/fiscal-closings', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(fiscalClosings)
    .where(eq(fiscalClosings.tenantId, tenant.tenantId))
    .orderBy(desc(fiscalClosings.fiscalYear))
  return c.json({ fiscalClosings: rows, total: rows.length })
})

journalEntriesRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const rawPeriod = c.req.query('period') ?? ''
  const now = new Date()
  const period = rawPeriod === '' ? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}` : rawPeriod
  const bounds = periodBounds(period)
  if (!bounds) return c.json({ error: 'Parameter period harus YYYY-MM atau all' }, 400)

  if (tenant.tenantId === '*') return c.json({ period, entries: [], total: 0 })

  const rows = await db
    .select()
    .from(journalEntries)
    .where(and(
      eq(journalEntries.tenantId, tenant.tenantId),
      gte(journalEntries.entryDate, bounds.from),
      lte(journalEntries.entryDate, bounds.to),
    ))
    .orderBy(desc(journalEntries.entryDate), desc(journalEntries.createdAt))

  const entries = await entriesWithLines(tenant.tenantId, rows)
  return c.json({ period, entries, total: entries.length })
})

journalEntriesRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [row] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.id, id), eq(journalEntries.tenantId, tenant.tenantId)))
    .limit(1)
  if (!row) return c.json({ error: 'Journal entry not found' }, 404)
  const [withLines] = await entriesWithLines(tenant.tenantId, [row])
  return c.json({ entry: withLines })
})
