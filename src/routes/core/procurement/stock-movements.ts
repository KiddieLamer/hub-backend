import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, count } from 'drizzle-orm'
import { db } from '../../../db'
import { stockMovements, catalogItems } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'
import { applyStockMovement, StockError } from '../../../lib/stock'
import { projects } from '../../../db/schema'

type Variables = AuthVariables & TenantVariables

const stockMovementsRouter = new Hono<{ Variables: Variables }>()
stockMovementsRouter.use('*', authMiddleware)
stockMovementsRouter.use('*', tenantMiddleware)
stockMovementsRouter.use('*', platformScopeGuard('/api/stock-movements', (c) => c.json(paginated('movements', [], 0, parsePagination(c)))))
stockMovementsRouter.use('*', requireModuleAccess('procurement:read', 'procurement:write'))

const adjustSchema = z.object({
  itemId: z.string().uuid(),
  quantity: z.number().int().positive(),
  type: z.enum(['in', 'out']),
  locationId: z.string().uuid().nullable().optional(),
  notes: z.string().optional(),
})

const projectUseSchema = z.object({
  itemId: z.string().uuid(),
  quantity: z.number().int().positive(),
  projectId: z.string().uuid(),
  locationId: z.string().uuid().nullable().optional(),
  notes: z.string().optional(),
})

// List stock movements
stockMovementsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { catalogItemId, movementType, projectId, locationId } = c.req.query()
  const pagination = parsePagination(c)

  const conditions: SQL[] = [eq(stockMovements.tenantId, tenant.tenantId)]

  if (catalogItemId) conditions.push(eq(stockMovements.catalogItemId, catalogItemId))
  if (movementType) conditions.push(eq(stockMovements.movementType, movementType))
  if (projectId) conditions.push(eq(stockMovements.referenceProjectId, projectId))
  if (locationId) conditions.push(eq(stockMovements.locationId, locationId))

  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.stockMovements.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(stockMovements).where(where),
  ])

  return c.json(paginated('movements', data, Number(total), pagination))
})

// Get stock summary
stockMovementsRouter.get('/summary', async (c) => {
  const tenant = c.get('tenant')

  const items = await db.query.catalogItems.findMany({
    where: and(eq(catalogItems.isTrackInventory, true), eq(catalogItems.tenantId, tenant.tenantId)),
    orderBy: (fields, { asc }) => [asc(fields.name)],
  })

  const summary = items.map((item) => ({
    id: item.id,
    itemCode: item.itemCode,
    name: item.name,
    stockQuantity: item.stockQuantity,
    unit: item.unit,
  }))

  return c.json({ summary })
})

// Manual stock adjustment — lewat service stok tunggal (terkunci, movement bertanda).
stockMovementsRouter.post('/adjust', validate(adjustSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { itemId, quantity, type, locationId, notes } = getValidated<typeof adjustSchema>(c, 'json')!

  try {
    const result = await db.transaction(async (tx) =>
      applyStockMovement(tx, tenant.tenantId, {
        itemId,
        delta: type === 'in' ? quantity : -quantity,
        locationId: locationId ?? null,
        movementType: 'adjustment_opname',
        performedBy: authUser.id,
        notes,
      }),
    )
    return c.json({ stockBefore: result.stockBefore, stockAfter: result.stockAfter })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

// Project usage (out stock) — proyek wajib milik tenant yang sama.
stockMovementsRouter.post('/project-use', validate(projectUseSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { itemId, projectId, quantity, locationId, notes } = getValidated<typeof projectUseSchema>(c, 'json')!

  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, projectId), eq(projects.tenantId, tenant.tenantId)),
    columns: { id: true },
  })
  if (!project) return c.json({ error: 'Project not found in this tenant' }, 400)

  try {
    const result = await db.transaction(async (tx) =>
      applyStockMovement(tx, tenant.tenantId, {
        itemId,
        delta: -quantity,
        locationId: locationId ?? null,
        movementType: 'out_project',
        performedBy: authUser.id,
        referenceProjectId: projectId,
        notes,
      }),
    )
    return c.json({ stockBefore: result.stockBefore, stockAfter: result.stockAfter })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

export default stockMovementsRouter
