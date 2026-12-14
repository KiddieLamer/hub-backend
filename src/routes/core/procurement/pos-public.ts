import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, isNull } from 'drizzle-orm'
import { db } from '../../../db'
import { posTables, posStores, posConfigs, posSessions, catalogItems, posPricelists, posPricelistItems, clients, tenants } from '../../../db/schema'
import { createKitchenSaleInternal, type KitchenLineInput } from './pos-sales'

/**
 * Self-order publik ala Odoo (QR di meja): pelanggan memindai QR di
 * meja lalu memesan dari browser tanpa login. Tenant diturunkan dari
 * meja; hanya aktif bila config.selfOrderEnabled. Order masuk sebagai
 * order dapur (status kitchen) untuk diproses kasir.
 */
export const posPublicRouter = new Hono()

async function resolveTableContext(tableId: string) {
  const [table] = await db.select().from(posTables)
    .where(and(eq(posTables.id, tableId), eq(posTables.isActive, true))).limit(1)
  if (!table) return null
  const [cfg] = await db.select().from(posConfigs).where(eq(posConfigs.tenantId, table.tenantId)).limit(1)
  if (!cfg?.selfOrderEnabled) return null
  return { table, cfg }
}

posPublicRouter.get('/menu', async (c) => {
  const tableId = c.req.query('tableId')
  if (!tableId) return c.json({ error: 'tableId wajib diisi' }, 400)
  const ctx = await resolveTableContext(tableId).catch(() => null)
  if (!ctx) return c.json({ error: 'Meja tidak ditemukan atau self-order tidak aktif' }, 404)
  const { table, cfg } = ctx

  const [store] = cfg.storeId
    ? await db.select().from(posStores).where(eq(posStores.id, cfg.storeId)).limit(1)
    : [undefined]
  const [tenantRow] = await db.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, table.tenantId)).limit(1)

  const defaultPl = await db.select().from(posPricelists)
    .where(and(eq(posPricelists.tenantId, table.tenantId), eq(posPricelists.isDefault, true), eq(posPricelists.isActive, true))).limit(1)
  const plPrices = new Map<string, string>()
  if (defaultPl[0]) {
    const rows = await db.select().from(posPricelistItems)
      .where(and(eq(posPricelistItems.pricelistId, defaultPl[0].id), eq(posPricelistItems.tenantId, table.tenantId)))
    for (const r of rows) plPrices.set(r.catalogItemId, String(r.price))
  }

  const items = await db.select().from(catalogItems)
    .where(eq(catalogItems.tenantId, table.tenantId))
  const sellable = items.filter((i) => ['item', 'product'].includes(String(i.type ?? '')))
  return c.json({
    table: { id: table.id, name: table.name, seats: table.seats },
    storeName: store?.name ?? tenantRow?.name ?? 'Toko',
    items: sellable.map((i) => ({
      id: i.id, itemCode: i.itemCode, name: i.name,
      price: plPrices.get(i.id) ?? String(i.price),
      imageUrl: i.imageUrl ?? null,
      category: i.categoryId ?? null,
    })),
  })
})

const selfOrderSchema = z.object({
  tableId: z.string().uuid(),
  customerName: z.string().max(255).optional(),
  note: z.string().max(500).optional(),
  items: z.array(z.object({
    catalogItemId: z.string().uuid(),
    quantity: z.number().int().positive(),
    note: z.string().max(500).optional(),
  })).min(1).max(100),
})

posPublicRouter.post('/orders', async (c) => {
  const body = selfOrderSchema.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'Data order tidak valid' }, 400)
  const input = body.data
  const ctx = await resolveTableContext(input.tableId).catch(() => null)
  if (!ctx) return c.json({ error: 'Meja tidak ditemukan atau self-order tidak aktif' }, 404)
  const { table, cfg } = ctx
  const tenantId = table.tenantId

  try {
    const result = await db.transaction(async (tx) => {
      const [session] = await tx.select().from(posSessions)
        .where(and(eq(posSessions.tenantId, tenantId), eq(posSessions.state, 'opened'))).limit(1)
      if (!session) throw new Error('SESSION_CLOSED')

      let clientId: string | null = null
      if (input.customerName?.trim()) {
        const name = input.customerName.trim()
        const [existing] = await tx.select().from(clients)
          .where(and(eq(clients.tenantId, tenantId), eq(clients.name, name), isNull(clients.deletedAt))).limit(1)
        if (existing) clientId = existing.id
        else {
          const [created] = await tx.insert(clients).values({ tenantId, name }).returning()
          clientId = created.id
        }
      }

      const defaultPlRows = await tx.select().from(posPricelists)
        .where(and(eq(posPricelists.tenantId, tenantId), eq(posPricelists.isDefault, true), eq(posPricelists.isActive, true))).limit(1)

      const items: KitchenLineInput[] = input.items.map((i) => ({
        catalogItemId: i.catalogItemId, quantity: i.quantity, note: i.note ?? '',
      }))
      const { sale } = await createKitchenSaleInternal(tx, tenantId, null, {
        items,
        clientId,
        tableId: table.id,
        pricelistId: defaultPlRows[0]?.id ?? null,
        note: input.note,
        sessionId: session.id,
        storeId: cfg.storeId ?? session.storeId ?? null,
      })
      return { saleNumber: sale.saleNumber, tableName: table.name, total: sale.total }
    })
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof Error && err.message === 'SESSION_CLOSED') {
      return c.json({ error: 'Sesi POS belum dibuka — kasir belum memulai shift' }, 409)
    }
    const { StockError } = await import('../../../lib/stock')
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})
