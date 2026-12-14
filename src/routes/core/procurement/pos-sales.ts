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
import { stockReservations, posSales, posSaleLines, posSalePayments, posSessions, clients, catalogItems, invoices, invoiceItems, posConfigs, posTables, posStores, posPricelists, posPricelistItems, financeTaxCodes, tenants, users, stockLots, customerAccountEntries, loyaltyEntries, posGiftcards, posTableBookings, stockPickings, stockPickingMoves, tenantMembers } from '../../../db/schema'
import { mailerConfigured, sendMail } from '../../../lib/mailer'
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

const paymentMethods = ['cash', 'transfer', 'qris', 'card', 'account', 'giftcard'] as const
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
    giftcardCode: z.string().max(50).optional(),
  })).min(1).max(8).optional(),
  loyaltyRedeemPoints: z.number().int().min(0).max(1000000).optional(),
  tipAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  shipLaterDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cashierId: z.string().uuid().nullable().optional(),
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

type PaymentJournalLine = { accountId?: string; accountType?: 'cash' | 'receivable' | 'payable'; debitCents?: bigint; creditCents?: bigint; description: string }

function paymentDebitLine(method: string, amountCents: bigint, description: string, bankAccountId: string | null): PaymentJournalLine {
  if (method === 'cash') return { accountType: 'cash', debitCents: amountCents, description }
  if (method === 'account') return { accountType: 'receivable', debitCents: amountCents, description }
  if (method === 'giftcard') return { accountType: 'payable', debitCents: amountCents, description }
  return { accountId: bankAccountId as string, debitCents: amountCents, description }
}

function paymentCreditLine(method: string, amountCents: bigint, description: string, bankAccountId: string | null): PaymentJournalLine {
  if (method === 'cash') return { accountType: 'cash', creditCents: amountCents, description }
  if (method === 'account') return { accountType: 'receivable', creditCents: amountCents, description }
  if (method === 'giftcard') return { accountType: 'payable', creditCents: amountCents, description }
  return { accountId: bankAccountId as string, creditCents: amountCents, description }
}

async function resolveGiftcardForUpdate(tx: Tx, tenantId: string, code: string) {
  const rows = await tx.execute(sql`
    select id, balance, is_active from pos_giftcards
    where tenant_id = ${tenantId} and code = ${code}
    for update
  `)
  const card = (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string; balance: string; is_active: boolean } | undefined
  if (!card || !card.is_active) throw new StockError(404, 'Kartu hadiah tidak ditemukan atau nonaktif')
  return card
}

async function accountOutstandingCents(tx: Tx, tenantId: string, clientId: string): Promise<bigint> {
  const rows = await tx.execute(sql`
    select coalesce(sum(amount - settled_amount), 0) as outstanding
    from customer_account_entries
    where tenant_id = ${tenantId} and client_id = ${clientId} and kind = 'charge'
  `)
  return toCents(String((rows as unknown as Array<Record<string, unknown>>)[0]?.outstanding ?? '0.00'))
}

async function loyaltyBalancePoints(tx: Tx, tenantId: string, clientId: string): Promise<number> {
  const rows = await tx.execute(sql`
    select coalesce(sum(points), 0) as pts from loyalty_entries
    where tenant_id = ${tenantId} and client_id = ${clientId}
  `)
  return Number((rows as unknown as Array<Record<string, unknown>>)[0]?.pts ?? 0)
}

