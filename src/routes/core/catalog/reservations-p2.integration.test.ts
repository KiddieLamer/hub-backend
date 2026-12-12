/**
 * Regression test integrasi P2-catalog: saldo per lokasi, reservasi stok,
 * checkout POS berkonsumsi reservasi, dan jurnal pembelian dari GR.
 * Membutuhkan DATABASE_URL (dimuat dari .env lokal bila belum ada);
 * bila tidak ada, suite di-skip. Data scratch dibersihkan di afterAll.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

(() => {
  const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim())
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
})()

const hasDb = Boolean(process.env.DATABASE_URL && process.env.JWT_SECRET)

describe.skipIf(!hasDb)('P2-catalog locations & reservations integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let otherTenantId: string
  let userId: string
  let itemId: string
  let locA = ''
  let locB = ''
  let otherLocId = ''
  let reservationLocId = ''
  let reservationAnyId = ''
  let posReservationId = ''

  async function req(method: string, path: string, body?: unknown, tenant = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tenant }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  async function stockOf(id: string): Promise<number> {
    const { eq } = await import('drizzle-orm')
    const row = await db.query.catalogItems.findFirst({ where: eq(schema.catalogItems.id, id), columns: { stockQuantity: true } })
    return row.stockQuantity
  }

  beforeAll(async () => {
    const dbMod = await import('../../../db')
    const schemaMod = await import('../../../db/schema')
    const envMod = await import('../../../config/env')
    const appMod = await import('../../../app')
    const { SignJWT } = await import('jose')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P2 Catalog Test', slug: `p2cat-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P2 Catalog Other', slug: `p2cat-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    const [user] = await db
      .insert(schema.users)
      .values({ email: `p2cat-${stamp}@test.local`, passwordHash: 'x', fullName: 'P2 Catalog Tester', platformRole: 'hub-admin', status: 'active' })
      .returning()
    userId = user.id

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const locARes = await req('POST', '/api/catalog/locations', { name: 'Gudang A Uji', address: 'Jl. Uji A 1' })
    expect(locARes.status).toBe(201)
    locA = locARes.json.location.id
    const locBRes = await req('POST', '/api/catalog/locations', { name: 'Gudang B Uji', address: 'Jl. Uji B 2' })
    locB = locBRes.json.location.id
    const otherLocRes = await req('POST', '/api/catalog/locations', { name: 'Gudang Tenant Lain', address: 'Jl. Lain 1' }, otherTenantId)
    expect(otherLocRes.status).toBe(201)
    otherLocId = otherLocRes.json.location.id

    const itemRes = await req('POST', '/api/catalog/items', {
      itemCode: 'SKU-P2CAT-1', name: 'Item P2', type: 'item', price: 2000, costPrice: 1000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 5,
    })
    expect(itemRes.status).toBe(201)
    itemId = itemRes.json.item.id
    const ses = await req('POST', '/api/pos-sessions', { openingCash: '0.00' })
    expect(ses.status).toBe(201)
    expect((await req('POST', `/api/pos-sessions/${ses.json.session.id}/open`)).status).toBe(200)
  }, 30000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.stockMovements).where(eq(schema.stockMovements.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.stockReservations).where(eq(schema.stockReservations.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.journalEntries).where(eq(schema.journalEntries.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.goodsReceipts).where(eq(schema.goodsReceipts.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.purchaseOrders).where(eq(schema.purchaseOrders.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.itemLocationBalances).where(eq(schema.itemLocationBalances.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.catalogItems).where(eq(schema.catalogItems.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.vendors).where(eq(schema.vendors.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.catalogLocations).where(eq(schema.catalogLocations.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('saldo per lokasi: adjust bertanda mengalokasikan ke lokasi, sisa tak teralokasi terbaca', async () => {
    const inA = await req('POST', '/api/stock-movements/adjust', { itemId, quantity: 10, type: 'in', locationId: locA })
    expect(inA.status).toBe(200)
    const inB = await req('POST', '/api/stock-movements/adjust', { itemId, quantity: 5, type: 'in', locationId: locB })
    expect(inB.status).toBe(200)
    expect(await stockOf(itemId)).toBe(20)

    const locs = await req('GET', `/api/catalog/items/${itemId}/stock-locations`)
    expect(locs.status).toBe(200)
    expect(locs.json.stockQuantity).toBe(20)
    expect(locs.json.unallocatedQuantity).toBe(5)
    const balA = locs.json.balances.find((b: any) => b.locationId === locA)
    expect(balA.quantity).toBe(10)

    const foreign = await req('POST', '/api/stock-movements/adjust', { itemId, quantity: 1, type: 'in', locationId: otherLocId })
    expect(foreign.status).toBe(404)
  }, 30000)

  it('reservasi: batas per lokasi dan total, availabilitas konsisten', async () => {
    const r1 = await req('POST', '/api/catalog/reservations', { itemId, quantity: 8, locationId: locA, referenceType: 'booking' })
    expect(r1.status).toBe(201)
    reservationLocId = r1.json.reservation.id

    const avail = await req('GET', `/api/catalog/reservations/availability?itemId=${itemId}&locationId=${locA}`)
    expect(avail.json.availableQuantity).toBe(12)
    expect(avail.json.location.availableQuantity).toBe(2)

    const tooMuchLoc = await req('POST', '/api/catalog/reservations', { itemId, quantity: 3, locationId: locA })
    expect(tooMuchLoc.status).toBe(400)

    const r2 = await req('POST', '/api/catalog/reservations', { itemId, quantity: 3, referenceType: 'manual' })
    expect(r2.status).toBe(201)
    reservationAnyId = r2.json.reservation.id

    const tooMuchTotal = await req('POST', '/api/catalog/reservations', { itemId, quantity: 10 })
    expect(tooMuchTotal.status).toBe(400)
  }, 30000)

  it('mutasi keluar tidak menjebol reservasi; consume mengurangi stok dan lokasi', async () => {
    // Stok 20, reservasi aktif 11 → keluar 10 akan menyisakan 10 < 11: ditolak.
    const blocked = await req('POST', '/api/stock-movements/adjust', { itemId, quantity: 10, type: 'out' })
    expect(blocked.status).toBe(400)
    expect(await stockOf(itemId)).toBe(20)

    const consumed = await req('POST', `/api/catalog/reservations/${reservationLocId}/consume`, {})
    expect(consumed.status).toBe(200)
    expect(await stockOf(itemId)).toBe(12)

    const avail = await req('GET', `/api/catalog/reservations/availability?itemId=${itemId}&locationId=${locA}`)
    expect(avail.json.location.quantity).toBe(2)
    expect(avail.json.availableQuantity).toBe(9)

    const again = await req('POST', `/api/catalog/reservations/${reservationLocId}/consume`, {})
    expect(again.status).toBe(409)
  }, 30000)

  it('POS checkout berkonsumsi reservasi; tanpa reservasi tetap lewat guard availabilitas', async () => {
    const reserve = await req('POST', '/api/catalog/reservations', { itemId, quantity: 3, referenceType: 'pos' })
    expect(reserve.status).toBe(201)
    posReservationId = reserve.json.reservation.id

    const checkout = await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 3, reservationId: posReservationId }] })
    expect(checkout.status).toBe(201)
    expect(await stockOf(itemId)).toBe(9)

    const list = await req('GET', '/api/catalog/reservations?status=consumed')
    expect((list.json.reservations ?? []).some((r: any) => r.id === posReservationId)).toBe(true)

    // Sisa reservasi bebas 3 (reservationAnyId): keluar 8 dari stok 9 akan menyisakan 1 < 3 → ditolak.
    const blocked = await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 8 }] })
    expect(blocked.status).toBe(400)
    expect(await stockOf(itemId)).toBe(9)

    const released = await req('POST', `/api/catalog/reservations/${reservationAnyId}/release`)
    expect(released.status).toBe(200)
  }, 30000)

  it('jurnal pembelian dari GR: Dr Persediaan / Cr Hutang seimbang per penerimaan', async () => {
    const { eq } = await import('drizzle-orm')
    const vendorRes = await req('POST', '/api/procurement/vendors', { companyName: 'Vendor P2 Uji' })
    const vendorId = vendorRes.json.vendor.id

    const poRes = await req('POST', '/api/procurement/purchase-orders', {
      vendorId,
      items: [{ catalogItemId: itemId, quantityOrdered: 2, unitCost: 5000 }],
    })
    expect(poRes.status).toBe(201)
    const poId = poRes.json.purchaseOrder.id
    await db.update(schema.purchaseOrders).set({ status: 'sent_to_vendor' }).where(eq(schema.purchaseOrders.id, poId))

    const detail = await req('GET', `/api/procurement/purchase-orders/${poId}`)
    const poLineId = detail.json.purchaseOrder.items[0].id

    const accounts = await req('GET', '/api/finance/accounts')
    const codes = (accounts.json.accounts ?? []).map((a: any) => a.code)
    expect(codes).toContain('1401')
    expect(codes).toContain('2102')

    const gr = await req('POST', '/api/procurement/goods-receipts', {
      poId,
      locationId: locA,
      items: [{ poLineId, quantityReceived: 2 }],
    })
    expect(gr.status).toBe(201)

    const entries = await req('GET', '/api/finance/journal-entries?period=all')
    const je = (entries.json.entries ?? []).find((e: any) => e.sourceType === 'purchase_receipt' && e.sourceId === gr.json.goodsReceipt.id)
    expect(je).toBeTruthy()
    const debit = je.lines.reduce((s: number, l: any) => s + Number(l.debit), 0)
    const credit = je.lines.reduce((s: number, l: any) => s + Number(l.credit), 0)
    expect(debit).toBe(10000)
    expect(credit).toBe(10000)
  }, 30000)

  it('availability membedakan fisik, tersedia, dan checkout dengan reservasi spesifik', async () => {
    const stockNow = await stockOf(itemId)
    const reserve = await req('POST', '/api/catalog/reservations', { itemId, quantity: 4, referenceType: 'booking' })
    expect(reserve.status).toBe(201)
    const rid = reserve.json.reservation.id

    const plain = await req('GET', `/api/catalog/reservations/availability?itemId=${itemId}`)
    expect(plain.status).toBe(200)
    expect(plain.json.stockQuantity).toBe(stockNow)
    expect(plain.json.availableQuantity).toBe(stockNow - 4)
    expect(plain.json.availableForCheckoutWithReservation).toBe(stockNow - 4)

    const withRes = await req('GET', `/api/catalog/reservations/availability?itemId=${itemId}&reservationId=${rid}`)
    expect(withRes.json.availableForCheckoutWithReservation).toBe(stockNow)

    const bogus = await req('GET', `/api/catalog/reservations/availability?itemId=${itemId}&reservationId=00000000-0000-0000-0000-000000000000`)
    expect(bogus.status).toBe(404)

    // Checkout dengan kuantitas berbeda dari reservasi → 400, stok & reservasi utuh.
    const mismatch = await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 2, reservationId: rid }] })
    expect(mismatch.status).toBe(400)
    expect(await stockOf(itemId)).toBe(stockNow)

    const rel = await req('POST', `/api/catalog/reservations/${rid}/release`)
    expect(rel.status).toBe(200)
  }, 30000)
})
