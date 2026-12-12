import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, inArray } from 'drizzle-orm'
import { db } from '../../../db'
import {
  stockCounts,
  stockCountLines,
  catalogItems,
  catalogLocations,
} from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'
import { sql } from 'drizzle-orm'
import { applyStockMovement, StockError } from '../../../lib/stock'

type Variables = AuthVariables & TenantVariables

const router = new Hono<{ Variables: Variables }>()
router.use('*', authMiddleware)
router.use('*', tenantMiddleware)
router.use('*', platformScopeGuard('/api/catalog/stock-counts', (c) => c.json(paginated('counts', [], 0, parsePagination(c)))))
router.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const createSchema = z.object({
  notes: z.string().optional().nullable(),
  locationId: z.string().uuid().optional().nullable(),
  itemIds: z.array(z.string().uuid()).optional(),
})

const updateSchema = z.object({
  notes: z.string().optional().nullable(),
  lines: z.array(z.object({
    id: z.string().uuid(),
    physicalQty: z.number().int().min(0).nullable(),
    notes: z.string().optional().nullable(),
  })).default([]),
})

async function enrich(tenantId: string, onlyId?: string) {
  const counts = await db.query.stockCounts.findMany({
    where: onlyId
      ? and(eq(stockCounts.tenantId, tenantId), eq(stockCounts.id, onlyId))
      : eq(stockCounts.tenantId, tenantId),
    orderBy: (f, { desc }) => [desc(f.createdAt)],
  })
  if (counts.length === 0) return []
  const countIds = counts.map((c) => c.id)
  const lines = await db.query.stockCountLines.findMany({
    where: and(eq(stockCountLines.tenantId, tenantId), inArray(stockCountLines.countId, countIds)),
  })
  const itemIds = [...new Set(lines.map((l) => l.itemId))]
  const locationIds = [...new Set(counts.map((c) => c.locationId).filter(Boolean) as string[])]
  const [itemRows, locationRows] = await Promise.all([
    itemIds.length > 0
      ? db.query.catalogItems.findMany({ where: inArray(catalogItems.id, itemIds) })
      : Promise.resolve([]),
    locationIds.length > 0
      ? db.query.catalogLocations.findMany({ where: inArray(catalogLocations.id, locationIds) })
      : Promise.resolve([]),
  ])
  const itemMap = new Map(itemRows.map((i) => [i.id, i]))
  const locationMap = new Map(locationRows.map((l) => [l.id, l]))
  const byCount = new Map<string, typeof lines>()
  for (const l of lines) {
    const list = byCount.get(l.countId) ?? []
    list.push(l)
    byCount.set(l.countId, list)
  }

  return counts.map((c) => {
    const ls = byCount.get(c.id) ?? []
    const detailed = ls.map((l) => {
      const item = itemMap.get(l.itemId)
      return {
        ...l,
        itemCode: item?.itemCode ?? '',
        itemName: item?.name ?? '',
      }
    })
    const totalVariance = detailed.reduce((s, l) => s + l.variance, 0)
    const filled = detailed.filter((l) => l.physicalQty !== null).length
    return {
      ...c,
      locationName: c.locationId ? locationMap.get(c.locationId)?.name ?? '' : null,
      lines: detailed,
      itemCount: detailed.length,
      filledCount: filled,
      totalVariance,
    }
  })
}

router.get('/', async (c) => {
  const tenant = c.get('tenant')
  const pagination = parsePagination(c)
  const all = await enrich(tenant.tenantId)
  const offset = pagination.offset
  return c.json(paginated('counts', all.slice(offset, offset + pagination.limit), all.length, pagination))
})

router.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const row = (await enrich(tenant.tenantId, id))[0]
  if (!row) return c.json({ error: 'Stock count not found' }, 404)
  return c.json({ count: row })
})

