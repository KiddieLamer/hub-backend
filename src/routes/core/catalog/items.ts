import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, inArray, SQL, ilike, or, gte, lte, count, sql } from 'drizzle-orm'
import { db } from '../../../db'
import {
  catalogItems, catalogCategories, catalogLocations, catalogItemLocations,
  catalogAmenityGroups, catalogAmenityGroupItems, catalogItemAmenityGroups, catalogAmenities,
  stockMovements, itemLocationBalances, stockReservations, stockLots,
} from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'
import { applyStockMovement, StockError } from '../../../lib/stock'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

type Variables = AuthVariables & TenantVariables

const catalogItemsRouter = new Hono<{ Variables: Variables }>()
catalogItemsRouter.use('*', authMiddleware)
catalogItemsRouter.use('*', tenantMiddleware)
catalogItemsRouter.use('*', platformScopeGuard('/api/catalog/items', (c) => c.json(paginated('items', [], 0, parsePagination(c)))))
catalogItemsRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const createItemSchema = z.object({
  itemCode: z.string().min(1).max(100),
  name: z.string().min(1).max(255),
  type: z.enum(['item', 'service', 'booking', 'subscription', 'rental', 'digital_good', 'bundle']),
  categoryId: z.string().uuid().optional(),
  description: z.string().optional(),
  price: z.number().min(0),
  costPrice: z.number().min(0).default(0),
  unit: z.string().max(50).default('pcs'),
  isTrackInventory: z.boolean().default(false),
  trackSerial: z.boolean().default(false),
  stockQuantity: z.number().min(0).default(0),
  minQty: z.number().int().min(0).nullable().optional(),
  maxQty: z.number().int().min(0).nullable().optional(),
  status: z.enum(['active', 'archived']).default('active'),
  barcode: z.string().max(100).nullable().optional(),
  imageUrl: z.string().optional(),
  images: z.array(z.string()).max(12).optional(),
  locationIds: z.array(z.string().uuid()).optional(),
  amenityGroupIds: z.array(z.string().uuid()).optional(),
  saleWarn: z.enum(['none', 'warning', 'block']).default('none'),
})

/**
 * Pastikan semua lokasi yang dipilih masih milik tenant yang sama, lalu
 * tulis ulang relasi item <-> lokasi. Dipakai create & update.
 */
async function syncItemLocations(tenantId: string, itemId: string, ids: string[], exec: Tx | typeof db = db) {
  const unique = [...new Set(ids)]
  if (unique.length > 0) {
    const owned = await exec
      .select({ id: catalogLocations.id })
      .from(catalogLocations)
      .where(and(eq(catalogLocations.tenantId, tenantId), inArray(catalogLocations.id, unique)))
    if (owned.length !== unique.length) throw new Error('Lokasi tidak ditemukan untuk tenant ini')
  }

  await exec.delete(catalogItemLocations).where(
    and(eq(catalogItemLocations.itemId, itemId), eq(catalogItemLocations.tenantId, tenantId)),
  )
  if (unique.length > 0) {
    await exec.insert(catalogItemLocations).values(
      unique.map((locationId, index) => ({
        tenantId,
        itemId,
        locationId,
        isPrimary: index === 0,
      })),
    )
  }
}

async function locationsForItems(tenantId: string, itemIds: string[]) {
  if (itemIds.length === 0) return new Map<string, unknown[]>()
  const rows = await db
    .select({
      itemId: catalogItemLocations.itemId,
      location: catalogLocations,
    })
    .from(catalogItemLocations)
    .innerJoin(catalogLocations, eq(catalogItemLocations.locationId, catalogLocations.id))
    .where(
      and(eq(catalogItemLocations.tenantId, tenantId), inArray(catalogItemLocations.itemId, itemIds)),
    )
  const map = new Map<string, unknown[]>()
  for (const row of rows) {
    const list = map.get(row.itemId) ?? []
    list.push(row.location)
    map.set(row.itemId, list)
  }
  return map
}

