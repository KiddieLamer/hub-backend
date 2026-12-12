import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { applyStockMovement, consumeReservation, StockError } from '../../../lib/stock'
import { stockReservations, posSales, posSaleLines, posSessions, clients } from '../../../db/schema'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { postJournalEntry, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { fromCents, lineAmountCents } from '../../../lib/money'

type Variables = AuthVariables & TenantVariables

// POS penjualan (point of sale): checkout memposting movement out_pos lewat
// service stok tunggal, mencatat ledger penjualan (pos_sales + lines dengan
// snapshot harga/biaya), dan — bila ada nilai — jurnal penjualan dalam
// transaksi yang sama (P2-c). Route lama /api/pos adalah purchase orders
// core — jangan dicampur; route ini sengaja bernama pos-sales.
export const posSalesRouter = new Hono<{ Variables: Variables }>()
posSalesRouter.use('*', authMiddleware)
posSalesRouter.use('*', tenantMiddleware)
posSalesRouter.use('*', platformScopeGuard('/api/pos-sales', (c) => c.json({ posSales: [], total: 0 })))
posSalesRouter.use('*', requireModuleAccess('procurement:read', 'procurement:write'))

const checkoutSchema = z.object({
  items: z.array(z.object({
    catalogItemId: z.string().uuid(),
    quantity: z.number().int().positive(),
    reservationId: z.string().uuid().nullable().optional(),
    locationId: z.string().uuid().nullable().optional(),
  })).min(1),
  paymentMethod: z.enum(['cash', 'transfer', 'qris', 'card']).default('cash'),
  clientId: z.string().uuid().nullable().optional(),
  sessionId: z.string().uuid().nullable().optional(),
})

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function resolveCogsAccountId(tx: Tx, tenantId: string): Promise<string> {
  await ensureDefaultAccounts(tx, tenantId)
  const rows = await tx.execute(sql`
    select id from accounts
    where tenant_id = ${tenantId} and code = '6102' and is_active = true
    limit 1
  `)
  const id = (rows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
  if (!id) throw new JournalPostingError(400, 'Akun Beban Pokok Penjualan (6102) tidak ditemukan/aktif')
  return id
}

posSalesRouter.post('/', validate(checkoutSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof checkoutSchema>(c, 'json')!

  // Gabungkan baris duplikat per item+reservasi+lokasi sebelum mutasi.
  type Agg = { catalogItemId: string; quantity: number; reservationId: string | null; locationId: string | null }
  const aggregated = new Map<string, Agg>()
  for (const item of body.items) {
    const key = `${item.catalogItemId}|${item.reservationId ?? ''}|${item.locationId ?? ''}`
    const prev = aggregated.get(key)
    if (prev) prev.quantity += item.quantity
    else aggregated.set(key, { catalogItemId: item.catalogItemId, quantity: item.quantity, reservationId: item.reservationId ?? null, locationId: item.locationId ?? null })
  }

  try {
    const result = await db.transaction(async (tx) => {
      if (body.clientId) {
        const client = await tx.query.clients.findFirst({
          where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
          columns: { id: true },
        })
        if (!client) throw new StockError(404, 'Client not found in this tenant')
      }

      // Gerbang sesi (keputusan Q3): checkout wajib menempel ke sesi opened
      // tenant — eksplisit via sessionId atau satu-satunya sesi opened aktif.
      let sessionId: string
      if (body.sessionId) {
        const rows = await tx.execute(sql`
          select id, state from pos_sessions
          where id = ${body.sessionId} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const sRow = (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string; state: string } | undefined
        if (!sRow) throw new StockError(404, 'POS session not found')
        if (sRow.state !== 'opened') throw new StockError(409, `Sesi POS berstatus ${sRow.state}, checkout tidak dapat dilakukan`)
        sessionId = sRow.id
      } else {
        const rows = await tx.execute(sql`
          select id from pos_sessions
          where tenant_id = ${tenant.tenantId} and state = 'opened'
          limit 1
          for update
        `)
        const sRow = (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string } | undefined
        if (!sRow) throw new StockError(409, 'Tidak ada sesi POS yang opened — buka sesi terlebih dahulu')
        sessionId = sRow.id
      }

      const saleNumber = await nextDocumentNumber(tx, tenant.tenantId, 'pos_sale', new Date())
      const [sale] = await tx.insert(posSales).values({
        tenantId: tenant.tenantId,
        saleNumber,
        clientId: body.clientId ?? null,
        sessionId,
        soldBy: authUser.id,
        paymentMethod: body.paymentMethod,
        total: '0.00',
      }).returning()

      const movements: Array<{ catalogItemId: string; quantity: number; stockBefore: number; stockAfter: number; movementId: string; reservationId?: string }> = []
      let revenueCents = 0n
      let cogsCents = 0n

      for (const entry of aggregated.values()) {
        // Snapshot harga/biaya dari master terkunci (harga klien tidak diterima).
        const itemRows = await tx.execute(sql`
          select id, price, cost_price, is_track_inventory from catalog_items
          where id = ${entry.catalogItemId} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const item = (itemRows as unknown as Array<Record<string, unknown>>)[0] as
          | { id: string; price: string; cost_price: string; is_track_inventory: boolean }
          | undefined
        if (!item) throw new StockError(404, 'Catalog item not found')

        const lineTotal = lineAmountCents(entry.quantity, String(item.price))
        revenueCents += lineTotal
        if (item.is_track_inventory) {
          cogsCents += lineAmountCents(entry.quantity, String(item.cost_price))
        }

        let movementId: string
        if (entry.reservationId) {
          // Konsumsi reservasi: item dan kuantitas checkout harus sama persis.
          const [reservation] = await tx
            .select()
            .from(stockReservations)
            .where(and(eq(stockReservations.id, entry.reservationId), eq(stockReservations.tenantId, tenant.tenantId)))
            .limit(1)
          if (!reservation) throw new StockError(404, 'Reservation not found')
          if (reservation.itemId !== entry.catalogItemId) {
            throw new StockError(400, 'Reservasi tidak cocok dengan item checkout')
          }
          if (reservation.quantity !== entry.quantity) {
            throw new StockError(400, 'Kuantitas checkout harus sama dengan kuantitas reservasi')
          }
          const consumed = await consumeReservation(tx, tenant.tenantId, authUser.id, entry.reservationId, {
            locationId: entry.locationId ?? undefined,
            movementType: 'out_pos',
            notes: 'POS checkout (konsumsi reservasi)',
          })
          movementId = consumed.movementId
          movements.push({
            catalogItemId: entry.catalogItemId,
            quantity: entry.quantity,
            stockBefore: consumed.stockBefore,
            stockAfter: consumed.stockAfter,
            movementId,
            reservationId: entry.reservationId,
          })
        } else {
          const applied = await applyStockMovement(tx, tenant.tenantId, {
            itemId: entry.catalogItemId,
            delta: -entry.quantity,
            locationId: entry.locationId,
            movementType: 'out_pos',
            performedBy: authUser.id,
            notes: 'POS checkout',
          })
          movementId = applied.movementId
          movements.push({ catalogItemId: entry.catalogItemId, quantity: entry.quantity, stockBefore: applied.stockBefore, stockAfter: applied.stockAfter, movementId })
        }

        await tx.insert(posSaleLines).values({
          tenantId: tenant.tenantId,
          posSaleId: sale.id,
          catalogItemId: entry.catalogItemId,
          locationId: entry.locationId,
          reservationId: entry.reservationId,
          stockMovementId: movementId,
          quantity: entry.quantity,
          unitPrice: String(item.price),
          unitCost: String(item.cost_price),
        })
      }

      await tx.update(posSales)
        .set({ total: fromCents(revenueCents) })
        .where(eq(posSales.id, sale.id))

      // Jurnal penjualan (P2-c): Dr Kas / Cr Pendapatan sebesar total; relief
      // HPP hanya untuk item terlacak. Total nol (semua harga 0) tidak
      // memposting jurnal — penjualan tetap tercatat sebagai ledger.
      if (revenueCents > 0n) {
        const cogsAccountId = cogsCents > 0n ? await resolveCogsAccountId(tx, tenant.tenantId) : null
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
          sourceType: 'pos_sale',
          sourceId: sale.id,
          sourceNumber: saleNumber,
          memo: `Penjualan POS ${saleNumber}`,
          lines: [
            { accountType: 'cash', debitCents: revenueCents, description: `POS ${saleNumber}` },
            { accountType: 'revenue', creditCents: revenueCents, description: `POS ${saleNumber}` },
            ...(cogsCents > 0n
              ? [
                  { accountId: cogsAccountId as string, debitCents: cogsCents, description: `HPP POS ${saleNumber}` },
                  { accountType: 'inventory' as const, creditCents: cogsCents, description: `HPP POS ${saleNumber}` },
                ]
              : []),
          ],
        })
      }

      return {
        posSale: { id: sale.id, saleNumber, total: fromCents(revenueCents) },
        movements,
        totalItems: movements.reduce((s, m) => s + m.quantity, 0),
      }
    })
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

posSalesRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '20', 10) || 20, 1), 100)
  const rows = await db.select().from(posSales)
    .where(eq(posSales.tenantId, tenant.tenantId))
    .orderBy(desc(posSales.soldAt))
    .limit(limit)
  return c.json({ posSales: rows, total: rows.length })
})

posSalesRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [sale] = await db.select().from(posSales)
    .where(and(eq(posSales.id, id), eq(posSales.tenantId, tenant.tenantId)))
    .limit(1)
  if (!sale) return c.json({ error: 'POS sale not found' }, 404)
  const lines = await db.select().from(posSaleLines)
    .where(and(eq(posSaleLines.posSaleId, id), eq(posSaleLines.tenantId, tenant.tenantId)))
  return c.json({ posSale: sale, lines })
})
