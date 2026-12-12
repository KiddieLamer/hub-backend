import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, ilike, count, isNull } from 'drizzle-orm'
import { db } from '../../../db'
import { vendors } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const vendorsRouter = new Hono<{ Variables: Variables }>()
vendorsRouter.use('*', authMiddleware)
vendorsRouter.use('*', tenantMiddleware)
vendorsRouter.use('*', platformScopeGuard('/api/procurement/vendors', (c) => c.json({ vendors: [], total: 0 })))
vendorsRouter.use('*', requireModuleAccess('procurement:read', 'procurement:write'))

const createVendorSchema = z.object({
  companyName: z.string().min(1).max(255),
  picName: z.string().max(255).optional(),
  email: z.string().email().optional(),
  phoneNumber: z.string().max(20).optional(),
  taxId: z.string().max(50).optional(),
  address: z.string().optional(),
  bankDetails: z.string().optional(),
  commodities: z.array(z.object({
    commodity: z.string().min(1).max(255),
    price: z.number().min(0),
  })).optional(),
  rating: z.number().min(0).max(5).optional(),
})

const updateVendorSchema = createVendorSchema.partial()

// List vendors
vendorsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search } = c.req.query()

  const conditions: SQL[] = [eq(vendors.tenantId, tenant.tenantId), isNull(vendors.deletedAt)]

  if (search) conditions.push(ilike(vendors.companyName, `%${search}%`))

  const data = await db.query.vendors.findMany({
    where: and(...conditions),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
  })

  return c.json({ vendors: data, total: data.length })
})

// Get vendor detail
vendorsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const vendor = await db.query.vendors.findFirst({
    where: and(eq(vendors.id, id), eq(vendors.tenantId, tenant.tenantId), isNull(vendors.deletedAt)),
  })

  if (!vendor) return c.json({ error: 'Vendor not found' }, 404)

  return c.json({ vendor })
})

// Create vendor
vendorsRouter.post('/', validate(createVendorSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof createVendorSchema>(c, 'json')!

  const [vendor] = await db.insert(vendors).values({
    ...body,
    tenantId: tenant.tenantId,
    rating: body.rating ? String(body.rating) : null,
  }).returning()

  return c.json({ vendor }, 201)
})

// Update vendor
vendorsRouter.patch('/:id', validate(updateVendorSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updateVendorSchema>(c, 'json')!

  const [updated] = await db
    .update(vendors)
    .set({
      ...body,
      rating: body.rating ? String(body.rating) : undefined,
      updatedAt: new Date(),
    })
    .where(and(eq(vendors.id, id), eq(vendors.tenantId, tenant.tenantId), isNull(vendors.deletedAt)))
    .returning()

  if (!updated) return c.json({ error: 'Vendor not found' }, 404)

  return c.json({ vendor: updated })
})

// Delete vendor (soft delete)
vendorsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const [deleted] = await db
    .update(vendors)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(vendors.id, id), eq(vendors.tenantId, tenant.tenantId), isNull(vendors.deletedAt)))
    .returning()

  if (!deleted) return c.json({ error: 'Vendor not found' }, 404)

  return c.json({ message: 'Vendor deleted' })
})

export default vendorsRouter