/** Terapkan kredit ke akun pelanggan: lunasi charge terlama, sisa jadi deposit. */
async function applyAccountCredit(tx: Tx, tenantId: string, clientId: string, amountCents: bigint, saleId: string | null, userId: string, note: string) {
  let remaining = amountCents
  const charges = await tx.select().from(customerAccountEntries)
    .where(and(eq(customerAccountEntries.tenantId, tenantId), eq(customerAccountEntries.clientId, clientId), eq(customerAccountEntries.kind, 'charge')))
    .orderBy(asc(customerAccountEntries.createdAt))
  for (const ch of charges) {
    if (remaining <= 0n) break
    const outstanding = toCents(ch.amount) - toCents(ch.settledAmount)
    if (outstanding <= 0n) continue
    const applied = outstanding < remaining ? outstanding : remaining
    await tx.update(customerAccountEntries)
      .set({ settledAmount: fromCents(toCents(ch.settledAmount) + applied) })
      .where(eq(customerAccountEntries.id, ch.id))
    remaining -= applied
  }
  if (remaining > 0n) {
    await tx.insert(customerAccountEntries).values({
      tenantId, clientId, kind: 'deposit', amount: fromCents(remaining), settledAmount: '0.00',
      saleId, note, createdBy: userId,
    })
  }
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
      const tipCentsInit = body.tipAmount ? toCents(body.tipAmount) : 0n
      if (tipCentsInit > 0n && !posCfg.enableTips) {
        throw new StockError(400, 'Tip tidak aktif di pengaturan POS')
      }
      const redeemPoints = body.loyaltyRedeemPoints ?? 0
      if (redeemPoints > 0) {
        if (!posCfg.loyaltyEnabled) throw new StockError(400, 'Program loyalitas tidak aktif di pengaturan POS')
        if (!body.clientId) throw new StockError(400, 'Penukaran poin loyalitas membutuhkan pelanggan')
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

      if (body.shipLaterDate) {
        if (!posCfg.enableShipLater) throw new StockError(400, 'Ship later tidak aktif di pengaturan POS')
        if (!body.clientId) throw new StockError(400, 'Ship later membutuhkan pelanggan terpilih')
        if (body.items.some((i) => i.reservationId)) throw new StockError(400, 'Ship later tidak dapat memakai reservasi')
      }
      let soldByUserId = authUser.id
      if (body.cashierId) {
        const [member] = await tx.select().from(tenantMembers)
          .where(and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, body.cashierId))).limit(1)
        if (!member) throw new StockError(400, 'Kasir bukan anggota tenant ini')
        soldByUserId = body.cashierId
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
        soldBy: soldByUserId,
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
        if (item.is_track_inventory && !body.shipLaterDate) {
          cogsCents += lineAmountCents(entry.quantity, String(item.cost_price))
        }

        let movementId: string | null = null
        if (body.shipLaterDate) {
          movementId = null
        } else if (entry.reservationId) {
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
        if (body.shipLaterDate) {
          serialNumbers = entry.serialNumbers
        } else if (!entry.reservationId && item.is_track_inventory) {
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
      let redeemDiscountCents = 0n
      if (redeemPoints > 0 && body.clientId) {
        const balance = await loyaltyBalancePoints(tx, tenant.tenantId, body.clientId)
        if (redeemPoints > balance) throw new StockError(400, `Poin loyalitas tidak mencukupi (saldo ${balance})`)
        redeemDiscountCents = BigInt(redeemPoints) * toCents(String(posCfg.loyaltyPointValue))
        if (redeemDiscountCents > revenueCents - orderDiscountCents) {
          throw new StockError(400, 'Nilai penukaran poin melebihi total belanja')
        }
      }
      const taxableCents = revenueCents - orderDiscountCents - redeemDiscountCents

      // PPN POS (opsional per tenant): pajak dihitung dari neto sesudah
      // semua diskon; hanya bila config.taxEnabled. Tarif efektif:
      // override config → tax code default penjualan tenant → 11%.
      const effectiveTaxRate = posCfg.taxEnabled ? await resolveEffectiveTaxRate(tx, tenant.tenantId, posCfg) : null
      const taxCents = effectiveTaxRate !== null
        ? divRoundHalfUp(taxableCents * toCents(effectiveTaxRate), 10000n)
        : 0n
      const tipCents = tipCentsInit
      const grandCents = taxableCents + taxCents + tipCents

      await tx.update(posSales)
        .set({
          total: fromCents(grandCents),
          taxAmount: fromCents(taxCents),
          taxRate: effectiveTaxRate,
          orderDiscountPct,
          orderDiscountAmount: fromCents(orderDiscountCents),
          pricelistId: resolvedPricelistId,
          tipAmount: fromCents(tipCents),
          shipLaterDate: body.shipLaterDate ?? null,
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
      const giftcardCodeByIndex = new Map<number, string>()
      ;(body.payments ?? []).forEach((pay, i) => { if (pay.method === 'giftcard' && pay.giftcardCode) giftcardCodeByIndex.set(i, pay.giftcardCode) })
      const accountPaymentCents = paymentRows.filter((pay) => pay.method === 'account').reduce((a, pay) => a + pay.amountCents, 0n)
      if (accountPaymentCents > 0n && !body.clientId) {
        throw new StockError(400, 'Pembayaran akun pelanggan membutuhkan pelanggan terpilih')
      }
      let paymentIndex = 0
      for (const pay of paymentRows) {
        let giftcardIdRow: string | null = null
        if (pay.method === 'giftcard') {
          const code = giftcardCodeByIndex.get(paymentIndex)
          if (!code) throw new StockError(400, 'Kode kartu hadiah wajib diisi untuk pembayaran giftcard')
          const card = await resolveGiftcardForUpdate(tx, tenant.tenantId, code)
          if (toCents(card.balance) < pay.amountCents) throw new StockError(400, 'Saldo kartu hadiah tidak mencukupi')
          await tx.update(posGiftcards)
            .set({ balance: fromCents(toCents(card.balance) - pay.amountCents), updatedAt: new Date() })
            .where(eq(posGiftcards.id, card.id))
          giftcardIdRow = card.id
        }
        await tx.insert(posSalePayments).values({
          tenantId: tenant.tenantId,
          posSaleId: sale.id,
          method: pay.method,
          amount: fromCents(pay.amountCents),
          giftcardId: giftcardIdRow,
        })
        paymentIndex++
      }
      if (accountPaymentCents > 0n && body.clientId) {
        await tx.insert(customerAccountEntries).values({
          tenantId: tenant.tenantId, clientId: body.clientId, kind: 'charge',
          amount: fromCents(accountPaymentCents), settledAmount: '0.00', saleId: sale.id, createdBy: authUser.id,
        })
      }
      if (redeemPoints > 0 && body.clientId) {
        await tx.insert(loyaltyEntries).values({
          tenantId: tenant.tenantId, clientId: body.clientId, kind: 'redeem', points: -redeemPoints, saleId: sale.id,
        })
      }

      if (body.shipLaterDate) {
        const pickingNumber = await nextDocumentNumber(tx, tenant.tenantId, 'stock_picking', new Date())
        const [picking] = await tx.insert(stockPickings).values({
          tenantId: tenant.tenantId,
          pickingNumber,
          type: 'delivery',
          origin: saleNumber,
          partnerId: body.clientId ?? null,
          scheduledDate: body.shipLaterDate,
          createdBy: authUser.id,
        }).returning()
        for (const entry of aggregated.values()) {
          await tx.insert(stockPickingMoves).values({
            tenantId: tenant.tenantId,
            pickingId: picking.id,
            catalogItemId: entry.catalogItemId,
            sourceLocationId: entry.locationId ?? null,
            quantityDemand: entry.quantity,
            lotCode: null,
            serialNumbers: entry.serialNumbers,
          })
        }
      }

      // Jurnal penjualan (P2-c): Dr per metode pembayaran (tunai ke akun
      // kas, lainnya ke 1001 Kas & Bank) / Cr Pendapatan sebesar total;
      // relief HPP hanya untuk item terlacak. Total nol (semua harga 0
      // atau diskon 100%) tidak memposting jurnal.
      if (grandCents > 0n) {
        const cogsAccountId = cogsCents > 0n ? await resolveCogsAccountId(tx, tenant.tenantId) : null
        const bankAccountId = paymentRows.some((pay) => pay.method !== 'cash' && pay.method !== 'account' && pay.method !== 'giftcard')
          ? await resolveAccountIdByCode(tx, tenant.tenantId, '1001')
          : null
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
          sourceType: 'pos_sale',
          sourceId: sale.id,
          sourceNumber: saleNumber,
          memo: `Penjualan POS ${saleNumber}`,
          lines: [
            ...paymentRows.filter((pay) => pay.amountCents > 0n).map((pay) => paymentDebitLine(pay.method, pay.amountCents, `POS ${saleNumber} · ${pay.method === 'cash' ? 'tunai' : pay.method}`, bankAccountId)),
            ...(taxableCents + tipCents > 0n ? [{ accountType: 'revenue' as const, creditCents: taxableCents + tipCents, description: tipCents > 0n ? `POS ${saleNumber} (termasuk tip ${fromCents(tipCents)})` : `POS ${saleNumber}` }] : []),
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

      let loyaltyEarned = 0
      if (posCfg.loyaltyEnabled && body.clientId) {
        const earnUnitCents = toCents(String(posCfg.loyaltyEarnAmount))
        if (earnUnitCents > 0n) {
          loyaltyEarned = Number(taxableCents / earnUnitCents)
          if (loyaltyEarned > 0) {
            await tx.insert(loyaltyEntries).values({
              tenantId: tenant.tenantId, clientId: body.clientId, kind: 'earn', points: loyaltyEarned, saleId: sale.id,
            })
          }
        }
      }

      return {
        posSale: {
          id: sale.id, saleNumber, total: fromCents(grandCents), subtotal: fromCents(revenueCents),
          taxAmount: fromCents(taxCents), taxRate: effectiveTaxRate, tableId: body.tableId ?? null,
          orderDiscountPct, orderDiscountAmount: fromCents(orderDiscountCents), pricelistId: resolvedPricelistId, tipAmount: fromCents(tipCents),
          shipLaterDate: body.shipLaterDate ?? null, cashierId: soldByUserId,
          storeId: posCfg.storeId ?? sessionStoreId,
          paymentMethod: headerMethod, note: body.note ?? '',
          payments: paymentRows.map((pay) => ({ method: pay.method, amount: fromCents(pay.amountCents) })),
          loyaltyPointsEarned: loyaltyEarned,
          loyaltyRedeemedPoints: redeemPoints,
          redeemDiscountAmount: fromCents(redeemDiscountCents),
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

const customerAccountQuerySchema = z.object({ clientId: z.string().uuid() })

async function loadClientOr404(tx: Tx, tenantId: string, clientId: string) {
  const [client] = await tx.select().from(clients)
    .where(and(eq(clients.id, clientId), eq(clients.tenantId, tenantId), isNull(clients.deletedAt))).limit(1)
  if (!client) throw new StockError(404, 'Client not found in this tenant')
  return client
}

posSalesRouter.get('/customer-account', validate(customerAccountQuerySchema, 'query'), async (c) => {
  const tenant = c.get('tenant')
  const { clientId } = getValidated<typeof customerAccountQuerySchema>(c, 'query')!
  try {
    const data = await db.transaction(async (tx) => {
      const client = await loadClientOr404(tx, tenant.tenantId, clientId)
      const depositsRows = await tx.execute(sql`
        select coalesce(sum(amount), 0) as total from customer_account_entries
        where tenant_id = ${tenant.tenantId} and client_id = ${clientId} and kind = 'deposit'
      `)
      const depositsCents = toCents(String((depositsRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
      const outstandingCents = await accountOutstandingCents(tx, tenant.tenantId, clientId)
      const charges = await tx.select().from(customerAccountEntries)
        .where(and(eq(customerAccountEntries.tenantId, tenant.tenantId), eq(customerAccountEntries.clientId, clientId), eq(customerAccountEntries.kind, 'charge')))
        .orderBy(asc(customerAccountEntries.createdAt))
      const unsettled: Array<Record<string, unknown>> = []
      for (const ch of charges) {
        const remaining = toCents(ch.amount) - toCents(ch.settledAmount)
        if (remaining <= 0n) continue
        let saleNumber: string | null = null
        if (ch.saleId) {
          const [saleRow] = await tx.select({ saleNumber: posSales.saleNumber }).from(posSales).where(eq(posSales.id, ch.saleId)).limit(1)
          saleNumber = saleRow?.saleNumber ?? null
        }
        unsettled.push({ id: ch.id, amount: String(ch.amount), settledAmount: String(ch.settledAmount), remaining: fromCents(remaining), saleId: ch.saleId, saleNumber, createdAt: ch.createdAt })
      }
      const points = await loyaltyBalancePoints(tx, tenant.tenantId, clientId)
      return {
        clientId,
        deposits: fromCents(depositsCents),
        outstanding: fromCents(outstandingCents),
        netPosition: fromCents(depositsCents - outstandingCents),
        creditLimit: client.creditLimit != null ? String(client.creditLimit) : null,
        loyaltyPoints: points,
        unsettledCharges: unsettled,
      }
    })
    return c.json(data)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const customerDepositSchema = z.object({
  clientId: z.string().uuid(),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  method: z.enum(['cash', 'transfer', 'qris', 'card']),
  note: z.string().max(255).optional(),
})

posSalesRouter.post('/customer-deposit', validate(customerDepositSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof customerDepositSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      await loadClientOr404(tx, tenant.tenantId, body.clientId)
      const amountCents = toCents(body.amount)
      if (amountCents <= 0n) throw new StockError(400, 'Nominal deposit harus lebih besar dari 0')
      const [entry] = await tx.insert(customerAccountEntries).values({
        tenantId: tenant.tenantId, clientId: body.clientId, kind: 'deposit',
        amount: fromCents(amountCents), settledAmount: '0.00', note: body.note ?? null, createdBy: authUser.id,
      }).returning()
      const bankAccountId = body.method !== 'cash' ? await resolveAccountIdByCode(tx, tenant.tenantId, '1001') : null
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
        sourceType: 'pos_customer_deposit',
        sourceId: entry.id,
        memo: `Deposit akun pelanggan — ${body.note ?? 'deposit POS'}`,
        lines: [
          paymentDebitLine(body.method, amountCents, 'Deposit pelanggan', bankAccountId),
          { accountType: 'payable' as const, creditCents: amountCents, description: 'Deposit pelanggan (titipan)' },
        ],
      })
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_customer.deposit', module: 'procurement', recordId: entry.id,
        newValues: { clientId: body.clientId, amount: body.amount, method: body.method },
      }, auditMeta(c))
      return { entry }
    })
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const customerSettleSchema = z.object({
  clientId: z.string().uuid(),
  entryIds: z.array(z.string().uuid()).min(1).max(100),
  payments: z.array(z.object({
    method: z.enum(['cash', 'transfer', 'qris', 'card']),
    amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  })).min(1).max(8),
})

posSalesRouter.post('/customer-settle', validate(customerSettleSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof customerSettleSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      await loadClientOr404(tx, tenant.tenantId, body.clientId)
      const rows = await tx.execute(sql`
        select id, amount, settled_amount from customer_account_entries
        where tenant_id = ${tenant.tenantId} and client_id = ${body.clientId} and kind = 'charge'
          and id in ${body.entryIds}
        for update
      `)
      const found = rows as unknown as Array<{ id: string; amount: string; settled_amount: string }>
      if (found.length !== new Set(body.entryIds).size) throw new StockError(404, 'Tagihan tidak ditemukan untuk pelanggan ini')
      const remainingById = new Map(found.map((r) => [r.id, toCents(r.amount) - toCents(r.settled_amount)]))
      const totalRemaining = body.entryIds.reduce((a, id) => a + (remainingById.get(id) ?? 0n), 0n)
      const paymentsAlloc: RefundAlloc[] = body.payments.map((pay) => ({ method: pay.method as string, amountCents: toCents(pay.amount) }))
      const paySum = paymentsAlloc.reduce((a, pay) => a + pay.amountCents, 0n)
      if (paySum !== totalRemaining) {
        throw new StockError(400, `Jumlah pembayaran pelunasan (${fromCents(paySum)}) harus sama dengan sisa tagihan (${fromCents(totalRemaining)})`)
      }
      for (const id of body.entryIds) {
        const row = found.find((r) => r.id === id)!
        await tx.update(customerAccountEntries)
          .set({ settledAmount: String(row.amount) })
          .where(eq(customerAccountEntries.id, id))
      }
      const bankAccountId = paymentsAlloc.some((pay) => pay.method !== 'cash') ? await resolveAccountIdByCode(tx, tenant.tenantId, '1001') : null
      const { randomUUID } = await import('node:crypto')
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
        sourceType: 'pos_customer_settle',
        sourceId: randomUUID(),
        memo: `Pelunasan akun pelanggan (${body.entryIds.length} tagihan)`,
        lines: [
          ...paymentsAlloc.filter((pay) => pay.amountCents > 0n).map((pay) => paymentDebitLine(pay.method, pay.amountCents, 'Pelunasan pelanggan', bankAccountId)),
          { accountType: 'receivable' as const, creditCents: totalRemaining, description: 'Pelunasan piutang pelanggan' },
        ],
      })
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_customer.settle', module: 'procurement', recordId: body.clientId,
        newValues: { entryIds: body.entryIds, amount: fromCents(totalRemaining) },
      }, auditMeta(c))
      return { settled: fromCents(totalRemaining), entryIds: body.entryIds }
    })
    return c.json(result)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

posSalesRouter.get('/preparation', async (c) => {
  const tenant = c.get('tenant')
  const storeId = c.req.query('storeId')
  const rows = await db.select({
    id: posSales.id, saleNumber: posSales.saleNumber, total: posSales.total,
    kitchenStage: posSales.kitchenStage, nextCourse: posSales.nextCourse,
    tableId: posSales.tableId, tableName: posTables.name,
    storeId: posSales.storeId, createdAt: posSales.createdAt, note: posSales.note,
  }).from(posSales)
    .leftJoin(posTables, eq(posTables.id, posSales.tableId))
    .where(and(eq(posSales.tenantId, tenant.tenantId), eq(posSales.status, 'kitchen'), storeId ? eq(posSales.storeId, storeId) : sql`true`))
    .orderBy(asc(posSales.createdAt))
  const withLines = []
  for (const row of rows) {
    const lines = await db.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, row.id))
    withLines.push({ ...row, lines })
  }
  return c.json({ orders: withLines, total: withLines.length })
})


const sendReceiptSchema = z.object({ email: z.string().email().max(255) })

/** Kirim struk by email (ala Odoo Send by Email); tanpa SMTP → 503 jujur. */
posSalesRouter.post('/:id/send-receipt', validate(sendReceiptSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof sendReceiptSchema>(c, 'json')!
  if (!mailerConfigured()) return c.json({ error: 'SMTP belum dikonfigurasi di server (SMTP_HOST/MAIL_FROM)' }, 503)
  const [sale] = await db.select().from(posSales)
    .where(and(eq(posSales.id, id), eq(posSales.tenantId, tenant.tenantId))).limit(1)
  if (!sale) return c.json({ error: 'POS sale not found' }, 404)
  const lines = await db.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, id))
  const payments = await db.select().from(posSalePayments).where(eq(posSalePayments.posSaleId, id))
  const linesText = lines.map((l) => {
    const net = Number(l.unitPrice) * l.quantity - Number(l.discountAmount ?? 0)
    return `${l.itemName || 'Item'} x${l.quantity} = ${net.toFixed(2)}${l.note ? ` (${l.note})` : ''}`
  }).join('\n')
  const text = [
    `Struk Penjualan ${sale.saleNumber}`,
    sale.note ? `Catatan: ${sale.note}` : '',
    '',
    linesText,
    '',
    `Total: ${sale.total}`,
    payments.filter((p) => Number(p.amount) > 0).map((p) => `${p.method}: ${p.amount}`).join('\n'),
  ].filter(Boolean).join('\n')
  try {
    const sent = await sendMail({ to: body.email, subject: `Struk ${sale.saleNumber}`, text })
    return c.json({ sent: true, messageId: sent.messageId })
  } catch (e) {
    return c.json({ error: `Gagal mengirim email: ${(e as Error).message}` }, 502)
  }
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

// ── Order dapur (kitchen): dibuat dari register, dibayar belakangan ──
export type KitchenLineInput = {
  catalogItemId: string
  quantity: number
  discountPct?: number
  unitPriceOverride?: string | null
  note?: string
  serialNumbers?: string[]
  course?: number
}
export type PricedKitchenLine = {
  catalogItemId: string; itemName: string; quantity: number
  unitPrice: string; unitCost: string; discountPct: number; discountCents: bigint; netCents: bigint
  note: string; serialNumbers: string[]; course: number; isTrackInventory: boolean
}

export async function priceKitchenLines(
  tx: Tx, tenantId: string, items: KitchenLineInput[], pricelistId: string | null,
): Promise<PricedKitchenLine[]> {
  const prices = new Map<string, string>()
  if (pricelistId) {
    const rows = await tx.select().from(posPricelistItems)
      .where(and(eq(posPricelistItems.pricelistId, pricelistId), eq(posPricelistItems.tenantId, tenantId)))
    for (const r of rows) prices.set(r.catalogItemId, String(r.price))
  }
  const lines: PricedKitchenLine[] = []
  for (const item of items) {
    const [row] = await tx.select().from(catalogItems)
      .where(and(eq(catalogItems.id, item.catalogItemId), eq(catalogItems.tenantId, tenantId))).limit(1)
    if (!row) throw new StockError(404, 'Catalog item not found')
    const base = prices.get(item.catalogItemId) ?? String(row.price)
    let eff = base
    if (item.unitPriceOverride) {
      const oc = toCents(item.unitPriceOverride)
      if (oc <= 0n || oc > toCents(base)) throw new StockError(400, 'Harga override harus > 0 dan tidak melebihi harga dasar')
      eff = fromCents(oc)
    }
    const gross = lineAmountCents(item.quantity, eff)
    const discountCents = (item.discountPct ?? 0) > 0 ? divRoundHalfUp(gross * BigInt(item.discountPct ?? 0), 100n) : 0n
    lines.push({
      catalogItemId: item.catalogItemId, itemName: String(row.name ?? ''), quantity: item.quantity,
      unitPrice: eff, unitCost: String(row.costPrice), discountPct: item.discountPct ?? 0,
      discountCents, netCents: gross - discountCents,
      note: item.note ?? '', serialNumbers: item.serialNumbers ?? [], course: Math.max(1, item.course ?? 1),
      isTrackInventory: Boolean(row.isTrackInventory),
    })
  }
  return lines
}

export function computeKitchenTotals(netCentsSum: bigint, orderDiscountPct: number, taxRate: string | null) {
  const orderDiscountCents = orderDiscountPct > 0 ? divRoundHalfUp(netCentsSum * BigInt(orderDiscountPct), 100n) : 0n
  const taxable = netCentsSum - orderDiscountCents
  const taxCents = taxRate !== null ? divRoundHalfUp(taxable * toCents(taxRate), 10000n) : 0n
  return { orderDiscountCents, taxableCents: taxable, taxCents, grandCents: taxable + taxCents }
}

export async function createKitchenSaleInternal(
  tx: Tx, tenantId: string, userId: string | null,
  opts: {
    items: KitchenLineInput[]; clientId?: string | null; tableId?: string | null
    pricelistId?: string | null; orderDiscountPct?: number; note?: string
    sessionId: string; storeId?: string | null
  },
) {
  const posCfg = await ensurePosConfig(tx, tenantId)
  const [sessionRow] = await tx.select().from(posSessions)
    .where(and(eq(posSessions.id, opts.sessionId), eq(posSessions.tenantId, tenantId))).limit(1)
  if (!sessionRow) throw new StockError(404, 'POS session not found')
  const soldByUserId = userId ?? sessionRow.openedBy
  let resolvedPricelistId: string | null = opts.pricelistId ?? null
  if (!resolvedPricelistId && opts.clientId) {
    const [clientRow] = await tx.select({ defaultPricelistId: clients.defaultPricelistId }).from(clients)
      .where(and(eq(clients.id, opts.clientId), eq(clients.tenantId, tenantId))).limit(1)
    resolvedPricelistId = clientRow?.defaultPricelistId ?? null
  }
  if (resolvedPricelistId) {
    const [pl] = await tx.select().from(posPricelists)
      .where(and(eq(posPricelists.id, resolvedPricelistId), eq(posPricelists.tenantId, tenantId), eq(posPricelists.isActive, true))).limit(1)
    if (!pl) throw new StockError(404, 'Pricelist tidak ditemukan di tenant ini')
  }
  const orderDiscountPct = opts.orderDiscountPct ?? 0
  if (orderDiscountPct > 0 && !posCfg.globalDiscountEnabled) {
    throw new StockError(400, 'Diskon global tidak aktif di pengaturan POS')
  }
  const priced = await priceKitchenLines(tx, tenantId, opts.items, resolvedPricelistId)
  const revenueCents = priced.reduce((a, l) => a + l.netCents, 0n)
  const effectiveTaxRate = posCfg.taxEnabled ? await resolveEffectiveTaxRate(tx, tenantId, posCfg) : null
  const totals = computeKitchenTotals(revenueCents, orderDiscountPct, effectiveTaxRate)

  const saleNumber = await nextDocumentNumber(tx, tenantId, 'pos_sale', new Date())
  const [sale] = await tx.insert(posSales).values({
    tenantId,
    saleNumber,
    clientId: opts.clientId ?? null,
    sessionId: opts.sessionId,
    soldBy: soldByUserId,
    paymentMethod: 'kitchen',
    note: opts.note ?? '',
    tableId: opts.tableId ?? null,
    storeId: opts.storeId ?? posCfg.storeId ?? sessionRow.storeId ?? null,
    total: fromCents(totals.grandCents),
    taxAmount: fromCents(totals.taxCents),
    taxRate: effectiveTaxRate,
    orderDiscountPct,
    orderDiscountAmount: fromCents(totals.orderDiscountCents),
    pricelistId: resolvedPricelistId,
    status: 'kitchen',
    kitchenStage: 'to_prepare',
    nextCourse: 1,
  }).returning()

  for (const line of priced) {
    await tx.insert(posSaleLines).values({
      tenantId,
      posSaleId: sale.id,
      catalogItemId: line.catalogItemId,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      unitCost: line.unitCost,
      itemName: line.itemName,
      discountPct: line.discountPct,
      discountAmount: fromCents(line.discountCents),
      note: line.note,
      serialNumbers: line.serialNumbers,
      course: line.course,
    })
  }
  return { sale, priced, totals }
}

const kitchenLineSchema = z.object({
  catalogItemId: z.string().uuid(),
  quantity: z.number().int().positive(),
  discountPct: z.number().int().min(0).max(100).optional(),
  unitPriceOverride: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  note: z.string().max(500).optional(),
  serialNumbers: z.array(z.string().min(1).max(100)).max(1000).optional(),
  course: z.number().int().min(1).max(20).optional(),
})
const kitchenCreateSchema = z.object({
  items: z.array(kitchenLineSchema).min(1),
  clientId: z.string().uuid().nullable().optional(),
  tableId: z.string().uuid().nullable().optional(),
  pricelistId: z.string().uuid().nullable().optional(),
  orderDiscountPct: z.number().int().min(0).max(100).optional(),
  note: z.string().max(500).optional(),
  sessionId: z.string().uuid().nullable().optional(),
})

posSalesRouter.post('/kitchen', validate(kitchenCreateSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof kitchenCreateSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      const posCfg = await ensurePosConfig(tx, tenant.tenantId)
      if (body.tableId) {
        if (!posCfg.enableFloorPlan) throw new StockError(400, 'Floor plan tidak aktif di pengaturan POS')
        const [table] = await tx.select().from(posTables)
          .where(and(eq(posTables.id, body.tableId), eq(posTables.tenantId, tenant.tenantId), eq(posTables.isActive, true))).limit(1)
        if (!table) throw new StockError(404, 'Meja tidak ditemukan di tenant ini')
      }
      if (body.clientId) {
        const [client] = await tx.select().from(clients)
          .where(and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt))).limit(1)
        if (!client) throw new StockError(404, 'Client not found in this tenant')
      }
      let sessionId: string
      let sessionStoreId: string | null = null
      if (body.sessionId) {
        const [sRow] = await tx.select().from(posSessions)
          .where(and(eq(posSessions.id, body.sessionId), eq(posSessions.tenantId, tenant.tenantId))).limit(1)
        if (!sRow) throw new StockError(404, 'POS session not found')
        if (sRow.state !== 'opened') throw new StockError(409, `Sesi berstatus ${sRow.state}`)
        sessionId = sRow.id; sessionStoreId = sRow.storeId ?? null
      } else {
        const [sRow] = await tx.select().from(posSessions)
          .where(and(eq(posSessions.tenantId, tenant.tenantId), eq(posSessions.state, 'opened'))).limit(1)
        if (!sRow) throw new StockError(409, 'Tidak ada sesi POS yang opened — buka sesi terlebih dahulu')
        sessionId = sRow.id; sessionStoreId = sRow.storeId ?? null
      }
      const { sale } = await createKitchenSaleInternal(tx, tenant.tenantId, authUser.id, {
        items: body.items, clientId: body.clientId ?? null, tableId: body.tableId ?? null,
        pricelistId: body.pricelistId ?? null, orderDiscountPct: body.orderDiscountPct ?? 0,
        note: body.note, sessionId, storeId: posCfg.storeId ?? sessionStoreId,
      })
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_sale.kitchen_create', module: 'procurement', recordId: sale.id,
        newValues: { saleNumber: sale.saleNumber, total: sale.total },
      }, auditMeta(c))
      const lines = await tx.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, sale.id))
      return { posSale: sale, lines }
    })
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const payKitchenSchema = z.object({
  payments: z.array(z.object({
    method: z.enum(paymentMethods),
    amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
    giftcardCode: z.string().max(50).optional(),
  })).min(1).max(8),
  tipAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
})

