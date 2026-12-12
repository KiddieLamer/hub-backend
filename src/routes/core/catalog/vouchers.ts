import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, count, inArray, ilike } from 'drizzle-orm'
import { db } from '../../../db'
import { catalogVouchers, catalogItems } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const vouchersRouter = new Hono<{ Variables: Variables }>()
vouchersRouter.use('*', authMiddleware)
vouchersRouter.use('*', tenantMiddleware)
vouchersRouter.use('*', platformScopeGuard('/api/catalog/vouchers', (c) => c.json(paginated('vouchers', [], 0, parsePagination(c)))))
vouchersRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const datePattern = /^\d{4}-\d{2}-\d{2}$/
const voucherSchema = z.object({
  code: z.string().min(1).max(100),
  name: z.string().min(1).max(255),
  type: z.enum(['percentage', 'fixed']),
  value: z.number().positive(),
  minPurchase: z.number().min(0).default(0),
  startDate: z.string().regex(datePattern),
  endDate: z.string().regex(datePattern),
  status: z.enum(['active', 'inactive']).default('active'),
  scope: z.enum(['all', 'specific']).default('all'),
  itemIds: z.array(z.string().uuid()).default([]),
  quantity: z.number().int().min(1).max(10000).default(10),
  serialPrefix: z.string().min(1).max(50),
  issuedSerials: z.array(z.string()).optional(),
})

function serials(prefix: string, quantity: number) {
  return Array.from({ length: quantity }, (_, i) => `${prefix}-${String(i + 1).padStart(6, '0')}`)
}

async function validateRefs(tenantId: string, body: z.infer<typeof voucherSchema>) {
  if (body.endDate < body.startDate) throw new Error('Tanggal berakhir harus setelah tanggal mulai')
  if (body.scope === 'specific' && body.itemIds.length > 0) {
    const owned = await db
      .select({ id: catalogItems.id })
      .from(catalogItems)
      .where(and(eq(catalogItems.tenantId, tenantId), inArray(catalogItems.id, body.itemIds)))
    if (owned.length !== body.itemIds.length) throw new Error('Sebagian item voucher tidak ditemukan')
  }
}

vouchersRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status } = c.req.query()
  const conditions = [eq(catalogVouchers.tenantId, tenant.tenantId)]
  if (search) conditions.push(ilike(catalogVouchers.code, `%${search}%`))
  if (status) conditions.push(eq(catalogVouchers.status, status))
  const whereClause = and(...conditions)
  const pagination = parsePagination(c)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.catalogVouchers.findMany({
      where: whereClause,
      orderBy: (f, { desc }) => [desc(f.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(catalogVouchers).where(whereClause),
  ])
  return c.json(paginated('vouchers', data, Number(total), pagination))
})

vouchersRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const voucher = await db.query.catalogVouchers.findFirst({
    where: and(eq(catalogVouchers.id, id), eq(catalogVouchers.tenantId, tenant.tenantId)),
  })
  if (!voucher) return c.json({ error: 'Voucher not found' }, 404)
  return c.json({ voucher })
})

vouchersRouter.post('/', validate(voucherSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof voucherSchema>(c, 'json')!
  try {
    await validateRefs(tenant.tenantId, body)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Voucher tidak valid' }, 400)
  }

  const issue = body.issuedSerials && body.issuedSerials.length === body.quantity
    ? body.issuedSerials
    : serials(body.serialPrefix, body.quantity)
  const [voucher] = await db.insert(catalogVouchers).values({
    ...body,
    tenantId: tenant.tenantId,
    value: String(body.value),
    minPurchase: String(body.minPurchase),
    issuedSerials: issue,
  }).returning()
  return c.json({ voucher }, 201)
})

vouchersRouter.patch('/:id', validate(voucherSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof voucherSchema>(c, 'json')!
  const existing = await db.query.catalogVouchers.findFirst({
    where: and(eq(catalogVouchers.id, id), eq(catalogVouchers.tenantId, tenant.tenantId)),
  })
  if (!existing) return c.json({ error: 'Voucher not found' }, 404)

  const merged = { ...existing, ...body } as z.infer<typeof voucherSchema>
  try {
    await validateRefs(tenant.tenantId, merged)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Voucher tidak valid' }, 400)
  }

  const [updated] = await db
    .update(catalogVouchers)
    .set({
      ...body,
      value: body.value !== undefined ? String(body.value) : undefined,
      minPurchase: body.minPurchase !== undefined ? String(body.minPurchase) : undefined,
      updatedAt: new Date(),
    })
    .where(and(eq(catalogVouchers.id, id), eq(catalogVouchers.tenantId, tenant.tenantId)))
    .returning()
  return c.json({ voucher: updated })
})

vouchersRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const deleted = await db
    .delete(catalogVouchers)
    .where(and(eq(catalogVouchers.id, id), eq(catalogVouchers.tenantId, tenant.tenantId)))
    .returning({ id: catalogVouchers.id })
  if (deleted.length === 0) return c.json({ error: 'Voucher not found' }, 404)
  return c.json({ ok: true })
})

export default vouchersRouter