async function syncItemAmenityGroups(tenantId: string, itemId: string, ids: string[], exec: Tx | typeof db = db) {
  const unique = [...new Set(ids)]
  if (unique.length > 0) {
    const owned = await exec
      .select({ id: catalogAmenityGroups.id })
      .from(catalogAmenityGroups)
      .where(and(eq(catalogAmenityGroups.tenantId, tenantId), inArray(catalogAmenityGroups.id, unique)))
    if (owned.length !== unique.length) throw new Error('Group amenity tidak ditemukan untuk tenant ini')
  }
  await exec.delete(catalogItemAmenityGroups).where(
    and(eq(catalogItemAmenityGroups.itemId, itemId), eq(catalogItemAmenityGroups.tenantId, tenantId)),
  )
  if (unique.length > 0) {
    await exec.insert(catalogItemAmenityGroups).values(
      unique.map((groupId) => ({ tenantId, itemId, groupId })),
    )
  }
}

async function amenityGroupsForItems(tenantId: string, itemIds: string[]) {
  if (itemIds.length === 0) return new Map<string, unknown[]>()
  const links = await db.query.catalogItemAmenityGroups.findMany({
    where: and(eq(catalogItemAmenityGroups.tenantId, tenantId), inArray(catalogItemAmenityGroups.itemId, itemIds)),
  })
  const groupIds = [...new Set(links.map((l) => l.groupId))]
  if (groupIds.length === 0) return new Map()
  const groups = await db.query.catalogAmenityGroups.findMany({
    where: and(eq(catalogAmenityGroups.tenantId, tenantId), inArray(catalogAmenityGroups.id, groupIds)),
  })
  const groupAmenities = await db.query.catalogAmenityGroupItems.findMany({
    where: and(eq(catalogAmenityGroupItems.tenantId, tenantId), inArray(catalogAmenityGroupItems.groupId, groupIds)),
  })
  const amenityIds = [...new Set(groupAmenities.map((a) => a.amenityId))]
  const amenities = amenityIds.length > 0
    ? await db.query.catalogAmenities.findMany({ where: inArray(catalogAmenities.id, amenityIds) })
    : []
  const amenityMap = new Map(amenities.map((a) => [a.id, a]))
  const byGroup = new Map<string, typeof amenities>()
  for (const ga of groupAmenities) {
    const a = amenityMap.get(ga.amenityId)
    if (!a) continue
    const list = byGroup.get(ga.groupId) ?? []
    list.push(a)
    byGroup.set(ga.groupId, list)
  }
  const map = new Map<string, unknown[]>()
  for (const link of links) {
    const group = groups.find((g) => g.id === link.groupId)
    if (!group) continue
    const list = map.get(link.itemId) ?? []
    list.push({ ...group, amenities: byGroup.get(group.id) ?? [] })
    map.set(link.itemId, list)
  }
  return map
}

// List items
catalogItemsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, type, category, status, minPrice, maxPrice, trackStock } = c.req.query()

  const conditions: SQL[] = [eq(catalogItems.tenantId, tenant.tenantId)]

  if (search) {
    const q = `%${search}%`
    conditions.push(
      or(
        ilike(catalogItems.name, q),
        ilike(catalogItems.itemCode, q),
        ilike(catalogItems.description, q),
      )!,
    )
  }
  if (type) conditions.push(eq(catalogItems.type, type))
  if (category) conditions.push(eq(catalogItems.categoryId, category))
  if (status) conditions.push(eq(catalogItems.status, status))
  if (minPrice && Number.isFinite(Number(minPrice))) conditions.push(gte(catalogItems.price, String(Number(minPrice))))
  if (maxPrice && Number.isFinite(Number(maxPrice))) conditions.push(lte(catalogItems.price, String(Number(maxPrice))))
  if (trackStock === 'true') conditions.push(eq(catalogItems.isTrackInventory, true))

  const whereClause = and(...conditions)
  const pagination = parsePagination(c)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.catalogItems.findMany({
      where: whereClause,
      orderBy: (fields, { asc }) => [asc(fields.name)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(catalogItems).where(whereClause),
  ])

  const itemIds = data.map((i) => i.id)
  const [locationMap, groupMap] = await Promise.all([
    locationsForItems(tenant.tenantId, itemIds),
    amenityGroupsForItems(tenant.tenantId, itemIds),
  ])
  const withRelations = data.map((i) => ({
    ...i,
    locations: locationMap.get(i.id) ?? [],
    amenityGroups: groupMap.get(i.id) ?? [],
  }))

  return c.json(paginated('items', withRelations, Number(total), pagination))
})