/** Bayar order dapur: potong stok (serial/lot), jurnal, status posted. */
posSalesRouter.post('/:id/pay', validate(payKitchenSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof payKitchenSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, sale_number, status, total, tax_amount, client_id, session_id from pos_sales
        where id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const sale = (rows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; sale_number: string; status: string; total: string; tax_amount: string; client_id: string | null; session_id: string | null }
        | undefined
      if (!sale) throw new StockError(404, 'POS sale not found')
      if (sale.status !== 'kitchen') throw new StockError(409, `Penjualan berstatus ${sale.status} tidak dapat dibayar dari dapur`)

      const posCfg = await ensurePosConfig(tx, tenant.tenantId)
      const tipCents = body.tipAmount ? toCents(body.tipAmount) : 0n
      if (tipCents > 0n && !posCfg.enableTips) throw new StockError(400, 'Tip tidak aktif di pengaturan POS')
      const saleTotalCents = toCents(sale.total)
      const grandDue = saleTotalCents + tipCents
      const paymentsAlloc: RefundAlloc[] = body.payments.map((pay) => ({ method: pay.method as string, amountCents: toCents(pay.amount) }))
      const paySum = paymentsAlloc.reduce((a, pay) => a + pay.amountCents, 0n)
      if (paySum !== grandDue) {
        throw new StockError(400, `Jumlah pembayaran (${fromCents(paySum)}) harus sama dengan total (${fromCents(grandDue)})`)
      }
      const accountCents = paymentsAlloc.filter((p) => p.method === 'account').reduce((a, p) => a + p.amountCents, 0n)
      if (accountCents > 0n && !sale.client_id) throw new StockError(400, 'Pembayaran akun membutuhkan pelanggan pada order')

      const lines = await tx.select().from(posSaleLines)
        .where(and(eq(posSaleLines.posSaleId, id), eq(posSaleLines.tenantId, tenant.tenantId)))
      let cogsCents = 0n
      for (const line of lines) {
        const [item] = await tx.select().from(catalogItems)
          .where(and(eq(catalogItems.id, line.catalogItemId), eq(catalogItems.tenantId, tenant.tenantId))).limit(1)
        if (!item) throw new StockError(404, 'Catalog item not found')
        if (item.isTrackInventory) cogsCents += lineAmountCents(line.quantity, String(line.unitCost))
        await applyStockMovement(tx, tenant.tenantId, {
          itemId: line.catalogItemId,
          delta: -line.quantity,
          locationId: line.locationId ?? undefined,
          movementType: 'out_pos',
          performedBy: authUser.id,
          notes: `POS checkout (order dapur ${sale.sale_number})`,
        })
        const serials = (line.serialNumbers as string[] | null) ?? []
        if (item.trackSerial) {
          if (serials.length > 0 && serials.length !== line.quantity) {
            throw new StockError(400, `Nomor seri untuk ${line.itemName} belum lengkap`)
          }
          const allocs = await consumeSerialLots(tx, tenant.tenantId, line.catalogItemId, serials)
          await tx.update(posSaleLines).set({ lotAllocations: allocs }).where(eq(posSaleLines.id, line.id))
        } else if (item.isTrackInventory) {
          const allocs = await consumeFifoLots(tx, tenant.tenantId, line.catalogItemId, line.quantity, line.locationId)
          await tx.update(posSaleLines).set({ lotAllocations: allocs }).where(eq(posSaleLines.id, line.id))
        }
      }

      // Giftcard dipotong; akun dicatat sebagai charge.
      let gi = 0
      for (const pay of body.payments) {
        if (pay.method !== 'giftcard') { gi++; continue }
        if (!pay.giftcardCode) throw new StockError(400, 'Kode kartu hadiah wajib diisi')
        const card = await resolveGiftcardForUpdate(tx, tenant.tenantId, pay.giftcardCode)
        const amt = paymentsAlloc[gi].amountCents
        if (toCents(card.balance) < amt) throw new StockError(400, 'Saldo kartu hadiah tidak mencukupi')
        await tx.update(posGiftcards).set({ balance: fromCents(toCents(card.balance) - amt), updatedAt: new Date() }).where(eq(posGiftcards.id, card.id))
        paymentsAlloc[gi].giftcardId = card.id
        gi++
      }
      for (const alloc of paymentsAlloc) {
        await tx.insert(posSalePayments).values({
          tenantId: tenant.tenantId, posSaleId: sale.id, method: alloc.method,
          amount: fromCents(alloc.amountCents), giftcardId: alloc.giftcardId ?? null,
        })
      }
      if (accountCents > 0n && sale.client_id) {
        await tx.insert(customerAccountEntries).values({
          tenantId: tenant.tenantId, clientId: sale.client_id, kind: 'charge',
          amount: fromCents(accountCents), settledAmount: '0.00', saleId: sale.id, createdBy: authUser.id,
        })
      }

      const taxCents = toCents(sale.tax_amount ?? '0.00')
      const netCents = saleTotalCents - taxCents
      if (grandDue > 0n) {
        const cogsAccountId = cogsCents > 0n ? await resolveCogsAccountId(tx, tenant.tenantId) : null
        const bankAccountId = paymentsAlloc.some((pay) => pay.method !== 'cash' && pay.method !== 'account' && pay.method !== 'giftcard')
          ? await resolveAccountIdByCode(tx, tenant.tenantId, '1001') : null
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
          sourceType: 'pos_sale',
          sourceId: sale.id,
          sourceNumber: sale.sale_number,
          memo: `Penjualan POS ${sale.sale_number} (order dapur dibayar)`,
          lines: [
            ...paymentsAlloc.filter((pay) => pay.amountCents > 0n).map((pay) => paymentDebitLine(pay.method, pay.amountCents, `POS ${sale.sale_number} · ${pay.method === 'cash' ? 'tunai' : pay.method}`, bankAccountId)),
            ...(netCents + tipCents > 0n ? [{ accountType: 'revenue' as const, creditCents: netCents + tipCents, description: `POS ${sale.sale_number}` }] : []),
            ...(taxCents > 0n ? [{ accountType: 'tax_payable' as const, creditCents: taxCents, description: `PPN POS ${sale.sale_number}` }] : []),
            ...(cogsCents > 0n
              ? [
                  { accountId: cogsAccountId as string, debitCents: cogsCents, description: `HPP POS ${sale.sale_number}` },
                  { accountType: 'inventory' as const, creditCents: cogsCents, description: `HPP POS ${sale.sale_number}` },
                ]
              : []),
          ],
        })
      }

      // Poin loyalitas diperoleh dari neto (sebelum tip).
      let loyaltyEarned = 0
      if (posCfg.loyaltyEnabled && sale.client_id) {
        const earnUnit = toCents(String(posCfg.loyaltyEarnAmount))
        if (earnUnit > 0n) {
          loyaltyEarned = Number(netCents / earnUnit)
          if (loyaltyEarned > 0) {
            await tx.insert(loyaltyEntries).values({
              tenantId: tenant.tenantId, clientId: sale.client_id, kind: 'earn', points: loyaltyEarned, saleId: sale.id,
            })
          }
        }
      }

      const [updated] = await tx.update(posSales).set({
        status: 'posted',
        kitchenStage: '',
        total: fromCents(grandDue),
        tipAmount: fromCents(tipCents + toCents('0.00')),
      }).where(eq(posSales.id, sale.id)).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_sale.pay_kitchen', module: 'procurement', recordId: sale.id,
        oldValues: { status: 'kitchen' },
        newValues: { status: 'posted', grandTotal: fromCents(grandDue), tip: fromCents(tipCents), loyaltyEarned },
      }, auditMeta(c))
      return { posSale: { ...updated, loyaltyPointsEarned: loyaltyEarned } }
    })
    return c.json(result)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

