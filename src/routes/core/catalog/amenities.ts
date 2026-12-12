import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, count } from 'drizzle-orm'
import { db } from '../../../db'
import { catalogAmenities } from '../../../db/schema'
import seed from '../../../data/amenities.json'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const amenitiesRouter = new Hono<{ Variables: Variables }>()
amenitiesRouter.use('*', authMiddleware)
amenitiesRouter.use('*', tenantMiddleware)
amenitiesRouter.use('*', platformScopeGuard('/api/catalog/amenities', (c) => c.json({ amenities: [], total: 0 })))
amenitiesRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const amenitySchema = z.object({
  name: z.string().min(1).max(255),
  category: z.number().int().min(1).max(20),
  icon: z.string().max(80).default('Sparkles'),
  code: z.string().min(1).max(50),
  number: z.number().int().default(0),
})

/** Seed bawaan 800 amenities hanya dipakai kalau tenant belum punya data. */
async function ensureSeed(tenantId: string) {
  const [{ value }] = await db
    .select({ value: count() })
    .from(catalogAmenities)
    .where(eq(catalogAmenities.tenantId, tenantId))
  if (value > 0) return
  await db.insert(catalogAmenities).values(
    seed.map((a) => ({
      tenantId,
      number: a.number,
      name: a.name,
      category: a.category,
      icon: a.icon,
      code: a.code,
    })),
  ).onConflictDoNothing()
}

amenitiesRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  await ensureSeed(tenant.tenantId)
  const data = await db.query.catalogAmenities.findMany({
    where: eq(catalogAmenities.tenantId, tenant.tenantId),
    orderBy: (f, { asc }) => [asc(f.number)],
    limit: 2000,
  })
  return c.json({ amenities: data, total: data.length })
})

amenitiesRouter.post('/', validate(amenitySchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof amenitySchema>(c, 'json')!
  const existing = await db.query.catalogAmenities.findFirst({
    where: and(eq(catalogAmenities.tenantId, tenant.tenantId), eq(catalogAmenities.code, body.code)),
    columns: { id: true },
  })
  if (existing) return c.json({ error: 'Kode amenity sudah digunakan' }, 400)
  const [amenity] = await db.insert(catalogAmenities).values({ ...body, tenantId: tenant.tenantId }).returning()
  return c.json({ amenity }, 201)
})

amenitiesRouter.patch('/:id', validate(amenitySchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof amenitySchema>(c, 'json')!
  const [updated] = await db
    .update(catalogAmenities)
    .set({ ...body, updatedAt: new Date() })
    .where(and(eq(catalogAmenities.id, id), eq(catalogAmenities.tenantId, tenant.tenantId)))
    .returning()
  if (!updated) return c.json({ error: 'Amenity not found' }, 404)
  return c.json({ amenity: updated })
})

amenitiesRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const deleted = await db
    .delete(catalogAmenities)
    .where(and(eq(catalogAmenities.id, id), eq(catalogAmenities.tenantId, tenant.tenantId)))
    .returning({ id: catalogAmenities.id })
  if (deleted.length === 0) return c.json({ error: 'Amenity not found' }, 404)
  return c.json({ ok: true })
})

export default amenitiesRouter
