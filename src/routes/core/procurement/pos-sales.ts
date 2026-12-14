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
import { stockReservations, posSales, posSaleLines, posSalePayments, posSessions, clients, catalogItems, invoices, invoiceItems, posConfigs, posTables, posStores, financeTaxCodes, tenants, users } from '../../../db/schema'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { postJournalEntry, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { fromCents, toCents, lineAmountCents } from '../../../lib/money'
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
  })).min(1),
  note: z.string().max(500).optional(),
  tableId: z.string().uuid().nullable().optional(),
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
  type Agg = { catalogItemId: string; quantity: number; reservationId: string | null; locationId: string | null; discountPct: number; unitPriceOverride: string | null; note: string }
  const aggregated = new Map<string, Agg>()
  for (const item of body.items) {
    const discountPct = item.discountPct ?? 0
    const unitPriceOverride = item.unitPriceOverride ?? null
    const note = item.note ?? ''
    const key = `${item.catalogItemId}|${item.reservationId ?? ''}|${item.locationId ?? ''}|${discountPct}|${unitPriceOverride ?? ''}|${note}`
    const prev = aggregated.get(key)
    if (prev) prev.quantity += item.quantity
    else aggregated.set(key, { catalogItemId: item.catalogItemId, quantity: item.quantity, reservationId: item.reservationId ?? null, locationId: item.locationId ?? null, discountPct, unitPriceOverride, note })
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
          select id, name, price, cost_price, is_track_inventory from catalog_items
          where id = ${entry.catalogItemId} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const item = (itemRows as unknown as Array<Record<string, unknown>>)[0] as
          | { id: string; name: string; price: string; cost_price: string; is_track_inventory: boolean }
          | undefined
        if (!item) throw new StockError(404, 'Catalog item not found')

        // Ubah harga kasir (ala Odoo Price): override hanya boleh <= harga
        // master; snapshot harga efektif disimpan di unitPrice baris.
        let effectiveUnitPrice = String(item.price)
        if (entry.unitPriceOverride !== null) {
          const overrideCents = toCents(entry.unitPriceOverride)
          if (overrideCents <= 0n) throw new StockError(400, 'Harga override harus lebih besar dari 0')
          if (overrideCents > toCents(String(item.price))) {
            throw new StockError(400, `Harga override (${fromCents(overrideCents)}) tidak boleh melebihi harga katalog (${item.price})`)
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
        })
      }

      // PPN POS (opsional per tenant): pajak dihitung dari neto sesudah
      // diskon baris; hanya bila config.taxEnabled. Tarif efektif:
      // override config → tax code default penjualan tenant → 11%.
      const effectiveTaxRate = posCfg.taxEnabled ? await resolveEffectiveTaxRate(tx, tenant.tenantId, posCfg) : null
      const taxCents = effectiveTaxRate !== null
        ? (revenueCents * toCents(effectiveTaxRate) + 5000n) / 10000n
        : 0n
      const grandCents = revenueCents + taxCents

      await tx.update(posSales)
        .set({
          total: fromCents(grandCents),
          taxAmount: fromCents(taxCents),
          taxRate: effectiveTaxRate,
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
            ...(revenueCents > 0n ? [{ accountType: 'revenue' as const, creditCents: revenueCents, description: `POS ${saleNumber}` }] : []),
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
           count(*) filter (where s.status = 'posted')::int as orders_posted,
           coalesce(sum(s.total) filter (where s.status = 'posted'), 0) as omzet_posted,
           count(*) filter (where s.status = 'refunded')::int as orders_refunded,
           coalesce(sum(s.total) filter (where s.status = 'refunded'), 0) as refund_value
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

const refundSchema = z.object({ reason: z.string().max(500).optional() })

/**
 * Refund penjualan penuh (ala Odoo refund): stok kembali via movement
 * in_refund, jurnal reversal dokumen asli (Dr Pendapatan / Cr kas-bank
 * per metode asal; HPP dibalik Dr Persediaan / Cr 6102), status sale
 * menjadi refunded sehingga keluar dari hitungan closing sesi posted.
 */
posSalesRouter.post('/:id/refund', validate(refundSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof refundSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, sale_number, status, total, payment_method, tax_amount from pos_sales
        where id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const sale = (rows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; sale_number: string; status: string; total: string; payment_method: string; tax_amount: string }
        | undefined
      if (!sale) throw new StockError(404, 'POS sale not found')
      if (sale.status !== 'posted') throw new StockError(409, `Penjualan berstatus ${sale.status} tidak dapat direfund`)

      const lines = await tx.select().from(posSaleLines)
        .where(and(eq(posSaleLines.posSaleId, id), eq(posSaleLines.tenantId, tenant.tenantId)))
      const payments = await tx.select().from(posSalePayments)
        .where(and(eq(posSalePayments.posSaleId, id), eq(posSalePayments.tenantId, tenant.tenantId)))
      const effectivePayments = payments.length > 0
        ? payments.map((pay) => ({ method: pay.method as PaymentMethod, amountCents: toCents(pay.amount) }))
        : [{ method: sale.payment_method as PaymentMethod, amountCents: toCents(sale.total) }]

      let cogsReversedCents = 0n
      for (const line of lines) {
        await applyStockMovement(tx, tenant.tenantId, {
          itemId: line.catalogItemId,
          delta: line.quantity,
          locationId: line.locationId ?? undefined,
          movementType: 'in_refund',
          performedBy: authUser.id,
          notes: `Refund POS ${sale.sale_number}`,
        })
        const [item] = await tx.select({ isTrackInventory: catalogItems.isTrackInventory })
          .from(catalogItems)
          .where(and(eq(catalogItems.id, line.catalogItemId), eq(catalogItems.tenantId, tenant.tenantId)))
          .limit(1)
        if (item?.isTrackInventory) cogsReversedCents += lineAmountCents(line.quantity, String(line.unitCost))
      }

      const totalCents = toCents(sale.total)
      if (totalCents > 0n) {
        const cogsAccountId = cogsReversedCents > 0n ? await resolveCogsAccountId(tx, tenant.tenantId) : null
        const hasNonCash = effectivePayments.some((pay) => pay.method !== 'cash')
        const bankAccountId = hasNonCash ? await resolveAccountIdByCode(tx, tenant.tenantId, '1001') : null
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
          sourceType: 'pos_sale_refund',
          sourceId: sale.id,
          sourceNumber: sale.sale_number,
          memo: `Refund POS ${sale.sale_number}${body.reason ? ` — ${body.reason}` : ''}`,
          lines: [
            ...(totalCents - toCents(sale.tax_amount ?? '0.00') > 0n ? [{ accountType: 'revenue' as const, debitCents: totalCents - toCents(sale.tax_amount ?? '0.00'), description: `Refund POS ${sale.sale_number}` }] : []),
            ...(toCents(sale.tax_amount ?? '0.00') > 0n ? [{ accountType: 'tax_payable' as const, debitCents: toCents(sale.tax_amount ?? '0.00'), description: `Refund PPN POS ${sale.sale_number}` }] : []),
            ...effectivePayments.filter((pay) => pay.amountCents > 0n).map((pay) => pay.method === 'cash'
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

      const [updated] = await tx.update(posSales)
        .set({ status: 'refunded' })
        .where(eq(posSales.id, sale.id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_sale.refund', module: 'procurement', recordId: sale.id,
        oldValues: { status: 'posted', total: sale.total },
        newValues: { status: 'refunded', reason: body.reason ?? null, lines: lines.length },
      }, auditMeta(c))
      return { posSale: updated }
    })
    return c.json(result)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

/**
 * Jadikan Invoice (tombol Invoice ala Odoo): sale posted dengan
 * pelanggan diterbitkan menjadi invoice draft Finance. Harga POS
 * dianggap nilai final (sudah bersih diskon baris) — invoice membawa
 * nominal yang sama tanpa markup pajak tambahan; pajak POS tetap
 * di luar scope V1 (keputusan Q2). Sale hanya bisa dikonversi sekali.
 */
posSalesRouter.post('/:id/invoice', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  try {
    const result = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, sale_number, status, total, client_id, invoice_id, tax_amount, tax_rate from pos_sales
        where id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const sale = (rows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; sale_number: string; status: string; total: string; client_id: string | null; invoice_id: string | null; tax_amount: string; tax_rate: string | null }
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
        subtotal: fromCents(totalCents - toCents(sale.tax_amount ?? '0.00')),
        taxRate: sale.tax_rate ?? '0.00',
        taxAmount: String(sale.tax_amount ?? '0.00'),
        discountAmount: '0.00',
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