// ── Preparation display & operasi order dapur ──
async function loadKitchenSale(tx: Tx, tenantId: string, id: string) {
  const rows = await tx.execute(sql`
    select id, sale_number, status, total, tax_amount, tax_rate, order_discount_pct,
           kitchen_stage, next_course, table_id, client_id, session_id, store_id, pricelist_id, order_discount_pct
    from pos_sales where id = ${id} and tenant_id = ${tenantId}
    for update
  `)
  const sale = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, any> | undefined
  if (!sale) throw new StockError(404, 'POS sale not found')
  if (sale.status !== 'kitchen') throw new StockError(409, `Penjualan berstatus ${sale.status} bukan order dapur`)
  return sale
}

async function recomputeKitchenTotals(tx: Tx, saleId: string, orderDiscountPct: number, taxRate: string | null) {
  const lines = await tx.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, saleId))
  const revenue = lines.reduce((a, l) => a + (lineAmountCents(l.quantity, String(l.unitPrice)) - toCents(String(l.discountAmount ?? '0.00'))), 0n)
  const totals = computeKitchenTotals(revenue, orderDiscountPct, taxRate)
  await tx.update(posSales).set({
    total: fromCents(totals.grandCents),
    taxAmount: fromCents(totals.taxCents),
    taxRate,
    orderDiscountAmount: fromCents(totals.orderDiscountCents),
  }).where(eq(posSales.id, saleId))
  return totals
}

