/**
 * Regression test integrasi P2-c (Gelombang C): jurnal penjualan POS
 * (kas/pendapatan + HPP/persediaan), rollback atomik checkout bila jurnal
 * gagal, tie-out kas & persediaan pada alur GR→POS, konsumsi reservasi.
 * Membutuhkan DATABASE_URL + JWT_SECRET; bila tidak ada, suite di-skip.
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

describe.skipIf(!hasDb)('P2-c wave C POS integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let userId = ''
  let itemId = ''

  async function req(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tenantId }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  async function stockOf(): Promise<number> {
    const r = await req('GET', `/api/catalog/items/${itemId}`)
    return Number(r.json.item.stockQuantity)
  }

  beforeAll(async () => {
    const dbMod = await import('../../../db')
    const schemaMod = await import('../../../db/schema')
    const envMod = await import('../../../config/env')
    const appMod = await import('../../../app')
    const { SignJWT } = await import('jose')
    const { eq } = await import('drizzle-orm')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'WaveC P2', slug: `wavecp2-${stamp}` }).returning()
    tenantId = tenant.id

    const [user] = await db.insert(schema.users).values({
      email: `wavecp2-${stamp}@test.local`, passwordHash: 'x', fullName: 'WaveC P2',
      platformRole: 'hub-admin', status: 'active',
    }).returning()
    userId = user.id

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'WAVEC-P2-ITEM', name: 'Barang P2C', type: 'item', price: 15000, costPrice: 1000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 0,
    })
    expect(item.status).toBe(201)
    itemId = item.json.item.id

    const vendor = await req('POST', '/api/procurement/vendors', { companyName: 'Vendor P2C' })
    expect(vendor.status).toBe(201)
    const vendorId = vendor.json.vendor.id

    const pr = await req('POST', '/api/procurement/purchase-requests', {
      department: 'Ops', title: 'PR P2C',
      items: [{ catalogItemId: itemId, itemName: 'Barang P2C', quantity: 4, unitOfMeasure: 'pcs', estimatedUnitPrice: 1000 }],
    })
    expect(pr.status).toBe(201)
    const prId = pr.json.purchaseRequest.id
    await db.update(schema.purchaseRequests).set({ status: 'approved' }).where(eq(schema.purchaseRequests.id, prId))

    const conv = await req('POST', `/api/procurement/purchase-requests/${prId}/convert-to-po`, { vendorId })
    expect(conv.status).toBe(201)
    const poId = conv.json.purchaseOrder.id
    const poLineId = conv.json.purchaseOrder.items[0].id
    await db.update(schema.purchaseOrders).set({ status: 'sent_to_vendor' }).where(eq(schema.purchaseOrders.id, poId))

    const gr = await req('POST', '/api/procurement/goods-receipts', {
      poId,
      items: [{ poLineId, quantityReceived: 4 }],
    })
    expect(gr.status).toBe(201)
    expect(await stockOf()).toBe(4)
    const ses = await req('POST', '/api/pos-sessions', { openingCash: '0.00' })
    expect(ses.status).toBe(201)
    expect((await req('POST', `/api/pos-sessions/${ses.json.session.id}/open`)).status).toBe(200)
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('checkout memposting jurnal: Dr Kas/Cr Pendapatan + Dr HPP/Cr Persediaan', async () => {
    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 2 }],
    })
    expect(sale.status).toBe(201)
    expect(sale.json.posSale.total).toBe('30000.00')

    const { eq } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.sourceId, sale.json.posSale.id))
    expect(entry.sourceType).toBe('pos_sale')

    const lines = await db.select().from(schema.journalLines).where(eq(schema.journalLines.journalEntryId, entry.id))
    const accounts = await db.select().from(schema.accounts).where(eq(schema.accounts.tenantId, tenantId))
    const codeOf = new Map(accounts.map((a: any) => [a.id, a.code]))
    const byCode = new Map(lines.map((l: any) => [codeOf.get(l.accountId), l]))
    expect(byCode.get('1001')?.debit).toBe('30000.00')
    expect(byCode.get('4101')?.credit).toBe('30000.00')
    expect(byCode.get('6102')?.debit).toBe('2000.00')
    expect(byCode.get('1401')?.credit).toBe('2000.00')
    expect(await stockOf()).toBe(2)
  }, 30000)

  it('tie-out kas & persediaan nol pada alur GR -> POS', async () => {
    const tie = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=2027-06-30')
    expect(tie.status).toBe(200)
    const byKey = new Map((tie.json.rows ?? []).map((r: any) => [r.key, r]))
    expect(byKey.get('kas')?.balanced ?? byKey.get('cash')?.balanced).toBe(true)
    expect(byKey.get('inventory')?.balanced).toBe(true)
    expect(byKey.get('payable')?.balanced).toBe(true)
    expect(tie.json.balanced).toBe(true)
  }, 30000)

  it('jurnal gagal membatalkan checkout secara atomik', async () => {
    const { eq, and, count } = await import('drizzle-orm')
    const salesBefore = await db.select({ value: count() }).from(schema.posSales)
      .where(eq(schema.posSales.tenantId, tenantId))
    const stockBefore = await stockOf()

    await db.update(schema.accounts)
      .set({ isActive: false })
      .where(and(eq(schema.accounts.tenantId, tenantId), eq(schema.accounts.type, 'cash')))

    const failed = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
    })
    expect(failed.status).toBe(400)
    expect(await stockOf()).toBe(stockBefore)

    const salesAfter = await db.select({ value: count() }).from(schema.posSales)
      .where(eq(schema.posSales.tenantId, tenantId))
    expect(Number(salesAfter[0].value)).toBe(Number(salesBefore[0].value))

    await db.update(schema.accounts)
      .set({ isActive: true })
      .where(and(eq(schema.accounts.tenantId, tenantId), eq(schema.accounts.type, 'cash')))
  }, 30000)

  it('checkout berkonsumsi reservasi tetap bekerja dan tercatat di lines', async () => {
    const reserve = await req('POST', '/api/catalog/reservations', {
      itemId, quantity: 1, referenceType: 'booking',
    })
    expect(reserve.status).toBe(201)
    const reservationId = reserve.json.reservation.id

    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1, reservationId }],
    })
    expect(sale.status).toBe(201)

    const detail = await req('GET', `/api/pos-sales/${sale.json.posSale.id}`)
    expect(detail.json.lines[0].reservationId).toBe(reservationId)

    const { eq } = await import('drizzle-orm')
    const [res] = await db.select().from(schema.stockReservations).where(eq(schema.stockReservations.id, reservationId))
    expect(res.status).toBe('consumed')
    expect(await stockOf()).toBe(1)
  }, 30000)
})