// Get item detail
// Saran replenishment: item terlacak dengan stok tersedia di bawah minimum.
// Tersedia = stok berjalan - reservasi aktif; saran = target maks - tersedia.
catalogItemsRouter.get('/reorder-suggestions', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(catalogItems)
    .where(and(
      eq(catalogItems.tenantId, tenant.tenantId),
      eq(catalogItems.isTrackInventory, true),
      eq(catalogItems.status, 'active'),
      sql`${catalogItems.minQty} is not null`,
    ))
    .orderBy(catalogItems.name)
  if (rows.length === 0) return c.json({ suggestions: [] })

  const reservedRows = await db.select({ itemId: stockReservations.itemId, total: sql<number>`coalesce(sum(${stockReservations.quantity}), 0)` })
    .from(stockReservations)
    .where(and(eq(stockReservations.tenantId, tenant.tenantId), eq(stockReservations.status, 'active'), inArray(stockReservations.itemId, rows.map((r) => r.id))))
    .groupBy(stockReservations.itemId)
  const reservedByItem = new Map(reservedRows.map((r) => [r.itemId, Number(r.total)]))

  const suggestions = rows.flatMap((item) => {
    const reserved = reservedByItem.get(item.id) ?? 0
    const available = item.stockQuantity - reserved
    const minQty = item.minQty ?? 0
    if (available >= minQty) return []
    const target = item.maxQty ?? minQty * 2
    return [{
      ...item,
      reservedQuantity: reserved,
      availableQuantity: available,
      suggestedQuantity: Math.max(0, target - available),
    }]
  })
  return c.json({ suggestions })
})

catalogItemsRouter.get('/:id/lots', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const item = await db.query.catalogItems.findFirst({
    where: and(eq(catalogItems.id, id), eq(catalogItems.tenantId, tenant.tenantId)),
    columns: { id: true },
  })
  if (!item) return c.json({ error: 'Item not found' }, 404)
  const lots = await db.select().from(stockLots)
    .where(and(eq(stockLots.tenantId, tenant.tenantId), eq(stockLots.itemId, id)))
    .orderBy(sql`${stockLots.expiryDate} asc nulls last`, stockLots.createdAt)
  return c.json({ lots, totalQuantity: lots.reduce((acc, l) => acc + l.quantity, 0) })
})

catalogItemsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const item = await db.query.catalogItems.findFirst({
    where: and(eq(catalogItems.id, id), eq(catalogItems.tenantId, tenant.tenantId)),
  })

  if (!item) return c.json({ error: 'Item not found' }, 404)

  const [locationMap, groupMap] = await Promise.all([
    locationsForItems(tenant.tenantId, [item.id]),
    amenityGroupsForItems(tenant.tenantId, [item.id]),
  ])
  const locations = locationMap.get(item.id) ?? []
  const groups = groupMap.get(item.id) ?? []
  return c.json({
    item: {
      ...item,
      locations,
      locationIds: locations.map((l) => (l as { id: string }).id),
      amenityGroups: groups,
      amenityGroupIds: groups.map((g: { id: string }) => g.id),
    },
  })
})