const preparationStageSchema = z.object({ stage: z.enum(['to_prepare', 'ready', 'completed']) })
posSalesRouter.post('/:id/preparation', validate(preparationStageSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof preparationStageSchema>(c, 'json')!
  const allowed: Record<string, string[]> = {
    to_prepare: ['ready'],
    ready: ['completed', 'to_prepare'],
    completed: ['ready'],
  }
  try {
    const updated = await db.transaction(async (tx) => {
      const sale = await loadKitchenSale(tx, tenant.tenantId, id)
      const current = String(sale.kitchen_stage || 'to_prepare')
      if (!(allowed[current] ?? []).includes(body.stage)) {
        throw new StockError(409, `Transisi tahap ${current} ke ${body.stage} tidak valid`)
      }
      const [out] = await tx.update(posSales).set({ kitchenStage: body.stage }).where(eq(posSales.id, id)).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_sale.preparation_stage', module: 'procurement', recordId: id,
        oldValues: { stage: current }, newValues: { stage: body.stage },
      }, auditMeta(c))
      return out
    })
    return c.json({ posSale: updated })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

posSalesRouter.post('/:id/fire-course', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  try {
    const updated = await db.transaction(async (tx) => {
      const sale = await loadKitchenSale(tx, tenant.tenantId, id)
      const lines = await tx.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, id))
      const maxCourse = lines.reduce((a, l) => Math.max(a, l.course), 1)
      const next = Number(sale.next_course ?? 1)
      if (next >= maxCourse) throw new StockError(409, 'Semua course sudah dikirim')
      const [out] = await tx.update(posSales).set({ nextCourse: next + 1 }).where(eq(posSales.id, id)).returning()
      return out
    })
    return c.json({ posSale: updated })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const transferTableSchema = z.object({ tableId: z.string().uuid().nullable() })
posSalesRouter.patch('/:id/table', validate(transferTableSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof transferTableSchema>(c, 'json')!
  try {
    const updated = await db.transaction(async (tx) => {
      const sale = await loadKitchenSale(tx, tenant.tenantId, id)
      void sale
      if (body.tableId) {
        const posCfg = await ensurePosConfig(tx, tenant.tenantId)
        if (!posCfg.enableFloorPlan) throw new StockError(400, 'Floor plan tidak aktif di pengaturan POS')
        const [table] = await tx.select().from(posTables)
          .where(and(eq(posTables.id, body.tableId), eq(posTables.tenantId, tenant.tenantId), eq(posTables.isActive, true))).limit(1)
        if (!table) throw new StockError(404, 'Meja tidak ditemukan di tenant ini')
      }
      const [out] = await tx.update(posSales).set({ tableId: body.tableId }).where(eq(posSales.id, id)).returning()
      return out
    })
    return c.json({ posSale: updated })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const splitSchema = z.object({
  splits: z.array(z.object({
    lines: z.array(z.object({
      lineId: z.string().uuid(),
      quantity: z.number().int().positive(),
      serialNumbers: z.array(z.string().min(1).max(100)).optional(),
    })).min(1),
  })).min(1).max(10),
})

posSalesRouter.post('/:id/split', validate(splitSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof splitSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      const source = await loadKitchenSale(tx, tenant.tenantId, id)
      const created: Array<Record<string, unknown>> = []
      for (const split of body.splits) {
        const items: KitchenLineInput[] = []
        for (const part of split.lines) {
          const [line] = await tx.select().from(posSaleLines).where(eq(posSaleLines.id, part.lineId)).limit(1)
          if (!line || line.posSaleId !== id) throw new StockError(404, 'Baris penjualan tidak ditemukan')
          if (part.quantity > line.quantity) throw new StockError(400, 'Qty split melebihi kuantitas baris')
          const lineSerials = (line.serialNumbers as string[] | null) ?? []
          let serials: string[] = []
          if (lineSerials.length > 0) {
            serials = part.serialNumbers ?? lineSerials.slice(0, part.quantity)
            if (serials.length !== part.quantity) throw new StockError(400, 'Nomor seri split harus sejumlah kuantitas split')
            for (const sn of serials) if (!lineSerials.includes(sn)) throw new StockError(400, `Nomor seri ${sn} bukan milik baris ini`)
          }
          items.push({
            catalogItemId: line.catalogItemId, quantity: part.quantity,
            discountPct: line.discountPct, unitPriceOverride: String(line.unitPrice), note: line.note,
            serialNumbers: serials, course: line.course,
          })
        }
        const { sale: sub } = await createKitchenSaleInternal(tx, tenant.tenantId, authUser.id, {
          items,
          clientId: source.client_id ?? null,
          tableId: source.table_id ?? null,
          pricelistId: source.pricelist_id ?? null,
          orderDiscountPct: Number(source.order_discount_pct ?? 0),
          note: String(source.note ?? ''),
          sessionId: String(source.session_id),
          storeId: source.store_id ?? null,
        })
        // Kurangi baris sumber sesuai yang dipindah.
        for (const part of split.lines) {
          const [line] = await tx.select().from(posSaleLines).where(eq(posSaleLines.id, part.lineId)).limit(1)
          const remainingSerials = ((line!.serialNumbers as string[] | null) ?? []).filter((sn) => {
            const moved = items.find((i) => i.catalogItemId === line!.catalogItemId)?.serialNumbers ?? []
            return !moved.includes(sn)
          })
          if (line!.quantity - part.quantity <= 0) {
            await tx.delete(posSaleLines).where(eq(posSaleLines.id, part.lineId))
          } else {
            await tx.update(posSaleLines).set({
              quantity: line!.quantity - part.quantity,
              serialNumbers: remainingSerials,
            }).where(eq(posSaleLines.id, part.lineId))
          }
        }
        await recomputeKitchenTotals(tx, sub.id, Number(source.order_discount_pct ?? 0), source.tax_rate != null ? String(source.tax_rate) : null)
        created.push({ id: sub.id, saleNumber: sub.saleNumber })
      }
      const remainingLines = await tx.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, id))
      if (remainingLines.length === 0) {
        await tx.update(posSales).set({ status: 'cancelled', kitchenStage: '' }).where(eq(posSales.id, id))
      } else {
        await recomputeKitchenTotals(tx, id, Number(source.order_discount_pct ?? 0), source.tax_rate != null ? String(source.tax_rate) : null)
      }
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_sale.split', module: 'procurement', recordId: id,
        newValues: { created: created.map((x) => x.id) },
      }, auditMeta(c))
      return { created }
    })
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const mergeSchema = z.object({ otherId: z.string().uuid() })
posSalesRouter.post('/:id/merge', validate(mergeSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof mergeSchema>(c, 'json')!
  if (body.otherId === id) return c.json({ error: 'Order tidak dapat digabung dengan dirinya sendiri' }, 400)
  try {
    const result = await db.transaction(async (tx) => {
      const target = await loadKitchenSale(tx, tenant.tenantId, id)
      const other = await loadKitchenSale(tx, tenant.tenantId, body.otherId)
      const targetLines = await tx.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, id))
      const otherLines = await tx.select().from(posSaleLines).where(eq(posSaleLines.posSaleId, body.otherId))
      for (const line of otherLines) {
        const match = targetLines.find((t) =>
          t.catalogItemId === line.catalogItemId && String(t.unitPrice) === String(line.unitPrice) &&
          t.discountPct === line.discountPct && t.note === line.note && t.course === line.course &&
          (((t.serialNumbers as string[] | null) ?? []).length === 0) && (((line.serialNumbers as string[] | null) ?? []).length === 0))
        if (match) {
          await tx.update(posSaleLines).set({ quantity: match.quantity + line.quantity }).where(eq(posSaleLines.id, match.id))
          match.quantity += line.quantity
        } else {
          await tx.insert(posSaleLines).values({
            tenantId: tenant.tenantId, posSaleId: id, catalogItemId: line.catalogItemId,
            quantity: line.quantity, unitPrice: line.unitPrice, unitCost: line.unitCost,
            itemName: line.itemName, discountPct: line.discountPct, discountAmount: line.discountAmount,
            note: line.note, serialNumbers: line.serialNumbers, course: line.course,
          })
        }
      }
      await tx.update(posSales).set({ status: 'cancelled', kitchenStage: '' }).where(eq(posSales.id, body.otherId))
      await recomputeKitchenTotals(tx, id, Number(target.order_discount_pct ?? 0), target.tax_rate != null ? String(target.tax_rate) : null)
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_sale.merge', module: 'procurement', recordId: id,
        newValues: { mergedFrom: body.otherId },
      }, auditMeta(c))
      const [updated] = await tx.select().from(posSales).where(eq(posSales.id, id)).limit(1)
      return { posSale: updated }
    })
    return c.json(result)
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const refundPaymentsSchema = z.array(z.object({
  method: z.enum(paymentMethods),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  giftcardCode: z.string().max(50).optional(),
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
  tax_amount: string; refunded_amount: string; refunded_tax_amount: string; order_discount_amount: string; client_id: string | null; tip_amount: string
}

/** Neto efektif satu baris sesudah alokasi diskon global prorata. */
function effectiveLineNetCents(line: typeof posSaleLines.$inferSelect, orderDiscountCents: bigint, revenueBeforeOrderDiscCents: bigint): bigint {
  const raw = lineAmountCents(line.quantity, String(line.unitPrice)) - toCents(String(line.discountAmount ?? '0.00'))
  if (orderDiscountCents <= 0n || revenueBeforeOrderDiscCents <= 0n) return raw
  return raw - divRoundHalfUp(orderDiscountCents * raw, revenueBeforeOrderDiscCents)
}
type RefundAlloc = { method: string; amountCents: bigint; giftcardId?: string | null }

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
  const saleNetCents = saleTotalCents - saleTaxCents - toCents(sale.tip_amount ?? '0.00')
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
    const hasNonCash = paymentsAlloc.some((pay) => pay.method !== 'cash' && pay.method !== 'account' && pay.method !== 'giftcard')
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
        ...paymentsAlloc.filter((pay) => pay.amountCents > 0n).map((pay) => paymentCreditLine(pay.method, pay.amountCents, `Refund POS ${sale.sale_number} · ${pay.method === 'cash' ? 'tunai' : pay.method}`, bankAccountId)),
        ...(cogsReversedCents > 0n
          ? [
              { accountType: 'inventory' as const, debitCents: cogsReversedCents, description: `Refund HPP POS ${sale.sale_number}` },
              { accountId: cogsAccountId as string, creditCents: cogsReversedCents, description: `Refund HPP POS ${sale.sale_number}` },
            ]
          : []),
      ],
    })
  }

  // Efek samping metode khusus: giftcard dipulihkan, akun melunasi utang.
  for (const alloc of paymentsAlloc) {
    if (alloc.amountCents <= 0n) continue
    if (alloc.method === 'giftcard' && alloc.giftcardId) {
      await tx.execute(sql`update pos_giftcards set balance = balance + ${fromCents(alloc.amountCents)}::numeric, updated_at = now() where id = ${alloc.giftcardId} and tenant_id = ${tenantId}`)
    }
    if (alloc.method === 'account' && sale.client_id) {
      await applyAccountCredit(tx, tenantId, sale.client_id, alloc.amountCents, sale.id, authUserId, `Refund POS ${sale.sale_number}`)
    }
  }

  // Catat pembayaran refund sebagai baris negatif (closing kas ikut).
  for (const alloc of paymentsAlloc) {
    if (alloc.amountCents <= 0n) continue
    await tx.insert(posSalePayments).values({
      tenantId,
      posSaleId: sale.id,
      method: alloc.method,
      amount: fromCents(-alloc.amountCents),
      giftcardId: alloc.giftcardId ?? null,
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
    select id, sale_number, status, total, payment_method, tax_amount, refunded_amount, refunded_tax_amount, order_discount_amount, client_id, tip_amount from pos_sales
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
    return { method: orig.method, amountCents, giftcardId: orig.giftcardId ?? null }
  }).filter((a) => a.amountCents > 0n)
}

async function originalPayments(tx: Tx, tenantId: string, sale: RefundSaleRow): Promise<RefundAlloc[]> {
  const payments = await tx.select().from(posSalePayments)
    .where(and(eq(posSalePayments.posSaleId, sale.id), eq(posSalePayments.tenantId, tenantId)))
  const positives = payments.filter((pay) => toCents(pay.amount) > 0n)
  if (positives.length > 0) return positives.map((pay) => ({ method: pay.method, amountCents: toCents(pay.amount), giftcardId: pay.giftcardId ?? null }))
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
        paymentsAlloc = []
        for (const pay of body.payments) {
          let giftcardId: string | null = null
          if (pay.method === 'giftcard') {
            if (!pay.giftcardCode) throw new StockError(400, 'Kode kartu hadiah wajib diisi untuk refund giftcard')
            const card = await resolveGiftcardForUpdate(tx, tenant.tenantId, pay.giftcardCode)
            giftcardId = card.id
          }
          paymentsAlloc.push({ method: pay.method as string, amountCents: toCents(pay.amount), giftcardId })
        }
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