router.post('/', validate(createSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const body = getValidated<typeof createSchema>(c, 'json')!

  let itemIds = body.itemIds
  if (!itemIds || itemIds.length === 0) {
    const tracked = await db.query.catalogItems.findMany({
      where: eq(catalogItems.tenantId, tenant.tenantId),
      columns: { id: true },
    })
    itemIds = tracked.map((i) => i.id)
  }
  const unique = [...new Set(itemIds)]
  if (unique.length === 0) return c.json({ error: 'Tidak ada item untuk di-opname' }, 400)

  const items = await db.query.catalogItems.findMany({
    where: and(eq(catalogItems.tenantId, tenant.tenantId), inArray(catalogItems.id, unique)),
  })
  if (items.length !== unique.length) return c.json({ error: 'Sebagian item tidak ditemukan' }, 400)

  if (body.locationId) {
    const loc = await db.query.catalogLocations.findFirst({
      where: and(eq(catalogLocations.id, body.locationId), eq(catalogLocations.tenantId, tenant.tenantId)),
      columns: { id: true },
    })
    if (!loc) return c.json({ error: 'Lokasi tidak ditemukan' }, 400)
  }

  const code = `OPN-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
  const created = await db.transaction(async (tx) => {
    const [row] = await tx.insert(stockCounts).values({
      tenantId: tenant.tenantId,
      code,
      locationId: body.locationId ?? null,
      notes: body.notes ?? null,
      status: 'draft',
      createdBy: user.id,
    }).returning()
    await tx.insert(stockCountLines).values(
      items.map((i) => ({
        tenantId: tenant.tenantId,
        countId: row.id,
        itemId: i.id,
        systemQty: i.stockQuantity ?? 0,
        variance: 0,
      })),
    )
    return row
  })
  const row = (await enrich(tenant.tenantId, created.id))[0]
  return c.json({ count: row }, 201)
})

router.patch('/:id', validate(updateSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updateSchema>(c, 'json')!
  const existing = await db.query.stockCounts.findFirst({
    where: and(eq(stockCounts.id, id), eq(stockCounts.tenantId, tenant.tenantId)),
  })
  if (!existing) return c.json({ error: 'Stock count not found' }, 404)
  if (existing.status !== 'draft') return c.json({ error: 'Sesi sudah diproses' }, 409)

  for (const line of body.lines) {
    const owned = await db.query.stockCountLines.findFirst({
      where: and(eq(stockCountLines.id, line.id), eq(stockCountLines.tenantId, tenant.tenantId), eq(stockCountLines.countId, id)),
    })
    if (!owned) return c.json({ error: 'Baris opname tidak ditemukan' }, 404)
    const variance = line.physicalQty === null ? 0 : line.physicalQty - owned.systemQty
    await db.update(stockCountLines).set({
      physicalQty: line.physicalQty,
      variance,
      notes: line.notes ?? null,
    }).where(and(eq(stockCountLines.id, line.id), eq(stockCountLines.tenantId, tenant.tenantId)))
  }
  if (body.notes !== undefined) {
    await db.update(stockCounts).set({ notes: body.notes, updatedAt: new Date() })
      .where(and(eq(stockCounts.id, id), eq(stockCounts.tenantId, tenant.tenantId)))
  }
  const row = (await enrich(tenant.tenantId, id))[0]
  return c.json({ count: row })
})

router.post('/:id/approve', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      // Kunci sesi opname: approve hanya dari draft dan hanya sekali.
      const lockedRows = await tx.execute(sql`
        select id, status, code, location_id from stock_counts
        where id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const locked = (lockedRows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; status: string; code: string; location_id: string | null }
        | undefined
      if (!locked) throw new StockError(404, 'Stock count not found')
      if (locked.status !== 'draft') throw new StockError(409, 'Sesi sudah diproses')

      const lines = await tx
        .select()
        .from(stockCountLines)
        .where(and(eq(stockCountLines.tenantId, tenant.tenantId), eq(stockCountLines.countId, id)))
      if (lines.some((l) => l.physicalQty === null)) {
        throw new StockError(400, 'Belum semua baris diisi')
      }

      // Semantik absolut: stok akhir tiap item = physicalQty hasil hitung,
      // movement dicatat sebesar selisih terhadap saldo terkini yang terkunci.
      for (const line of lines) {
        await applyStockMovement(tx, tenant.tenantId, {
          itemId: line.itemId,
          targetQuantity: line.physicalQty as number,
          locationId: locked.location_id ?? null,
          ignoreReservations: true,
          movementType: 'adjustment_opname',
          performedBy: user.id,
          notes: `Opname ${locked.code}${line.notes ? ` · ${line.notes}` : ''}`,
        })
      }

      await tx.update(stockCounts).set({
        status: 'approved',
        approvedBy: user.id,
        approvedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(eq(stockCounts.id, id), eq(stockCounts.tenantId, tenant.tenantId)))
    })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }

  return c.json({ count: (await enrich(tenant.tenantId, id))[0] })
})

router.post('/:id/cancel', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const existing = await db.query.stockCounts.findFirst({
    where: and(eq(stockCounts.id, id), eq(stockCounts.tenantId, tenant.tenantId)),
  })
  if (!existing) return c.json({ error: 'Stock count not found' }, 404)
  if (existing.status !== 'draft') return c.json({ error: 'Sesi sudah diproses' }, 409)
  await db.update(stockCounts).set({ status: 'cancelled', updatedAt: new Date() })
    .where(and(eq(stockCounts.id, id), eq(stockCounts.tenantId, tenant.tenantId)))
  return c.json({ count: (await enrich(tenant.tenantId, id))[0] })
})

router.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const existing = await db.query.stockCounts.findFirst({
    where: and(eq(stockCounts.id, id), eq(stockCounts.tenantId, tenant.tenantId)),
  })
  if (!existing) return c.json({ error: 'Stock count not found' }, 404)
  if (existing.status === 'approved') return c.json({ error: 'Sesi approved tidak bisa dihapus' }, 409)
  await db.delete(stockCounts).where(and(eq(stockCounts.id, id), eq(stockCounts.tenantId, tenant.tenantId)))
  return c.json({ ok: true })
})

export default router
