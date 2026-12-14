import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, isNull, asc, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { applyStockMovement, consumeReservation, StockError } from '../../../lib/stock'
import { stockReservations, posSales, posSaleLines, posSalePayments, posSessions, clients, catalogItems, invoices, invoiceItems, posConfigs, posTables, posStores, posPricelists, posPricelistItems, financeTaxCodes, tenants, users, stockLots } from '../../../db/schema'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { postJournalEntry, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { fromCents, toCents, lineAmountCents, divRoundHalfUp } from '../../../lib/money'
import { recordAuditTx } from '../../../lib/audit'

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

const paymentMethods = ['cash', 'transfer', 'qris', 'card'] as const
type PaymentMethod = (typeof paymentMethods)[number]

const checkoutSchema = z.object({
  items: z.array(z.object({
    catalogItemId: z.string().uuid(),
    quantity: z.number().int().positive(),
    reservationId: z.string().uuid().nullable().optional(),
    locationId: z.string().uuid().nullable().optional(),
    discountPct: z.number().int().min(0).max(100).optional(),
    unitPriceOverride: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
    note: z.string().max(500).optional(),
    serialNumbers: z.array(z.string().min(1).max(100)).max(1000).optional(),
  })).min(1),
  note: z.string().max(500).optional(),
  tableId: z.string().uuid().nullable().optional(),
  pricelistId: z.string().uuid().nullable().optional(),
  orderDiscountPct: z.number().int().min(0).max(100).optional(),
  paymentMethod: z.enum(paymentMethods).default('cash'),
  payments: z.array(z.object({
    method: z.enum(paymentMethods),
    amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  })).min(1).max(8).optional(),
  clientId: z.string().uuid().nullable().optional(),
  sessionId: z.string().uuid().nullable().optional(),
})

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') ?? null, userAgent: c.req.header('user-agent') ?? null }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function resolveAccountIdByCode(tx: Tx, tenantId: string, code: string): Promise<string> {
  const rows = await tx.execute(sql`
    select id from accounts
    where tenant_id = ${tenantId} and code = ${code} and is_active = true
    limit 1
  `)
  const id = (rows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
  if (!id) throw new JournalPostingError(400, `Akun ${code} tidak ditemukan/aktif`)
  return id
}

async function ensurePosConfig(tx: Tx, tenantId: string) {
  const [existing] = await tx.select().from(posConfigs).where(eq(posConfigs.tenantId, tenantId)).limit(1)
  if (existing) return existing
  const [row] = await tx.insert(posConfigs).values({ tenantId }).returning()
  return row
}

async function resolveEffectiveTaxRate(tx: Tx, tenantId: string, cfg: { taxRate: string | null }): Promise<string> {
  if (cfg.taxRate !== null && cfg.taxRate !== undefined) return String(cfg.taxRate)
  const [tenant] = await tx.select({ defaultSaleTaxId: tenants.defaultSaleTaxId }).from(tenants)
    .where(eq(tenants.id, tenantId)).limit(1)
  if (tenant?.defaultSaleTaxId) {
    const [code] = await tx.select({ rate: financeTaxCodes.rate }).from(financeTaxCodes)
      .where(and(eq(financeTaxCodes.id, tenant.defaultSaleTaxId), eq(financeTaxCodes.tenantId, tenantId)))
      .limit(1)
    if (code) return String(code.rate)
  }
  return '11.00'
}

type LotAlloc = { lotId: string; lotCode: string; quantity: number }

/** Konsumsi serial spesifik dari stock_lots (satu baris per unit). */
async function consumeSerialLots(tx: Tx, tenantId: string, itemId: string, serials: string[]): Promise<LotAlloc[]> {
  const allocs: LotAlloc[] = []
  for (const sn of serials) {
    const rows = await tx.execute(sql`
      select id, quantity from stock_lots
      where tenant_id = ${tenantId} and item_id = ${itemId} and serial_number = ${sn}
      for update
    `)
    const lot = (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string; quantity: number } | undefined
    if (!lot || Number(lot.quantity) <= 0) throw new StockError(400, `Nomor seri ${sn} tidak ditemukan di stok`)
    await tx.update(stockLots).set({ quantity: 0, updatedAt: new Date() }).where(eq(stockLots.id, lot.id))
    allocs.push({ lotId: lot.id, lotCode: sn, quantity: 1 })
  }
  return allocs
}

/** Konsumsi FIFO lot biasa bila ada baris lot; tanpa lot = kompatibilitas mundur. */
async function consumeFifoLots(tx: Tx, tenantId: string, itemId: string, qty: number, locationId: string | null): Promise<LotAlloc[]> {
  const conds = [eq(stockLots.tenantId, tenantId), eq(stockLots.itemId, itemId), isNull(stockLots.serialNumber)]
  if (locationId) conds.push(sql`(${stockLots.locationId} = ${locationId} or ${stockLots.locationId} is null)`)
  const rows = await tx.select().from(stockLots).where(and(...conds))
    .orderBy(sql`${stockLots.expiryDate} asc nulls last`, asc(stockLots.createdAt))
  const usable = rows.filter((r) => r.quantity > 0)
  const total = usable.reduce((a, r) => a + r.quantity, 0)
  if (total === 0) return []
  if (total < qty) throw new StockError(400, 'Stok lot tidak mencukupi untuk penjualan ini')
  const allocs: LotAlloc[] = []
  let remain = qty
  for (const lot of usable) {
    if (remain <= 0) break
    const take = Math.min(lot.quantity, remain)
    await tx.update(stockLots).set({ quantity: lot.quantity - take, updatedAt: new Date() }).where(eq(stockLots.id, lot.id))
    allocs.push({ lotId: lot.id, lotCode: lot.lotCode, quantity: take })
    remain -= take
  }
  return allocs
}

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

  // Gabungkan baris duplikat per item+reservasi+lokasi+diskon sebelum mutasi.
  type Agg = { catalogItemId: string; quantity: number; reservationId: string | null; locationId: string | null; discountPct: number; unitPriceOverride: string | null; note: string; serialNumbers: string[] }
  const aggregated = new Map<string, Agg>()
  for (const item of body.items) {
    const discountPct = item.discountPct ?? 0
    const unitPriceOverride = item.unitPriceOverride ?? null
    const note = item.note ?? ''
    const serialNumbers = item.serialNumbers ?? []
    const key = `${item.catalogItemId}|${item.reservationId ?? ''}|${item.locationId ?? ''}|${discountPct}|${unitPriceOverride ?? ''}|${note}|${[...serialNumbers].sort().join(',')}`
    const prev = aggregated.get(key)
    if (prev) prev.quantity += item.quantity
    else aggregated.set(key, { catalogItemId: item.catalogItemId, quantity: item.quantity, reservationId: item.reservationId ?? null, locationId: item.locationId ?? null, discountPct, unitPriceOverride, note, serialNumbers })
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
      let sessionStoreId: string | null = null
      if (body.sessionId) {
        const rows = await tx.execute(sql`
          select id, state, store_id from pos_sessions
          where id = ${body.sessionId} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const sRow = (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string; state: string; store_id: string | null } | undefined
        if (!sRow) throw new StockError(404, 'POS session not found')
        if (sRow.state !== 'opened') throw new StockError(409, `Sesi POS berstatus ${sRow.state}, checkout tidak dapat dilakukan`)
        sessionId = sRow.id
        sessionStoreId = (sRow.store_id as string | null) ?? null
      } else {
        const rows = await tx.execute(sql`
          select id, store_id from pos_sessions
          where tenant_id = ${tenant.tenantId} and state = 'opened'
          limit 1
          for update
        `)
        const sRow = (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string; store_id: string | null } | undefined
        if (!sRow) throw new StockError(409, 'Tidak ada sesi POS yang opened — buka sesi terlebih dahulu')
        sessionId = sRow.id
        sessionStoreId = (sRow.store_id as string | null) ?? null
      }

      const posCfg = await ensurePosConfig(tx, tenant.tenantId)
      if (body.tableId) {
        if (!posCfg.enableFloorPlan) throw new StockError(400, 'Floor plan tidak aktif di pengaturan POS')
        const [table] = await tx.select().from(posTables)
          .where(and(eq(posTables.id, body.tableId), eq(posTables.tenantId, tenant.tenantId), eq(posTables.isActive, true)))
          .limit(1)
        if (!table) throw new StockError(404, 'Meja tidak ditemukan di tenant ini')
      }

      const orderDiscountPct = body.orderDiscountPct ?? 0
      if (orderDiscountPct > 0 && !posCfg.globalDiscountEnabled) {
        throw new StockError(400, 'Diskon global tidak aktif di pengaturan POS')
      }
      let resolvedPricelistId: string | null = body.pricelistId ?? null
      if (!resolvedPricelistId && body.clientId) {
        const [clientRow] = await tx.select({ defaultPricelistId: clients.defaultPricelistId }).from(clients)
          .where(and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt))).limit(1)
        resolvedPricelistId = clientRow?.defaultPricelistId ?? null
      }
      const pricelistPrices = new Map<string, string>()
      if (resolvedPricelistId) {
        const [pl] = await tx.select().from(posPricelists)
          .where(and(eq(posPricelists.id, resolvedPricelistId), eq(posPricelists.tenantId, tenant.tenantId), eq(posPricelists.isActive, true))).limit(1)
        if (!pl) throw new StockError(404, 'Pricelist tidak ditemukan di tenant ini')
        const plItems = await tx.select().from(posPricelistItems)
          .where(and(eq(posPricelistItems.pricelistId, resolvedPricelistId), eq(posPricelistItems.tenantId, tenant.tenantId)))
        for (const pi of plItems) pricelistPrices.set(pi.catalogItemId, String(pi.price))
      }

      const saleNumber = await nextDocumentNumber(tx, tenant.tenantId, 'pos_sale', new Date())
      const headerMethod: string = body.payments && body.payments.length > 1
        ? 'split'
        : (body.payments?.[0]?.method ?? body.paymentMethod)
      const [sale] = await tx.insert(posSales).values({
        tenantId: tenant.tenantId,
        saleNumber,
        clientId: body.clientId ?? null,
        sessionId,
        soldBy: authUser.id,
        paymentMethod: headerMethod,
        note: body.note ?? '',
        tableId: body.tableId ?? null,
        storeId: posCfg.storeId ?? sessionStoreId,
        total: '0.00',
      }).returning()

      const movements: Array<{ catalogItemId: string; quantity: number; stockBefore: number; stockAfter: number; movementId: string; reservationId?: string }> = []
      let revenueCents = 0n
      let cogsCents = 0n

      for (const entry of aggregated.values()) {
        // Snapshot harga/biaya dari master terkunci (harga klien tidak diterima).
        const itemRows = await tx.execute(sql`
          select id, name, price, cost_price, is_track_inventory, track_serial from catalog_items
          where id = ${entry.catalogItemId} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const item = (itemRows as unknown as Array<Record<string, unknown>>)[0] as
          | { id: string; name: string; price: string; cost_price: string; is_track_inventory: boolean; track_serial: boolean }
          | undefined
        if (!item) throw new StockError(404, 'Catalog item not found')

        // Harga dasar: pricelist terpilih (atau default pelanggan) bila
        // ada harga khusus item, selain itu harga master. Override
        // kasir hanya boleh <= harga dasar tersebut.
        const basePrice = pricelistPrices.get(entry.catalogItemId) ?? String(item.price)
        let effectiveUnitPrice = basePrice
        if (entry.unitPriceOverride !== null) {
          const overrideCents = toCents(entry.unitPriceOverride)
          if (overrideCents <= 0n) throw new StockError(400, 'Harga override harus lebih besar dari 0')
          if (overrideCents > toCents(basePrice)) {
            throw new StockError(400, `Harga override (${fromCents(overrideCents)}) tidak boleh melebihi harga dasar (${basePrice})`)
          }
          effectiveUnitPrice = fromCents(overrideCents)
        }
        const grossCents = lineAmountCents(entry.quantity, effectiveUnitPrice)
        // Diskon baris (% integer): dibulatkan half-up ke sen terdekat.
        const discountCents = entry.discountPct > 0
          ? (grossCents * BigInt(entry.discountPct) + 50n) / 100n
          : 0n
        const lineTotal = grossCents - discountCents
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

        // Serial/lot capture (ala Odoo): item serial wajib nomornya
        // cocok kuantitas bila diisi; lot biasa FIFO bila ada lot.
        // Baris reservasi dilewati (sudah dialokasikan jalur reservasi).
        let serialNumbers: string[] = []
        let lotAllocations: LotAlloc[] = []
        if (!entry.reservationId && item.is_track_inventory) {
          if (item.track_serial) {
            if (entry.serialNumbers.length > 0 && entry.serialNumbers.length !== entry.quantity) {
              throw new StockError(400, `Item ${item.name} terlacak serial: isi ${entry.quantity} nomor seri`)
            }
            if (new Set(entry.serialNumbers).size !== entry.serialNumbers.length) {
              throw new StockError(400, 'Nomor seri duplikat dalam satu baris')
            }
            serialNumbers = entry.serialNumbers
            lotAllocations = await consumeSerialLots(tx, tenant.tenantId, entry.catalogItemId, serialNumbers)
          } else {
            lotAllocations = await consumeFifoLots(tx, tenant.tenantId, entry.catalogItemId, entry.quantity, entry.locationId)
          }
        }

        await tx.insert(posSaleLines).values({
          tenantId: tenant.tenantId,
          posSaleId: sale.id,
          catalogItemId: entry.catalogItemId,
          locationId: entry.locationId,
          reservationId: entry.reservationId,
          stockMovementId: movementId,
          quantity: entry.quantity,
          unitPrice: effectiveUnitPrice,
          unitCost: String(item.cost_price),
          itemName: String(item.name ?? ''),
          discountPct: entry.discountPct,
          discountAmount: fromCents(discountCents),
          note: entry.note,
          serialNumbers,
          lotAllocations,
        })
      }

      // Diskon global se-order (bila aktif): dipotong dari neto
      // sesudah diskon baris, sebelum pajak.
      const orderDiscountCents = orderDiscountPct > 0
        ? divRoundHalfUp(revenueCents * BigInt(orderDiscountPct), 100n)
        : 0n
      const taxableCents = revenueCents - orderDiscountCents

      // PPN POS (opsional per tenant): pajak dihitung dari neto sesudah
      // semua diskon; hanya bila config.taxEnabled. Tarif efektif:
      // override config → tax code default penjualan tenant → 11%.
      const effectiveTaxRate = posCfg.taxEnabled ? await resolveEffectiveTaxRate(tx, tenant.tenantId, posCfg) : null
      const taxCents = effectiveTaxRate !== null
        ? divRoundHalfUp(taxableCents * toCents(effectiveTaxRate), 10000n)
        : 0n
      const grandCents = taxableCents + taxCents

      await tx.update(posSales)
        .set({
          total: fromCents(grandCents),
          taxAmount: fromCents(taxCents),
          taxRate: effectiveTaxRate,
          orderDiscountPct,
          orderDiscountAmount: fromCents(orderDiscountCents),
          pricelistId: resolvedPricelistId,
        })
        .where(eq(posSales.id, sale.id))

      // Pembayaran: eksplisit per metode (split ala Odoo) atau tunggal
      // dari paymentMethod lama. Jumlah pembayaran harus sama persis
      // dengan total bersih (sesudah diskon baris).
      const paymentRows: Array<{ method: PaymentMethod; amountCents: bigint }> = body.payments
        ? body.payments.map((pay) => ({ method: pay.method, amountCents: toCents(pay.amount) }))
        : [{ method: body.paymentMethod, amountCents: revenueCents }]
      const paymentsTotal = paymentRows.reduce((acc, pay) => acc + pay.amountCents, 0n)
      if (paymentsTotal !== grandCents) {
        throw new StockError(400, `Jumlah pembayaran (${fromCents(paymentsTotal)}) harus sama dengan total (${fromCents(grandCents)})`)
      }
      for (const pay of paymentRows) {
        await tx.insert(posSalePayments).values({
          tenantId: tenant.tenantId,
          posSaleId: sale.id,
          method: pay.method,
          amount: fromCents(pay.amountCents),
        })
      }

      // Jurnal penjualan (P2-c): Dr per metode pembayaran (tunai ke akun
      // kas, lainnya ke 1001 Kas & Bank) / Cr Pendapatan sebesar total;
      // relief HPP hanya untuk item terlacak. Total nol (semua harga 0
      // atau diskon 100%) tidak memposting jurnal.
      if (grandCents > 0n) {
        const cogsAccountId = cogsCents > 0n ? await resolveCogsAccountId(tx, tenant.tenantId) : null
        const bankAccountId = paymentRows.some((pay) => pay.method !== 'cash')
          ? await resolveAccountIdByCode(tx, tenant.tenantId, '1001')
          : null
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
          sourceType: 'pos_sale',
          sourceId: sale.id,
          sourceNumber: saleNumber,
          memo: `Penjualan POS ${saleNumber}`,
          lines: [
            ...paymentRows.filter((pay) => pay.amountCents > 0n).map((pay) => pay.method === 'cash'
              ? { accountType: 'cash' as const, debitCents: pay.amountCents, description: `POS ${saleNumber} · tunai` }
              : { accountId: bankAccountId as string, debitCents: pay.amountCents, description: `POS ${saleNumber} · ${pay.method}` }),
            ...(taxableCents > 0n ? [{ accountType: 'revenue' as const, creditCents: taxableCents, description: `POS ${saleNumber}` }] : []),
            ...(taxCents > 0n ? [{ accountType: 'tax_payable' as const, creditCents: taxCents, description: `PPN POS ${saleNumber}` }] : []),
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
        posSale: {
          id: sale.id, saleNumber, total: fromCents(grandCents), subtotal: fromCents(revenueCents),
          taxAmount: fromCents(taxCents), taxRate: effectiveTaxRate, tableId: body.tableId ?? null,
          orderDiscountPct, orderDiscountAmount: fromCents(orderDiscountCents), pricelistId: resolvedPricelistId,
          storeId: posCfg.storeId ?? sessionStoreId,
          paymentMethod: headerMethod, note: body.note ?? '',
          payments: paymentRows.map((pay) => ({ method: pay.method, amount: fromCents(pay.amountCents) })),
        },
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

/** Laporan per toko (multi-store): order + omzet neto per toko.
 * Admin/owner/hub-admin melihat semua toko; kasir lain hanya toko
 * tempat ia pernah berjualan (store_id dari penjualannya sendiri). */
posSalesRouter.get('/report', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user') as { id: string; platformRole?: string | null }
  const role = (tenant as { tenantRole?: string }).tenantRole ?? ''
  const privileged = authUser.platformRole === 'hub-admin' || ['hub-admin', 'owner', 'admin'].includes(role)

  const fromQ = c.req.query('from')
  const toQ = c.req.query('to')
  const storeIdQ = c.req.query('storeId')
  const dateRe = /^\d{4}-\d{2}-\d{2}$/
  if ((fromQ && !dateRe.test(fromQ)) || (toQ && !dateRe.test(toQ))) {
    return c.json({ error: 'Parameter from/to harus format YYYY-MM-DD' }, 400)
  }

  let scopeStores: Array<string | null> | null = null
  if (!privileged) {
    const ownRows = await db.execute(sql`
      select distinct store_id from pos_sales
      where tenant_id = ${tenant.tenantId} and sold_by = ${authUser.id}
    `)
    scopeStores = (ownRows as unknown as Array<Record<string, unknown>>).map((r) => (r.store_id as string | null) ?? null)
    if (storeIdQ && !scopeStores.includes(storeIdQ)) {
      return c.json({ error: 'Anda hanya dapat melihat laporan toko Anda sendiri' }, 403)
    }
  }

  const rows = await db.execute(sql`
    select s.store_id,
           coalesce(st.name, 'Tanpa toko') as store_name,
           count(*) filter (where s.status in ('posted', 'partially_refunded'))::int as orders_posted,
           coalesce(sum(s.total) filter (where s.status in ('posted', 'partially_refunded')), 0) as omzet_posted,
           count(*) filter (where s.status = 'refunded')::int as orders_refunded,
           count(*) filter (where s.status = 'partially_refunded')::int as orders_partially_refunded,
           coalesce(sum(s.refunded_amount), 0) as refund_value
    from pos_sales s
    left join pos_stores st on st.id = s.store_id
    where s.tenant_id = ${tenant.tenantId}
      ${fromQ ? sql`and s.sold_at >= ${fromQ}::timestamp` : sql``}
      ${toQ ? sql`and s.sold_at < (${toQ}::date + 1)` : sql``}
      ${storeIdQ ? sql`and s.store_id = ${storeIdQ}` : sql``}
      ${scopeStores !== null && !storeIdQ
        ? sql`and (s.store_id is null and ${scopeStores.includes(null)} or s.store_id = any(${scopeStores.filter(Boolean) as string[]}))`
        : sql``}
    group by s.store_id, st.name
    order by omzet_posted desc
  `)

  const stores = (rows as unknown as Array<Record<string, unknown>>).map((r) => {
    const posted = toCents(String(r.omzet_posted ?? '0.00'))
    const refunded = toCents(String(r.refund_value ?? '0.00'))
    const neto = posted - refunded
    const postedCount = Number(r.orders_posted ?? 0)
    return {
      storeId: (r.store_id as string | null) ?? null,
      storeName: String(r.store_name ?? 'Tanpa toko'),
      ordersPosted: postedCount,
      omzetPosted: fromCents(posted),
      ordersRefunded: Number(r.orders_refunded ?? 0),
      ordersPartiallyRefunded: Number(r.orders_partially_refunded ?? 0),
      refundValue: fromCents(refunded),
      omzetNeto: fromCents(neto),
      avgBasket: postedCount > 0 ? fromCents(neto / BigInt(postedCount)) : '0.00',
    }
  })
  const totals = stores.reduce((acc, r) => ({
    ordersPosted: acc.ordersPosted + r.ordersPosted,
    omzetNetoCents: acc.omzetNetoCents + toCents(r.omzetNeto),
    refundValueCents: acc.refundValueCents + toCents(r.refundValue),
  }), { ordersPosted: 0, omzetNetoCents: 0n, refundValueCents: 0n })
  return c.json({
    stores,
    totals: {
      ordersPosted: totals.ordersPosted,
      omzetNeto: fromCents(totals.omzetNetoCents),
      refundValue: fromCents(totals.refundValueCents),
    },
    period: { from: fromQ ?? null, to: toQ ?? null },
  })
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
  const payments = await db.select().from(posSalePayments)
    .where(and(eq(posSalePayments.posSaleId, id), eq(posSalePayments.tenantId, tenant.tenantId)))
  const effectivePayments = payments.length > 0
    ? payments
    : [{ method: sale.paymentMethod, amount: sale.total }]
  const [cashier] = await db.select({ fullName: users.fullName }).from(users)
    .where(eq(users.id, sale.soldBy)).limit(1)
  return c.json({ posSale: { ...sale, soldByName: cashier?.fullName ?? null }, lines, payments: effectivePayments })
})

const refundPaymentsSchema = z.array(z.object({
  method: z.enum(['cash', 'transfer', 'qris', 'card']),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
})).min(1).max(8)

const refundLinesSchema = z.object({
  reason: z.string().max(500).optional(),
  lines: z.array(z.object({
    lineId: z.string().uuid(),
    quantity: z.number().int().positive(),
    serialNumbers: z.array(z.string().min(1).max(100)).max(1000).optional(),
  })).min(1),
  payments: refundPaymentsSchema.optional(),
})

const fullRefundSchema = z.object({ reason: z.string().max(500).optional() })

type RefundSaleRow = {
  id: string; sale_number: string; status: string; total: string; payment_method: string
  tax_amount: string; refunded_amount: string; refunded_tax_amount: string; order_discount_amount: string
}

/** Neto efektif satu baris sesudah alokasi diskon global prorata. */
function effectiveLineNetCents(line: typeof posSaleLines.$inferSelect, orderDiscountCents: bigint, revenueBeforeOrderDiscCents: bigint): bigint {
  const raw = lineAmountCents(line.quantity, String(line.unitPrice)) - toCents(String(line.discountAmount ?? '0.00'))
  if (orderDiscountCents <= 0n || revenueBeforeOrderDiscCents <= 0n) return raw
  return raw - divRoundHalfUp(orderDiscountCents * raw, revenueBeforeOrderDiscCents)
}
type RefundAlloc = { method: string; amountCents: bigint }

/**
 * Eksekusi refund (penuh atau parsial per baris): stok kembali
 * in_refund, jurnal reversal prorata (pendapatan + PPN dipisah),
 * baris pembayaran negatif dicatat di pos_sale_payments agar
 * closing kas ikut berkurang. Status: refunded bila semua baris
 * lunas direfund, selain itu partially_refunded.
 */
async function executeRefund(
  tx: Tx,
  tenantId: string,
  authUserId: string,
  sale: RefundSaleRow,
  refundLines: Array<{ line: typeof posSaleLines.$inferSelect; alreadyRefundedNetCents: bigint; quantity: number; serialNumbers?: string[] }>,
  paymentsAlloc: RefundAlloc[],
  reason: string | undefined,
  meta: ReturnType<typeof auditMeta>,
) {
  const saleTotalCents = toCents(sale.total)
  const saleTaxCents = toCents(sale.tax_amount ?? '0.00')
  const saleNetCents = saleTotalCents - saleTaxCents
  const orderDiscountCents = toCents(sale.order_discount_amount ?? '0.00')
  const revenueBeforeOrderDiscCents = saleNetCents + orderDiscountCents

  const allLines = await tx.select().from(posSaleLines)
    .where(and(eq(posSaleLines.posSaleId, sale.id), eq(posSaleLines.tenantId, tenantId)))
  const alreadyNetAllCents = allLines.reduce((a, l) => a + toCents(String(l.refundedAmount ?? '0.00')), 0n)

  let incrementalNet = 0n
  let cogsReversedCents = 0n
  for (const entry of refundLines) {
    const { line, quantity } = entry
    const lineNetFull = effectiveLineNetCents(line, orderDiscountCents, revenueBeforeOrderDiscCents)
    const cumulativeNet = divRoundHalfUp(lineNetFull * BigInt(line.refundedQuantity + quantity), BigInt(line.quantity))
    incrementalNet += cumulativeNet - entry.alreadyRefundedNetCents

    await applyStockMovement(tx, tenantId, {
      itemId: line.catalogItemId,
      delta: quantity,
      locationId: line.locationId ?? undefined,
      movementType: 'in_refund',
      performedBy: authUserId,
      notes: `Refund POS ${sale.sale_number}`,
    })
    // Pulihkan serial/lot yang terpotong saat penjualan.
    const lineSerials = (line.serialNumbers as string[] | null) ?? []
    const alreadyReturned = new Set((line.returnedSerialNumbers as string[] | null) ?? [])
    if (lineSerials.length > 0 && !line.reservationId) {
      const toReturn = entry.serialNumbers ?? lineSerials.filter((sn) => !alreadyReturned.has(sn)).slice(0, quantity)
      for (const sn of toReturn) {
        const [lot] = await tx.select().from(stockLots)
          .where(and(eq(stockLots.tenantId, tenantId), eq(stockLots.serialNumber, sn)))
          .limit(1)
        if (lot && lot.quantity === 0) {
          await tx.update(stockLots).set({ quantity: 1, updatedAt: new Date() }).where(eq(stockLots.id, lot.id))
        }
      }
    } else if (!line.reservationId) {
      const allocs = [...(((line.lotAllocations as LotAlloc[] | null) ?? []))]
      let remainingRestore = quantity
      for (const alloc of allocs) {
        if (remainingRestore <= 0) break
        if (alloc.quantity <= 0) continue
        const restore = Math.min(alloc.quantity, remainingRestore)
        await tx.execute(sql`update stock_lots set quantity = quantity + ${restore}, updated_at = now() where id = ${alloc.lotId} and tenant_id = ${tenantId}`)
        alloc.quantity -= restore
        remainingRestore -= restore
      }
      entry.line = { ...line, lotAllocations: allocs }
    }
    const [item] = await tx.select({ isTrackInventory: catalogItems.isTrackInventory })
      .from(catalogItems)
      .where(and(eq(catalogItems.id, line.catalogItemId), eq(catalogItems.tenantId, tenantId)))
      .limit(1)
    if (item?.isTrackInventory) {
      const costFull = lineAmountCents(line.quantity, String(line.unitCost))
      cogsReversedCents += divRoundHalfUp(costFull * BigInt(quantity), BigInt(line.quantity))
    }
  }
  const alreadyTaxRefunded = toCents(sale.refunded_tax_amount ?? '0.00')
  const cumulativeTaxTarget = saleNetCents > 0n
    ? divRoundHalfUp(saleTaxCents * (alreadyNetAllCents + incrementalNet), saleNetCents)
    : 0n
  const taxRefundCents = cumulativeTaxTarget > alreadyTaxRefunded ? cumulativeTaxTarget - alreadyTaxRefunded : 0n
  const grandRefundCents = incrementalNet + taxRefundCents

  if (grandRefundCents > 0n) {
    const cogsAccountId = cogsReversedCents > 0n ? await resolveCogsAccountId(tx, tenantId) : null
    const hasNonCash = paymentsAlloc.some((pay) => pay.method !== 'cash')
    const bankAccountId = hasNonCash ? await resolveAccountIdByCode(tx, tenantId, '1001') : null
    await postJournalEntry(tx, tenantId, authUserId, {
      entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
      sourceType: 'pos_sale_refund',
      sourceId: sale.id,
      sourceNumber: sale.sale_number,
      memo: `Refund POS ${sale.sale_number}${reason ? ` — ${reason}` : ''}`,
      lines: [
        ...(incrementalNet > 0n ? [{ accountType: 'revenue' as const, debitCents: incrementalNet, description: `Refund POS ${sale.sale_number}` }] : []),
        ...(taxRefundCents > 0n ? [{ accountType: 'tax_payable' as const, debitCents: taxRefundCents, description: `Refund PPN POS ${sale.sale_number}` }] : []),
        ...paymentsAlloc.filter((pay) => pay.amountCents > 0n).map((pay) => pay.method === 'cash'
          ? { accountType: 'cash' as const, creditCents: pay.amountCents, description: `Refund POS ${sale.sale_number} · tunai` }
          : { accountId: bankAccountId as string, creditCents: pay.amountCents, description: `Refund POS ${sale.sale_number} · ${pay.method}` }),
        ...(cogsReversedCents > 0n
          ? [
              { accountType: 'inventory' as const, debitCents: cogsReversedCents, description: `Refund HPP POS ${sale.sale_number}` },
              { accountId: cogsAccountId as string, creditCents: cogsReversedCents, description: `Refund HPP POS ${sale.sale_number}` },
            ]
          : []),
      ],
    })
  }

  // Catat pembayaran refund sebagai baris negatif (closing kas ikut).
  for (const alloc of paymentsAlloc) {
    if (alloc.amountCents <= 0n) continue
    await tx.insert(posSalePayments).values({
      tenantId,
      posSaleId: sale.id,
      method: alloc.method,
      amount: fromCents(-alloc.amountCents),
    })
  }

  // Perbarui kuantitas & nominal refunded per baris.
  let allRefunded = true
  const refundByLineId = new Map(refundLines.map((e) => [e.line.id, e]))
  for (const line of allLines) {
    const entry = refundByLineId.get(line.id)
    const newQty = line.refundedQuantity + (entry?.quantity ?? 0)
    if (newQty < line.quantity) allRefunded = false
    if (entry) {
      const lineNetFull = effectiveLineNetCents(line, orderDiscountCents, revenueBeforeOrderDiscCents)
      const cumulativeNet = divRoundHalfUp(lineNetFull * BigInt(newQty), BigInt(line.quantity))
      const prevReturned = (line.returnedSerialNumbers as string[] | null) ?? []
      const newlyReturned = entry.serialNumbers ?? []
      await tx.update(posSaleLines).set({
        refundedQuantity: newQty,
        refundedAmount: fromCents(cumulativeNet),
        returnedSerialNumbers: [...prevReturned, ...newlyReturned.filter((sn) => !prevReturned.includes(sn))],
        lotAllocations: (entry.line.lotAllocations as LotAlloc[] | null) ?? [],
      }).where(eq(posSaleLines.id, line.id))
    }
  }

  const [updated] = await tx.update(posSales).set({
    status: allRefunded ? 'refunded' : 'partially_refunded',
    refundedAmount: fromCents(toCents(sale.refunded_amount ?? '0.00') + grandRefundCents),
    refundedTaxAmount: fromCents(alreadyTaxRefunded + taxRefundCents),
  }).where(eq(posSales.id, sale.id)).returning()

  await recordAuditTx(tx, tenantId, authUserId, {
    action: 'pos_sale.refund', module: 'procurement', recordId: sale.id,
    oldValues: { status: sale.status, total: sale.total, refundedAmount: sale.refunded_amount },
    newValues: { status: updated.status, refundGrand: fromCents(grandRefundCents), reason: reason ?? null, lines: refundLines.map((e) => e.line.id) },
  }, meta)
  return { posSale: updated, refundGrandTotal: fromCents(grandRefundCents), refundNetTotal: fromCents(incrementalNet), refundTaxTotal: fromCents(taxRefundCents) }
}

async function loadRefundSale(tx: Tx, tenantId: string, id: string): Promise<RefundSaleRow> {
  const rows = await tx.execute(sql`
    select id, sale_number, status, total, payment_method, tax_amount, refunded_amount, refunded_tax_amount, order_discount_amount from pos_sales
    where id = ${id} and tenant_id = ${tenantId}
    for update
  `)
  const sale = (rows as unknown as Array<Record<string, unknown>>)[0] as RefundSaleRow | undefined
  if (!sale) throw new StockError(404, 'POS sale not found')
  if (sale.status !== 'posted' && sale.status !== 'partially_refunded') {
    throw new StockError(409, `Penjualan berstatus ${sale.status} tidak dapat direfund`)
  }
  return sale
}

function proratePayments(originals: RefundAlloc[], grandCents: bigint, saleTotalCents: bigint): RefundAlloc[] {
  if (grandCents <= 0n || saleTotalCents <= 0n) return []
  const positive = originals.filter((o) => o.amountCents > 0n)
  if (positive.length === 0) return []
  let allocated = 0n
  return positive.map((orig, i) => {
    const amountCents = i === positive.length - 1
      ? grandCents - allocated
      : divRoundHalfUp(orig.amountCents * grandCents, saleTotalCents)
    allocated += amountCents
    return { method: orig.method, amountCents }
  }).filter((a) => a.amountCents > 0n)
}

async function originalPayments(tx: Tx, tenantId: string, sale: RefundSaleRow): Promise<RefundAlloc[]> {
  const payments = await tx.select().from(posSalePayments)
    .where(and(eq(posSalePayments.posSaleId, sale.id), eq(posSalePayments.tenantId, tenantId)))
  const positives = payments.filter((pay) => toCents(pay.amount) > 0n)
  if (positives.length > 0) return positives.map((pay) => ({ method: pay.method, amountCents: toCents(pay.amount) }))
  return [{ method: sale.payment_method as string, amountCents: toCents(sale.total) }]
}

/**
 * Refund penuh (ala Odoo): seluruh sisa baris yang belum direfund.
 */
posSalesRouter.post('/:id/refund', validate(fullRefundSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof fullRefundSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      const sale = await loadRefundSale(tx, tenant.tenantId, id)
      const lines = await tx.select().from(posSaleLines)
        .where(and(eq(posSaleLines.posSaleId, id), eq(posSaleLines.tenantId, tenant.tenantId)))
      const refundLines = lines
        .filter((line) => line.refundedQuantity < line.quantity)
        .map((line) => {
          const returned = new Set((line.returnedSerialNumbers as string[] | null) ?? [])
          const remainingSerials = ((line.serialNumbers as string[] | null) ?? []).filter((sn) => !returned.has(sn))
          return { line, alreadyRefundedNetCents: toCents(String(line.refundedAmount ?? '0.00')), quantity: line.quantity - line.refundedQuantity, serialNumbers: remainingSerials }
        })
      const allocs = await originalPayments(tx, tenant.tenantId, sale)
      // Grand refund penuh = sisa grand yang belum direfund.
      const remainingGrand = toCents(sale.total) - toCents(sale.refunded_amount ?? '0.00')
      const paymentsAlloc = proratePayments(allocs, remainingGrand, toCents(sale.total))
      return executeRefund(tx, tenant.tenantId, authUser.id, sale, refundLines, paymentsAlloc, body.reason, auditMeta(c))
    })
    return c.json(result)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

/**
 * Refund parsial per baris (ala Odoo Refund + keypad qty): hanya
 * baris & kuantitas terpilih yang kembali; jurnal prorata.
 */
posSalesRouter.post('/:id/refund-lines', validate(refundLinesSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof refundLinesSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      const sale = await loadRefundSale(tx, tenant.tenantId, id)
      const lineRows = await tx.execute(sql`
        select id from pos_sale_lines where pos_sale_id = ${id} and tenant_id = ${tenant.tenantId} for update
      `)
      void lineRows
      const lines = await tx.select().from(posSaleLines)
        .where(and(eq(posSaleLines.posSaleId, id), eq(posSaleLines.tenantId, tenant.tenantId)))
      const byId = new Map(lines.map((l) => [l.id, l]))
      const refundLines: Array<{ line: typeof posSaleLines.$inferSelect; alreadyRefundedNetCents: bigint; quantity: number; serialNumbers?: string[] }> = []
      const seen = new Set<string>()
      for (const input of body.lines) {
        if (seen.has(input.lineId)) throw new StockError(400, 'Baris refund duplikat')
        seen.add(input.lineId)
        const line = byId.get(input.lineId)
        if (!line) throw new StockError(404, 'Baris penjualan tidak ditemukan')
        const remaining = line.quantity - line.refundedQuantity
        if (input.quantity > remaining) {
          throw new StockError(400, `Qty refund ${line.itemName || line.id} melebihi sisa ${remaining}`)
        }
        if (input.serialNumbers && input.serialNumbers.length !== input.quantity) {
          throw new StockError(400, 'Jumlah nomor seri refund harus sama dengan kuantitas refund baris ini')
        }
        const lineSerialsNow = (line.serialNumbers as string[] | null) ?? []
        const alreadyReturnedNow = new Set((line.returnedSerialNumbers as string[] | null) ?? [])
        const remainingSerials = lineSerialsNow.filter((sn) => !alreadyReturnedNow.has(sn))
        const chosenSerials = input.serialNumbers ?? remainingSerials.slice(0, input.quantity)
        for (const sn of chosenSerials) {
          if (!remainingSerials.includes(sn)) throw new StockError(400, `Nomor seri ${sn} sudah dikembalikan atau bukan milik baris ini`)
        }
        refundLines.push({ line, alreadyRefundedNetCents: toCents(String(line.refundedAmount ?? '0.00')), quantity: input.quantity, serialNumbers: chosenSerials })
      }

      const saleTotalCents = toCents(sale.total)
      const saleTaxCents = toCents(sale.tax_amount ?? '0.00')
      const saleNetCents = saleTotalCents - saleTaxCents
      let incrementalNet = 0n
      const orderDiscForProrata = toCents(sale.order_discount_amount ?? '0.00')
      const revenueBeforeDiscForProrata = (saleTotalCents - saleTaxCents) + orderDiscForProrata
      for (const e of refundLines) {
        const lineNetFull = effectiveLineNetCents(e.line, orderDiscForProrata, revenueBeforeDiscForProrata)
        const cumulative = divRoundHalfUp(lineNetFull * BigInt(e.line.refundedQuantity + e.quantity), BigInt(e.line.quantity))
        incrementalNet += cumulative - e.alreadyRefundedNetCents
      }
      const alreadyTax = toCents(sale.refunded_tax_amount ?? '0.00')
      const cumulativeNetAll = refundLines.reduce((a, e) => a + e.alreadyRefundedNetCents, 0n) + incrementalNet
      // Basis prorata pajak memakai total neto kumulatif semua baris:
      const allRefundedNetSoFar = lines.reduce((a, l) => a + toCents(String(l.refundedAmount ?? '0.00')), 0n)
      const cumulativeTaxTarget = saleNetCents > 0n
        ? divRoundHalfUp(saleTaxCents * (allRefundedNetSoFar + incrementalNet), saleNetCents)
        : 0n
      void cumulativeNetAll
      const taxRefund = cumulativeTaxTarget > alreadyTax ? cumulativeTaxTarget - alreadyTax : 0n
      const grandRefund = incrementalNet + taxRefund

      let paymentsAlloc: RefundAlloc[]
      if (body.payments) {
        paymentsAlloc = body.payments.map((pay) => ({ method: pay.method as string, amountCents: toCents(pay.amount) }))
        const sum = paymentsAlloc.reduce((a, pay) => a + pay.amountCents, 0n)
        if (sum !== grandRefund) {
          throw new StockError(400, `Jumlah pembayaran refund (${fromCents(sum)}) harus sama dengan total refund (${fromCents(grandRefund)})`)
        }
      } else {
        const allocs = await originalPayments(tx, tenant.tenantId, sale)
        paymentsAlloc = proratePayments(allocs, grandRefund, saleTotalCents)
      }
      return executeRefund(tx, tenant.tenantId, authUser.id, sale, refundLines, paymentsAlloc, body.reason, auditMeta(c))
    })
    return c.json(result)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

posSalesRouter.post('/:id/invoice', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  try {
    const result = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, sale_number, status, total, client_id, invoice_id, tax_amount, tax_rate, order_discount_amount from pos_sales
        where id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const sale = (rows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; sale_number: string; status: string; total: string; client_id: string | null; invoice_id: string | null; tax_amount: string; tax_rate: string | null ; order_discount_amount: string }
        | undefined
      if (!sale) throw new StockError(404, 'POS sale not found')
      if (sale.status !== 'posted') throw new StockError(409, `Penjualan berstatus ${sale.status} tidak dapat dijadikan invoice`)
      if (!sale.client_id) throw new StockError(400, 'Pasang pelanggan pada penjualan terlebih dahulu')
      if (sale.invoice_id) throw new StockError(409, 'Penjualan ini sudah dijadikan invoice')

      const lines = await tx.select().from(posSaleLines)
        .where(and(eq(posSaleLines.posSaleId, id), eq(posSaleLines.tenantId, tenant.tenantId)))
      if (lines.length === 0) throw new StockError(400, 'Penjualan tidak memiliki baris')

      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())
      const due = new Date(`${today}T00:00:00Z`)
      due.setUTCDate(due.getUTCDate() + 30)
      const dueDate = due.toISOString().slice(0, 10)
      const totalCents = toCents(sale.total)
      const invoiceNumber = await nextDocumentNumber(tx, tenant.tenantId, 'invoice')

      const [inv] = await tx.insert(invoices).values({
        tenantId: tenant.tenantId,
        invoiceNumber,
        clientId: sale.client_id,
        createdBy: authUser.id,
        issueDate: today,
        dueDate,
        status: 'draft',
        subtotal: fromCents(totalCents - toCents(sale.tax_amount ?? '0.00') + toCents(sale.order_discount_amount ?? '0.00')),
        taxRate: sale.tax_rate ?? '0.00',
        taxAmount: String(sale.tax_amount ?? '0.00'),
        discountAmount: String(sale.order_discount_amount ?? '0.00'),
        grandTotal: fromCents(totalCents),
        notes: `Dari POS ${sale.sale_number}`,
      }).returning()

      await tx.insert(invoiceItems).values(lines.map((line) => {
        const amountCents = lineAmountCents(line.quantity, String(line.unitPrice)) - toCents(String(line.discountAmount ?? '0.00'))
        return {
          tenantId: tenant.tenantId,
          invoiceId: inv.id,
          catalogItemId: line.catalogItemId,
          itemName: line.itemName || 'Item POS',
          description: line.note || null,
          quantity: String(line.quantity),
          unitPrice: String(line.unitPrice),
          amount: fromCents(amountCents),
          taxCodeId: null,
          taxCodeSnapshot: null,
          taxRateSnapshot: '0.00',
          taxAmount: '0.00',
        }
      }))

      await tx.update(posSales).set({ invoiceId: inv.id }).where(eq(posSales.id, sale.id))

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_sale.invoice_create', module: 'procurement', recordId: sale.id,
        newValues: { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, grandTotal: inv.grandTotal },
      }, auditMeta(c))
      return { invoice: inv }
    })
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})