// Create item
catalogItemsRouter.post('/', validate(createItemSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof createItemSchema>(c, 'json')!

  if (body.categoryId) {
    const category = await db.query.catalogCategories.findFirst({
      where: and(eq(catalogCategories.id, body.categoryId), eq(catalogCategories.tenantId, tenant.tenantId)),
      columns: { id: true },
    })
    if (!category) return c.json({ error: 'Category not found' }, 404)
  }

  const { locationIds, amenityGroupIds, images, ...itemBody } = body
  const imageUrls = images ?? (body.imageUrl ? [body.imageUrl] : [])

  // Item + relasinya dalam satu transaksi: relasi tidak valid membatalkan item.
  let item: typeof catalogItems.$inferSelect
  try {
    item = await db.transaction(async (tx) => {
      const [row] = await tx.insert(catalogItems).values({
        ...itemBody,
        tenantId: tenant.tenantId,
        price: String(body.price),
        costPrice: String(body.costPrice),
        imageUrls,
        imageUrl: imageUrls[0] ?? body.imageUrl ?? null,
      }).returning()
      if (locationIds) await syncItemLocations(tenant.tenantId, row.id, locationIds, tx)
      if (amenityGroupIds) await syncItemAmenityGroups(tenant.tenantId, row.id, amenityGroupIds, tx)
      return row
    })
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Item code already exists in this tenant' }, 409)
    }
    return c.json({ error: e instanceof Error ? e.message : 'Item tidak valid' }, 400)
  }
  const [locationMap, groupMap] = await Promise.all([
    locationsForItems(tenant.tenantId, [item.id]),
    amenityGroupsForItems(tenant.tenantId, [item.id]),
  ])
  const locations = locationMap.get(item.id) ?? []
  const groups = groupMap.get(item.id) ?? []

  return c.json({ item: { ...item, locations, locationIds, amenityGroups: groups, amenityGroupIds } }, 201)
})

// Update item
catalogItemsRouter.patch('/:id', validate(createItemSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof createItemSchema>(c, 'json')!

  if (body.categoryId) {
    const category = await db.query.catalogCategories.findFirst({
      where: and(eq(catalogCategories.id, body.categoryId), eq(catalogCategories.tenantId, tenant.tenantId)),
      columns: { id: true },
    })
    if (!category) return c.json({ error: 'Category not found' }, 404)
  }

  const existing = await db.query.catalogItems.findFirst({
    where: and(eq(catalogItems.id, id), eq(catalogItems.tenantId, tenant.tenantId)),
    columns: { id: true, stockQuantity: true },
  })
  if (!existing) return c.json({ error: 'Item not found' }, 404)
  // Saldo stok hanya boleh berubah lewat jalur penyesuaian stok (movement tercatat);
  // nilai yang sama dengan saldo saat ini (form edit mengirim ulang) diabaikan.
  if (body.stockQuantity !== undefined && body.stockQuantity !== existing.stockQuantity) {
    return c.json({ error: 'Stok hanya dapat diubah lewat penyesuaian stok' }, 400)
  }

  const { locationIds, amenityGroupIds, images, stockQuantity: _ignoredStock, ...itemBody } = body
  void _ignoredStock

  let updated: typeof catalogItems.$inferSelect
  try {
    updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(catalogItems)
        .set({
          ...itemBody,
          price: body.price ? String(body.price) : undefined,
          costPrice: body.costPrice ? String(body.costPrice) : undefined,
          ...(images !== undefined
            ? { imageUrls: images, imageUrl: images[0] ?? null }
            : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(catalogItems.id, id), eq(catalogItems.tenantId, tenant.tenantId)))
        .returning()
      if (!row) throw new Error('Item not found')
      if (locationIds) await syncItemLocations(tenant.tenantId, id, locationIds, tx)
      if (amenityGroupIds) await syncItemAmenityGroups(tenant.tenantId, id, amenityGroupIds, tx)
      return row
    })
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Item code already exists in this tenant' }, 409)
    }
    return c.json({ error: e instanceof Error ? e.message : 'Item tidak valid' }, 400)
  }
  const [locationMap, groupMap] = await Promise.all([
    locationsForItems(tenant.tenantId, [id]),
    amenityGroupsForItems(tenant.tenantId, [id]),
  ])
  const locations = locationMap.get(id) ?? []
  const groups = groupMap.get(id) ?? []

  return c.json({
    item: {
      ...updated,
      locations,
      locationIds: locations.map((l) => (l as { id: string }).id),
      amenityGroups: groups,
      amenityGroupIds: groups.map((g: { id: string }) => g.id),
    },
  })
})

