import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, count, ilike } from 'drizzle-orm'
import { db } from '../../../db'
import { catalogLocations, catalogItemLocations } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const catalogLocationsRouter = new Hono<{ Variables: Variables }>()
catalogLocationsRouter.use('*', authMiddleware)
catalogLocationsRouter.use('*', tenantMiddleware)
catalogLocationsRouter.use('*', platformScopeGuard('/api/catalog/locations', (c) => c.json(paginated('locations', [], 0, parsePagination(c)))))
catalogLocationsRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const locationSchema = z.object({
  name: z.string().min(1).max(150),
  address: z.string().min(1).max(1000),
  latitude: z.number().min(-90).max(90).optional().nullable(),
  longitude: z.number().min(-180).max(180).optional().nullable(),
})

// List locations (tenant-scoped)
catalogLocationsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search } = c.req.query()
  const conditions = [eq(catalogLocations.tenantId, tenant.tenantId)]
  if (search) conditions.push(ilike(catalogLocations.name, `%${search}%`))

  const pagination = parsePagination(c)
  const whereClause = and(...conditions)
  const [data, [{ value: total }]] = await Promise.all([
    db.query.catalogLocations.findMany({
      where: whereClause,
      orderBy: (fields, { asc }) => [asc(fields.name)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(catalogLocations).where(whereClause),
  ])

  return c.json(paginated('locations', data, Number(total), pagination))
})

catalogLocationsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const location = await db.query.catalogLocations.findFirst({
    where: and(eq(catalogLocations.id, id), eq(catalogLocations.tenantId, tenant.tenantId)),
  })
  if (!location) return c.json({ error: 'Location not found' }, 404)
  return c.json({ location })
})

catalogLocationsRouter.post('/', validate(locationSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof locationSchema>(c, 'json')!
  const [location] = await db
    .insert(catalogLocations)
    .values({
      ...body,
      tenantId: tenant.tenantId,
      latitude: body.latitude != null ? String(body.latitude) : null,
      longitude: body.longitude != null ? String(body.longitude) : null,
    })
    .returning()
  return c.json({ location }, 201)
})

catalogLocationsRouter.patch('/:id', validate(locationSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof locationSchema>(c, 'json')!
  const [updated] = await db
    .update(catalogLocations)
    .set({
      ...body,
      latitude: body.latitude !== undefined
        ? body.latitude == null ? null : String(body.latitude)
        : undefined,
      longitude: body.longitude !== undefined
        ? body.longitude == null ? null : String(body.longitude)
        : undefined,
      updatedAt: new Date(),
    })
    .where(and(eq(catalogLocations.id, id), eq(catalogLocations.tenantId, tenant.tenantId)))
    .returning()
  if (!updated) return c.json({ error: 'Location not found' }, 404)
  return c.json({ location: updated })
})

catalogLocationsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const existing = await db.query.catalogLocations.findFirst({
    where: and(eq(catalogLocations.id, id), eq(catalogLocations.tenantId, tenant.tenantId)),
    columns: { id: true },
  })
  if (!existing) return c.json({ error: 'Location not found' }, 404)

  await db.delete(catalogItemLocations).where(
    and(eq(catalogItemLocations.locationId, id), eq(catalogItemLocations.tenantId, tenant.tenantId)),
  )
  await db.delete(catalogLocations).where(
    and(eq(catalogLocations.id, id), eq(catalogLocations.tenantId, tenant.tenantId)),
  )
  return c.json({ ok: true })
})

export default catalogLocationsRouter
