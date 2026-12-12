import { Hono } from 'hono'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { eq, and, isNull, SQL, ilike, count, sql } from 'drizzle-orm'
import { db } from '../../db'
import { assets, assetLogs, assetMaintenances, tenantMembers } from '../../db/schema'
import { recordAuditTx } from '../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../middleware/auth'
import { requireModuleAccess } from '../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../middleware/tenant'
import { parsePagination, paginated } from '../../lib/pagination'
import { validate, getValidated } from '../../middleware/validate'
import { UPLOAD_ROOT } from '../../lib/uploads'

type Variables = AuthVariables & TenantVariables

const assetsRouter = new Hono<{ Variables: Variables }>()
assetsRouter.use('*', authMiddleware)
assetsRouter.use('*', tenantMiddleware)
assetsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
assetsRouter.use('*', requireModuleAccess('assets:read', 'assets:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class AssetError extends Error {
  status: 404 | 409
  constructor(status: 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

type LockedAsset = { id: string; status: string; assignedTo: string | null; assetCode: string }

async function lockAsset(tx: Tx, tenantId: string, id: string): Promise<LockedAsset | null> {
  const rows = await tx.execute(sql`
    select id, status, assigned_to, asset_code from assets
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return {
    id: String(r.id), status: String(r.status),
    assignedTo: (r.assigned_to as string | null) ?? null,
    assetCode: String(r.asset_code),
  }
}

async function assertMember(tx: Tx, tenantId: string, userId: string) {
  const m = await tx.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId)),
    columns: { userId: true },
  })
  if (!m) throw new AssetError(404, 'User not found in this tenant')
}

const createAssetSchema = z.object({
  assetCode: z.string().min(1).max(100),
  serialNumber: z.string().max(100).optional(),
  name: z.string().min(1).max(255),
  category: z.string().min(1).max(100),
  brandModel: z.string().max(100).optional(),
  photoUrl: z.union([z.string().url(), z.string().startsWith('/uploads/'), z.literal('')]).optional(),
  qrCodeUrl: z.string().url().optional(),
  assignedTo: z.string().uuid().optional(),
  department: z.string().max(100).optional(),
  location: z.string().min(1).max(150),
  status: z.enum(['available', 'in_use', 'under_maintenance', 'broken', 'disposed', 'lost']).default('available'),
  condition: z.enum(['new', 'good', 'fair', 'damaged']).default('good'),
  purchaseDate: z.string().optional(),
  purchaseCost: z.number().min(0).optional(),
  supplierVendor: z.string().max(255).optional(),
  warrantyExpiryDate: z.string().optional(),
  depreciationUsefulLifeMonths: z.number().min(0).optional(),
})

const handoverSchema = z.object({
  newUserId: z.string().uuid(),
  notes: z.string().optional(),
})

const maintenanceSchema = z.object({
  maintenanceDate: z.string(),
  cost: z.number().min(0).default(0),
  vendorName: z.string().max(255).optional(),
  description: z.string().min(1),
})

// List assets
const listAssetsQuerySchema = z.object({
  search: z.string().optional(),
  status: z.enum(['available', 'in_use', 'under_maintenance', 'broken', 'disposed', 'lost']).optional(),
  category: z.string().max(100).optional(),
})

assetsRouter.get('/', validate(listAssetsQuerySchema, 'query'), async (c) => {
  const tenant = c.get('tenant')
  const { search, status, category } = getValidated<typeof listAssetsQuerySchema>(c, 'query')!

  const conditions: SQL[] = [eq(assets.tenantId, tenant.tenantId), isNull(assets.deletedAt)]

  if (search) {
    conditions.push(ilike(assets.name, `%${search}%`))
  }
  if (status) {
    conditions.push(eq(assets.status, status))
  }
  if (category) {
    conditions.push(eq(assets.category, category))
  }

  const pagination = parsePagination(c)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.assets.findMany({
      where: and(...conditions),
      orderBy: (fields, { desc }) => [desc(fields.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(assets).where(and(...conditions)),
  ])

  return c.json(paginated('assets', data, Number(total), pagination))
})

// Asset stats
assetsRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')

  const allAssets = await db.query.assets.findMany({
    where: and(eq(assets.tenantId, tenant.tenantId), isNull(assets.deletedAt)),
    columns: { status: true, condition: true },
  })

  const stats = {
    total: allAssets.length,
    available: allAssets.filter((a) => a.status === 'available').length,
    inUse: allAssets.filter((a) => a.status === 'in_use').length,
    underMaintenance: allAssets.filter((a) => a.status === 'under_maintenance').length,
    broken: allAssets.filter((a) => a.status === 'broken').length,
    disposed: allAssets.filter((a) => a.status === 'disposed').length,
    lost: allAssets.filter((a) => a.status === 'lost').length,
  }

  return c.json({ stats })
})

// Get asset detail
const idParamSchema = z.object({ id: z.string().uuid() })

assetsRouter.get('/:id', validate(idParamSchema, 'param'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!

  const asset = await db.query.assets.findFirst({
    where: and(eq(assets.id, id), eq(assets.tenantId, tenant.tenantId), isNull(assets.deletedAt)),
  })

  if (!asset) {
    return c.json({ error: 'Asset not found' }, 404)
  }

  // Get asset logs
  const logs = await db.query.assetLogs.findMany({
    where: and(eq(assetLogs.assetId, id), eq(assetLogs.tenantId, tenant.tenantId)),
    orderBy: (fields, { desc }) => [desc(fields.actionDate)],
  })

  // Get asset maintenances
  const maintenances = await db.query.assetMaintenances.findMany({
    where: and(eq(assetMaintenances.assetId, id), eq(assetMaintenances.tenantId, tenant.tenantId)),
    orderBy: (fields, { desc }) => [desc(fields.maintenanceDate)],
  })

  return c.json({ asset, logs, maintenances })
})

// Upload foto aset (sebelum asset dibuat)
assetsRouter.post('/upload-photo', async (c) => {
  const tenant = c.get('tenant')
  const body = await c.req.parseBody().catch(() => ({}))
  const raw = (body as Record<string, unknown>).file
  if (!(raw instanceof File)) return c.json({ error: 'File gambar wajib diunggah' }, 400)
  if (raw.size > 5 * 1024 * 1024) return c.json({ error: 'Ukuran gambar maksimal 5 MB' }, 400)
  const allowed: Record<string, string> = {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  }
  const ext = allowed[raw.type]
  if (!ext) return c.json({ error: 'Format gambar tidak didukung (JPG/PNG/WebP/GIF)' }, 400)

  const dir = path.join(UPLOAD_ROOT, 'assets', tenant.tenantId)
  await fs.mkdir(dir, { recursive: true })
  const filename = `${randomUUID()}${ext}`
  await fs.writeFile(path.join(dir, filename), Buffer.from(await raw.arrayBuffer()))
  return c.json({ url: `/uploads/assets/${tenant.tenantId}/${filename}` }, 201)
})

// Create asset
assetsRouter.post('/', validate(createAssetSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof createAssetSchema>(c, 'json')!

  try {
    const asset = await db.transaction(async (tx) => {
      if (body.assignedTo) await assertMember(tx, tenant.tenantId, body.assignedTo)
      const [row] = await tx.insert(assets).values({
        ...body,
        tenantId: tenant.tenantId,
        purchaseCost: body.purchaseCost ? String(body.purchaseCost) : null,
      }).returning()
      return row
    })
    return c.json({ asset }, 201)
  } catch (e) {
    if (e instanceof AssetError) return c.json({ error: e.message }, e.status)
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Kode asset atau nomor seri sudah dipakai di tenant ini' }, 409)
    }
    throw e
  }
})

// Update asset
assetsRouter.patch('/:id', validate(idParamSchema, 'param'), validate(createAssetSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!
  const body = getValidated<typeof createAssetSchema>(c, 'json')!

  const [updated] = await db
    .update(assets)
    .set({
      ...body,
      purchaseCost: body.purchaseCost ? String(body.purchaseCost) : undefined,
      updatedAt: new Date(),
    })
    .where(and(eq(assets.id, id), eq(assets.tenantId, tenant.tenantId), isNull(assets.deletedAt)))
    .returning()

  if (!updated) {
    return c.json({ error: 'Asset not found' }, 404)
  }

  return c.json({ asset: updated })
})

// Handover asset
assetsRouter.post('/:id/handover', validate(idParamSchema, 'param'), validate(handoverSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!
  const body = getValidated<typeof handoverSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const asset = await lockAsset(tx, tenant.tenantId, id)
      if (!asset) throw new AssetError(404, 'Asset not found')
      if (!['available', 'in_use'].includes(asset.status)) {
        throw new AssetError(409, `Asset berstatus ${asset.status} tidak dapat diserahkan`)
      }
      await assertMember(tx, tenant.tenantId, body.newUserId)

      await tx.insert(assetLogs).values({
        tenantId: tenant.tenantId,
        assetId: id,
        previousUserId: asset.assignedTo,
        newUserId: body.newUserId,
        action: 'handover',
        notes: body.notes,
      })

      const [out] = await tx.update(assets)
        .set({
          assignedTo: body.newUserId,
          status: 'in_use',
          assignedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(assets.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'asset.handover', module: 'assets', recordId: id,
        oldValues: { status: asset.status, assignedTo: asset.assignedTo },
        newValues: { status: 'in_use', assignedTo: body.newUserId },
      }, auditMeta(c))
      return out
    })
    return c.json({ asset: updated })
  } catch (e) {
    if (e instanceof AssetError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Return asset
assetsRouter.post('/:id/return', validate(idParamSchema, 'param'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!

  try {
    const updated = await db.transaction(async (tx) => {
      const asset = await lockAsset(tx, tenant.tenantId, id)
      if (!asset) throw new AssetError(404, 'Asset not found')
      if (!['in_use', 'under_maintenance'].includes(asset.status)) {
        throw new AssetError(409, `Asset berstatus ${asset.status} tidak dapat dikembalikan`)
      }

      await tx.insert(assetLogs).values({
        tenantId: tenant.tenantId,
        assetId: id,
        previousUserId: asset.assignedTo,
        newUserId: null,
        action: 'return',
        notes: 'Asset returned',
      })

      const [out] = await tx.update(assets)
        .set({
          assignedTo: null,
          status: 'available',
          assignedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(assets.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'asset.return', module: 'assets', recordId: id,
        oldValues: { status: asset.status, assignedTo: asset.assignedTo },
        newValues: { status: 'available', assignedTo: null },
      }, auditMeta(c))
      return out
    })
    return c.json({ asset: updated })
  } catch (e) {
    if (e instanceof AssetError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Report maintenance
assetsRouter.post('/:id/maintenance', validate(idParamSchema, 'param'), validate(maintenanceSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!
  const body = getValidated<typeof maintenanceSchema>(c, 'json')!

  try {
    const maintenance = await db.transaction(async (tx) => {
      const asset = await lockAsset(tx, tenant.tenantId, id)
      if (!asset) throw new AssetError(404, 'Asset not found')
      if (!['available', 'in_use'].includes(asset.status)) {
        throw new AssetError(409, `Asset berstatus ${asset.status} tidak dapat masuk maintenance`)
      }

      const [row] = await tx.insert(assetMaintenances).values({
        tenantId: tenant.tenantId,
        assetId: id,
        maintenanceDate: body.maintenanceDate,
        cost: String(body.cost),
        vendorName: body.vendorName,
        description: body.description,
      }).returning()

      await tx.update(assets)
        .set({ status: 'under_maintenance', updatedAt: new Date() })
        .where(eq(assets.id, id))

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'asset.maintenance', module: 'assets', recordId: id,
        oldValues: { status: asset.status },
        newValues: { status: 'under_maintenance', maintenanceId: row.id, cost: String(body.cost) },
      }, auditMeta(c))
      return row
    })
    return c.json({ maintenance }, 201)
  } catch (e) {
    if (e instanceof AssetError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Get maintenance history
assetsRouter.get('/:id/maintenances', validate(idParamSchema, 'param'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!

  const asset = await db.query.assets.findFirst({
    where: and(eq(assets.id, id), eq(assets.tenantId, tenant.tenantId), isNull(assets.deletedAt)),
  })

  if (!asset) {
    return c.json({ error: 'Asset not found' }, 404)
  }

  const maintenances = await db.query.assetMaintenances.findMany({
    where: and(eq(assetMaintenances.assetId, id), eq(assetMaintenances.tenantId, tenant.tenantId)),
    orderBy: (fields, { desc }) => [desc(fields.maintenanceDate)],
  })

  return c.json({ maintenances })
})

// Get asset logs
assetsRouter.get('/:id/logs', validate(idParamSchema, 'param'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!

  const asset = await db.query.assets.findFirst({
    where: and(eq(assets.id, id), eq(assets.tenantId, tenant.tenantId), isNull(assets.deletedAt)),
  })

  if (!asset) {
    return c.json({ error: 'Asset not found' }, 404)
  }

  const logs = await db.query.assetLogs.findMany({
    where: and(eq(assetLogs.assetId, id), eq(assetLogs.tenantId, tenant.tenantId)),
    orderBy: (fields, { desc }) => [desc(fields.actionDate)],
  })

  return c.json({ logs })
})

// Delete asset (soft delete)
assetsRouter.delete('/:id', validate(idParamSchema, 'param'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = getValidated<typeof idParamSchema>(c, 'param')!

  const [deleted] = await db
    .update(assets)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(assets.id, id), eq(assets.tenantId, tenant.tenantId), isNull(assets.deletedAt)))
    .returning()

  if (!deleted) {
    return c.json({ error: 'Asset not found' }, 404)
  }

  return c.json({ message: 'Asset deleted' })
})

export default assetsRouter
