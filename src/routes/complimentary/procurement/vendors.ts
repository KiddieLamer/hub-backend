import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, or, SQL, ilike, count, isNull } from 'drizzle-orm'
import { db } from '../../../db'
import { vendors } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { UPLOAD_ROOT } from '../../../lib/uploads'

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
  website: z.string().max(512).optional(),
  mapUrl: z.string().max(1024).optional(),
  logoUrl: z.string().max(1024).optional(),
  pics: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    role: z.string().max(100).optional(),
    email: z.string().email().optional(),
    phone: z.string().max(20).optional(),
  })).max(20).optional(),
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

  if (search) conditions.push(or(
    ilike(vendors.companyName, `%${search}%`),
    ilike(vendors.email, `%${search}%`),
    ilike(vendors.website, `%${search}%`),
  )!)

  const data = await db.query.vendors.findMany({
    where: and(...conditions),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
  })

  return c.json({ vendors: data, total: data.length })
})

// Upload logo vendor (jpg/png/webp/gif/avif, maks 5 MB) — khusus akses procurement.
const LOGO_MAX_BYTES = 5 * 1024 * 1024
const LOGO_ALLOWED: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
}

vendorsRouter.post('/upload-logo', async (c) => {
  const tenant = c.get('tenant')
  const body = await c.req.parseBody().catch(() => ({}))
  const raw = (body as Record<string, unknown>).file
  if (!(raw instanceof File)) return c.json({ error: 'File gambar wajib diunggah' }, 400)
  if (raw.size > LOGO_MAX_BYTES) return c.json({ error: 'Ukuran gambar maksimal 5 MB' }, 400)

  const ext = LOGO_ALLOWED[raw.type] ?? path.extname(raw.name).toLowerCase()
  if (!Object.values(LOGO_ALLOWED).includes(ext)) return c.json({ error: 'Format gambar tidak didukung (jpg/png/webp/gif/avif)' }, 400)

  const dir = path.join(UPLOAD_ROOT, 'vendors', tenant.tenantId)
  await fs.mkdir(dir, { recursive: true })
  const filename = `${randomUUID()}${ext}`
  await fs.writeFile(path.join(dir, filename), Buffer.from(await raw.arrayBuffer()))

  return c.json({ url: `/uploads/vendors/${tenant.tenantId}/${filename}` }, 201)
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
    picName: body.picName ?? body.pics?.[0]?.name ?? null,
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
      ...(body.pics !== undefined ? { picName: body.picName ?? body.pics[0]?.name ?? null } : {}),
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
