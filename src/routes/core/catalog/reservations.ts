import { Hono } from 'hono'
import { z } from 'zod'
import { and, count, eq } from 'drizzle-orm'
import { db } from '../../../db'
import { stockReservations } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'
import { reserveStock, releaseReservation, consumeReservation, stockAvailability, StockError } from '../../../lib/stock'

type Variables = AuthVariables & TenantVariables

export const reservationsRouter = new Hono<{ Variables: Variables }>()
reservationsRouter.use('*', authMiddleware)
reservationsRouter.use('*', tenantMiddleware)
reservationsRouter.use('*', platformScopeGuard('/api/catalog/reservations', (c) => c.json(paginated('reservations', [], 0, parsePagination(c)))))
reservationsRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const createSchema = z.object({
  itemId: z.string().uuid(),
  quantity: z.number().int().positive(),
  locationId: z.string().uuid().nullable().optional(),
  referenceType: z.enum(['manual', 'pos', 'booking']).default('manual'),
  referenceId: z.string().uuid().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
})

const consumeSchema = z.object({
  locationId: z.string().uuid().nullable().optional(),
  movementType: z.string().min(1).max(30).optional(),
})

reservationsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { itemId, status } = c.req.query()
  const pagination = parsePagination(c)

  const conditions = [eq(stockReservations.tenantId, tenant.tenantId)]
  if (itemId) conditions.push(eq(stockReservations.itemId, itemId))
  if (status) conditions.push(eq(stockReservations.status, status))
  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.stockReservations.findMany({
      where,
      orderBy: (f, { desc: d }) => [d(f.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(stockReservations).where(where),
  ])
  return c.json(paginated('reservations', data, Number(total), pagination))
})

reservationsRouter.get('/availability', async (c) => {
  const tenant = c.get('tenant')
  const itemId = c.req.query('itemId')
  const locationId = c.req.query('locationId') || undefined
  const reservationId = c.req.query('reservationId') || undefined
  if (!itemId) return c.json({ error: 'Parameter itemId wajib diisi' }, 400)

  try {
    const result = await db.transaction(async (tx) => stockAvailability(tx, tenant.tenantId, itemId, locationId, reservationId))
    return c.json(result)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

reservationsRouter.post('/', validate(createSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createSchema>(c, 'json')!

  try {
    const row = await db.transaction(async (tx) =>
      reserveStock(tx, tenant.tenantId, authUser.id, {
        itemId: body.itemId,
        quantity: body.quantity,
        locationId: body.locationId ?? null,
        referenceType: body.referenceType,
        referenceId: body.referenceId ?? null,
        expiresAt: body.expiresAt ?? null,
      }),
    )
    return c.json({ reservation: row }, 201)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

reservationsRouter.post('/:id/release', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  try {
    const row = await db.transaction(async (tx) => releaseReservation(tx, tenant.tenantId, id))
    return c.json({ reservation: row })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

reservationsRouter.post('/:id/consume', validate(consumeSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof consumeSchema>(c, 'json')!

  try {
    const result = await db.transaction(async (tx) =>
      consumeReservation(tx, tenant.tenantId, authUser.id, id, {
        locationId: body.locationId,
        movementType: body.movementType,
      }),
    )
    return c.json({ reservation: result.reservation, stockBefore: result.stockBefore, stockAfter: result.stockAfter })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})
