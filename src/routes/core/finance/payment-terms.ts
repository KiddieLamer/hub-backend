import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and } from 'drizzle-orm'
import { db } from '../../../db'
import { paymentTerms } from '../../../db/schema'
import { recordAudit } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

export const paymentTermsRouter = new Hono<{ Variables: Variables }>()
paymentTermsRouter.use('*', authMiddleware)
paymentTermsRouter.use('*', tenantMiddleware)
paymentTermsRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*' && c.req.method !== 'GET') {
    return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
paymentTermsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

const termLineSchema = z.object({
  percent: z.number().min(0).max(100),
  days: z.number().int().min(0).max(3650),
})

const termBaseSchema = z.object({
  name: z.string().min(1).max(255),
  lines: z.array(termLineSchema).min(1).max(24),
  cashDiscountPct: z.number().min(0).max(100).nullable().optional(),
  cashDiscountDays: z.number().int().min(0).max(3650).nullable().optional(),
})
const createTermSchema = termBaseSchema.superRefine((val, ctx) => {
  const sum = val.lines.reduce((a, l) => a + l.percent, 0)
  if (Math.abs(sum - 100) > 0.001) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Persentase cicilan harus berjumlah 100' })
  }
})

paymentTermsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(paymentTerms)
    .where(and(eq(paymentTerms.tenantId, tenant.tenantId), eq(paymentTerms.isActive, true)))
    .orderBy(paymentTerms.name)
  return c.json({ paymentTerms: rows, total: rows.length })
})

paymentTermsRouter.post('/', validate(createTermSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createTermSchema>(c, 'json')!
  const [row] = await db.insert(paymentTerms).values({
    tenantId: tenant.tenantId,
    name: body.name.trim(),
    lines: body.lines,
    cashDiscountPct: body.cashDiscountPct != null ? String(body.cashDiscountPct) : null,
    cashDiscountDays: body.cashDiscountDays ?? null,
  }).returning()
  await recordAudit(c, tenant.tenantId, { action: 'payment_term.create', module: 'finance', recordId: row.id, newValues: { name: row.name } })
  return c.json({ paymentTerm: row }, 201)
})

paymentTermsRouter.patch('/:id', validate(termBaseSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof termBaseSchema>(c, 'json')! as Partial<z.infer<typeof termBaseSchema>>
  const [existing] = await db.select().from(paymentTerms)
    .where(and(eq(paymentTerms.id, id), eq(paymentTerms.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Payment term not found' }, 404)
  const [updated] = await db.update(paymentTerms).set({
    ...(body.name !== undefined ? { name: body.name.trim() } : {}),
    ...(body.lines !== undefined ? { lines: body.lines } : {}),
    ...(body.cashDiscountPct !== undefined ? { cashDiscountPct: body.cashDiscountPct != null ? String(body.cashDiscountPct) : null } : {}),
    ...(body.cashDiscountDays !== undefined ? { cashDiscountDays: body.cashDiscountDays } : {}),
    updatedAt: new Date(),
  }).where(eq(paymentTerms.id, id)).returning()
  return c.json({ paymentTerm: updated })
})

paymentTermsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [existing] = await db.select().from(paymentTerms)
    .where(and(eq(paymentTerms.id, id), eq(paymentTerms.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Payment term not found' }, 404)
  await db.update(paymentTerms).set({ isActive: false, updatedAt: new Date() }).where(eq(paymentTerms.id, id))
  return c.json({ message: 'Payment term deactivated' })
})

