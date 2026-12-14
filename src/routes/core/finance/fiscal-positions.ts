import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and } from 'drizzle-orm'
import { db } from '../../../db'
import { fiscalPositions, fiscalPositionTaxMappings, financeTaxCodes } from '../../../db/schema'
import { recordAudit } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

function httpError(status: 400 | 404 | 409, message: string) {
  const e = new Error(message) as Error & { status: number }
  e.status = status
  return e
}

export const fiscalPositionsRouter = new Hono<{ Variables: Variables }>()
fiscalPositionsRouter.use('*', authMiddleware)
fiscalPositionsRouter.use('*', tenantMiddleware)
fiscalPositionsRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*' && c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
  await next()
})
fiscalPositionsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

const createPositionSchema = z.object({ name: z.string().min(1).max(255) })

fiscalPositionsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(fiscalPositions)
    .where(and(eq(fiscalPositions.tenantId, tenant.tenantId), eq(fiscalPositions.isActive, true)))
    .orderBy(fiscalPositions.name)
  return c.json({ fiscalPositions: rows, total: rows.length })
})

fiscalPositionsRouter.post('/', validate(createPositionSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof createPositionSchema>(c, 'json')!
  const [row] = await db.insert(fiscalPositions).values({ tenantId: tenant.tenantId, name: body.name.trim() }).returning()
  await recordAudit(c, tenant.tenantId, { action: 'fiscal_position.create', module: 'finance', recordId: row.id, newValues: { name: row.name } })
  return c.json({ fiscalPosition: row }, 201)
})

fiscalPositionsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [pos] = await db.select().from(fiscalPositions)
    .where(and(eq(fiscalPositions.id, id), eq(fiscalPositions.tenantId, tenant.tenantId))).limit(1)
  if (!pos) return c.json({ error: 'Fiscal position not found' }, 404)
  const mappings = await db.select({
    id: fiscalPositionTaxMappings.id,
    taxCodeInId: fiscalPositionTaxMappings.taxCodeInId,
    taxCodeInCode: financeTaxCodes.code,
    taxCodeOutId: fiscalPositionTaxMappings.taxCodeOutId,
  }).from(fiscalPositionTaxMappings)
    .innerJoin(financeTaxCodes, eq(financeTaxCodes.id, fiscalPositionTaxMappings.taxCodeInId))
    .where(eq(fiscalPositionTaxMappings.positionId, id))
  const outCodes = mappings.length > 0
    ? await db.select().from(financeTaxCodes).where(and(eq(financeTaxCodes.tenantId, tenant.tenantId)))
    : []
  const outById = new Map(outCodes.map((o) => [o.id, o]))
  return c.json({
    fiscalPosition: pos,
    mappings: mappings.map((m) => ({ ...m, taxCodeOut: outById.get(m.taxCodeOutId) ?? null })),
  })
})

fiscalPositionsRouter.patch('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; isActive?: boolean }
  const [existing] = await db.select().from(fiscalPositions)
    .where(and(eq(fiscalPositions.id, id), eq(fiscalPositions.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Fiscal position not found' }, 404)
  const [updated] = await db.update(fiscalPositions).set({
    ...(body.name !== undefined ? { name: String(body.name).slice(0, 255) } : {}),
    ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
    updatedAt: new Date(),
  }).where(eq(fiscalPositions.id, id)).returning()
  return c.json({ fiscalPosition: updated })
})

fiscalPositionsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [existing] = await db.select().from(fiscalPositions)
    .where(and(eq(fiscalPositions.id, id), eq(fiscalPositions.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Fiscal position not found' }, 404)
  await db.update(fiscalPositions).set({ isActive: false, updatedAt: new Date() }).where(eq(fiscalPositions.id, id))
  return c.json({ message: 'Fiscal position deactivated' })
})

const mappingsSchema = z.object({
  mappings: z.array(z.object({
    taxCodeInId: z.string().uuid(),
    taxCodeOutId: z.string().uuid(),
  })).max(200),
})

fiscalPositionsRouter.put('/:id/mappings', validate(mappingsSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof mappingsSchema>(c, 'json')!
  try {
    const saved = await db.transaction(async (tx: Tx) => {
      const [pos] = await tx.select().from(fiscalPositions)
        .where(and(eq(fiscalPositions.id, id), eq(fiscalPositions.tenantId, tenant.tenantId))).limit(1)
      if (!pos) throw httpError(404, 'Fiscal position not found')
      const ids = [...new Set([...body.mappings.map((m) => m.taxCodeInId), ...body.mappings.map((m) => m.taxCodeOutId)])]
      if (ids.length > 0) {
        const codes = await tx.select({ id: financeTaxCodes.id }).from(financeTaxCodes)
          .where(and(eq(financeTaxCodes.tenantId, tenant.tenantId)))
        const owned = new Set(codes.map((x) => x.id))
        if (ids.some((x) => !owned.has(x))) throw httpError(404, 'Tax code not found in this tenant')
      }
      await tx.delete(fiscalPositionTaxMappings).where(eq(fiscalPositionTaxMappings.positionId, id))
      if (body.mappings.length > 0) {
        await tx.insert(fiscalPositionTaxMappings).values(body.mappings.map((m) => ({
          tenantId: tenant.tenantId, positionId: id, taxCodeInId: m.taxCodeInId, taxCodeOutId: m.taxCodeOutId,
        })))
      }
      return pos
    })
    return c.json({ fiscalPosition: saved })
  } catch (err) {
    const e = err as { status?: number; message?: string }
    if (e.status) return c.json({ error: e.message }, e.status as 400 | 404 | 409)
    throw err
  }
})