const adjustStockSchema = z.object({
  quantity: z.number().int().positive(),
  action: z.enum(['add', 'subtract']),
  locationId: z.string().uuid().nullable().optional(),
})

// Update stock — lewat service stok tunggal (terkunci, movement bertanda).
catalogItemsRouter.post('/:id/stock', validate(adjustStockSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const { quantity, action, locationId } = getValidated<typeof adjustStockSchema>(c, 'json')!

  try {
    await db.transaction(async (tx) => {
      await applyStockMovement(tx, tenant.tenantId, {
        itemId: id,
        delta: action === 'add' ? quantity : -quantity,
        locationId: locationId ?? null,
        movementType: 'adjustment_opname',
        performedBy: authUser.id,
        notes: `Penyesuaian stok katalog (${action})`,
      })
    })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }

  const updated = await db.query.catalogItems.findFirst({
    where: and(eq(catalogItems.id, id), eq(catalogItems.tenantId, tenant.tenantId)),
  })
  if (!updated) return c.json({ error: 'Item not found' }, 404)
  return c.json({ item: updated })
})

// Saldo per lokasi + reservasi aktif untuk satu item (P2-catalog).
catalogItemsRouter.get('/:id/stock-locations', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const item = await db.query.catalogItems.findFirst({
    where: and(eq(catalogItems.id, id), eq(catalogItems.tenantId, tenant.tenantId)),
    columns: { id: true, stockQuantity: true },
  })
  if (!item) return c.json({ error: 'Item not found' }, 404)

  const [balanceRows, reservationRows] = await Promise.all([
    db
      .select({ locationId: itemLocationBalances.locationId, quantity: itemLocationBalances.quantity, locationName: catalogLocations.name })
      .from(itemLocationBalances)
      .innerJoin(catalogLocations, eq(itemLocationBalances.locationId, catalogLocations.id))
      .where(and(eq(itemLocationBalances.tenantId, tenant.tenantId), eq(itemLocationBalances.itemId, id))),
    db.query.stockReservations.findMany({
      where: and(eq(stockReservations.tenantId, tenant.tenantId), eq(stockReservations.itemId, id), eq(stockReservations.status, 'active')),
      columns: { locationId: true, quantity: true },
    }),
  ])

  const reservedByLocation = new Map<string, number>()
  let reservedTotal = 0
  for (const r of reservationRows) {
    reservedTotal += r.quantity
    if (r.locationId) reservedByLocation.set(r.locationId, (reservedByLocation.get(r.locationId) ?? 0) + r.quantity)
  }

  const balances = balanceRows.map((b) => {
    const reservedQuantity = reservedByLocation.get(b.locationId) ?? 0
    return {
      locationId: b.locationId,
      locationName: b.locationName,
      quantity: b.quantity,
      reservedQuantity,
      availableQuantity: b.quantity - reservedQuantity,
    }
  })
  const allocatedQuantity = balances.reduce((s, b) => s + b.quantity, 0)

  return c.json({
    itemId: id,
    stockQuantity: item.stockQuantity,
    allocatedQuantity,
    unallocatedQuantity: item.stockQuantity - allocatedQuantity,
    reservedQuantity: reservedTotal,
    availableQuantity: item.stockQuantity - reservedTotal,
    balances,
  })
})

// Delete item
catalogItemsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const history = await db.query.stockMovements.findFirst({
    where: eq(stockMovements.catalogItemId, id),
    columns: { id: true },
  })
  if (history) return c.json({ error: 'Item memiliki riwayat stok; tidak bisa dihapus permanen' }, 409)

  const [deleted] = await db
    .delete(catalogItems)
    .where(and(eq(catalogItems.id, id), eq(catalogItems.tenantId, tenant.tenantId)))
    .returning()

  if (!deleted) return c.json({ error: 'Item not found' }, 404)

  return c.json({ message: 'Item deleted' })
})

export default catalogItemsRouter
