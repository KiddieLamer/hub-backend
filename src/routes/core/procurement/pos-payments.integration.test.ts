/**
 * Regression test POS ala Odoo: split payment (tunai + QRIS),
 * diskon per baris, jurnal per metode, closing sesi membaca porsi
 * tunai dari tabel pembayaran, dan refund penuh (stok + jurnal
 * reversal). Membutuhkan DATABASE_URL + JWT_SECRET; bila tidak
 * ada, suite di-skip.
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

describe.skipIf(!hasDb)('POS payments + discount + refund integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let userId = ''
  let itemId = ''
  let sessionId = ''
  let splitSaleId = ''

  async function req(method: string, path: string, body?: unknown, tid = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tid }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  async function journalLinesFor(sourceType: string, sourceId: string) {
    const { eq, and } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, sourceType), eq(schema.journalEntries.sourceId, sourceId)))
      .limit(1)
    if (!entry) return null
    const lines = await db.select().from(schema.journalLines)
      .where(eq(schema.journalLines.journalEntryId, entry.id))
    return { entry, lines }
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'POS Pay', slug: `pospay-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'POS Pay Other', slug: `pospay-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [user] = await db.insert(schema.users).values({
      email: `pospay-${stamp}@test.local`, passwordHash: 'x', fullName: 'Kasir Pay',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'POSPAY-ITEM', name: 'Barang Bayar', type: 'item', price: 25000, costPrice: 15000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 20,
    })
    expect(item.status).toBe(201)
    itemId = item.json.item.id

    const created = await req('POST', '/api/pos-sessions', { openingCash: '50000.00' })
    expect(created.status).toBe(201)
    sessionId = created.json.session.id
    expect((await req('POST', `/api/pos-sessions/${sessionId}/open`)).status).toBe(200)
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (otherTenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('split payment + diskon 10%: total bersih, payments tercatat, jurnal Dr tunai 30000 + QRIS 15000 / Cr pendapatan 45000', async () => {
    // 2 x 25000 = 50000 gross; diskon 10% = 5000; neto 45000.
    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 2, discountPct: 10 }],
      payments: [
        { method: 'cash', amount: '30000.00' },
        { method: 'qris', amount: '15000.00' },
      ],
    })
    expect(sale.status).toBe(201)
    expect(sale.json.posSale.total).toBe('45000.00')
    expect(sale.json.posSale.paymentMethod).toBe('split')
    splitSaleId = sale.json.posSale.id

    const detail = await req('GET', `/api/pos-sales/${splitSaleId}`)
    expect(detail.status).toBe(200)
    expect(detail.json.lines[0]).toMatchObject({ itemName: 'Barang Bayar', discountPct: 10, discountAmount: '5000.00' })
    const pays = (detail.json.payments as any[]).map((p) => ({ method: p.method, amount: p.amount })).sort((a, b) => a.method.localeCompare(b.method))
    expect(pays).toEqual([
      { method: 'cash', amount: '30000.00' },
      { method: 'qris', amount: '15000.00' },
    ])

    const journal = await journalLinesFor('pos_sale', splitSaleId)
    expect(journal).toBeTruthy()
    const debits = journal!.lines.filter((l: any) => Number(l.debit) > 0).map((l: any) => Number(l.debit)).sort((a: number, b: number) => b - a)
    // 30000 tunai + 15000 QRIS + 30000 HPP (2 x 15000)
    expect(debits).toEqual([30000, 30000, 15000])
    const credits = journal!.lines.filter((l: any) => Number(l.credit) > 0).map((l: any) => Number(l.credit)).sort((a: number, b: number) => b - a)
    expect(credits).toEqual([45000, 30000])
  }, 60000)

  it('jumlah pembayaran tidak sama dengan total ditolak 400', async () => {
    const bad = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '9999.00' }],
    })
    expect(bad.status).toBe(400)
  }, 30000)

  it('closing preview: ekspektasi kas hanya dari porsi tunai (50000 + 30000)', async () => {
    const preview = await req('GET', `/api/pos-sessions/${sessionId}/closing-preview`)
    expect(preview.status).toBe(200)
    expect(preview.json.defaultCashDetails.expectedCash).toBe('80000.00')
    expect(preview.json.nonCashPaymentMethods).toEqual([
      { name: 'qris', count: 1, amount: '15000.00' },
    ])
  }, 30000)

  it('refund penuh: stok kembali 20, status refunded, jurnal reversal terbit, refund kedua 409', async () => {
    const before = await req('GET', `/api/catalog/items/${itemId}`)
    expect(before.json.item.stockQuantity).toBe(18)

    const refunded = await req('POST', `/api/pos-sales/${splitSaleId}/refund`, { reason: 'Uji refund' })
    expect(refunded.status).toBe(200)
    expect(refunded.json.posSale.status).toBe('refunded')

    const after = await req('GET', `/api/catalog/items/${itemId}`)
    expect(after.json.item.stockQuantity).toBe(20)

    const journal = await journalLinesFor('pos_sale_refund', splitSaleId)
    expect(journal).toBeTruthy()
    const debits = journal!.lines.filter((l: any) => Number(l.debit) > 0).map((l: any) => Number(l.debit)).sort((a: number, b: number) => b - a)
    expect(debits).toEqual([45000, 30000])

    const again = await req('POST', `/api/pos-sales/${splitSaleId}/refund`, {})
    expect(again.status).toBe(409)
  }, 60000)

  it('price override: harga satuan diubah di bawah harga katalog sah; di atas katalog ditolak 400; note tersimpan', async () => {
    const tooHigh = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1, unitPriceOverride: '99999.00' }],
      paymentMethod: 'cash',
    })
    expect(tooHigh.status).toBe(400)

    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1, unitPriceOverride: '20000.00' }],
      paymentMethod: 'cash',
      note: 'Uji catatan order',
    })
    expect(sale.status).toBe(201)
    expect(sale.json.posSale.total).toBe('20000.00')

    const detail = await req('GET', `/api/pos-sales/${sale.json.posSale.id}`)
    expect(detail.json.posSale.note).toBe('Uji catatan order')
    expect(detail.json.lines[0].unitPrice).toBe('20000.00')
  }, 60000)

  it('customer note per baris tersimpan di snapshot penjualan', async () => {
    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1, note: 'Tanpa es, pedas sedang' }],
      paymentMethod: 'cash',
    })
    expect(sale.status).toBe(201)
    const detail = await req('GET', `/api/pos-sales/${sale.json.posSale.id}`)
    expect(detail.json.lines[0].note).toBe('Tanpa es, pedas sedang')
  }, 60000)

  it('cash in/out: jurnal ke 9101 dan ekspektasi closing berubah sebesar neto movement', async () => {
    const cin = await req('POST', `/api/pos-sessions/${sessionId}/cash-movements`, {
      direction: 'in', amount: '10000.00', reason: 'Setor modal laci',
    })
    expect(cin.status).toBe(201)
    const cout = await req('POST', `/api/pos-sessions/${sessionId}/cash-movements`, {
      direction: 'out', amount: '4000.00', reason: 'Bayar parkir',
    })
    expect(cout.status).toBe(201)

    const journal = await journalLinesFor('pos_cash_movement', cin.json.movement.id)
    expect(journal).toBeTruthy()

    const preview = await req('GET', `/api/pos-sessions/${sessionId}/closing-preview`)
    expect(preview.status).toBe(200)
    expect(preview.json.defaultCashDetails.cashInOutNet).toBe('6000.00')
    // opening 50000 + tunai posted (override 20000 + note sale 25000; split sale sudah refunded) + neto 6000
    expect(preview.json.defaultCashDetails.expectedCash).toBe('101000.00')
  }, 60000)

  it('konversi invoice: sale berpelanggan menjadi invoice draft sekali saja', async () => {
    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan POS Uji' }).returning()
    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      paymentMethod: 'cash',
      clientId: client.id,
    })
    expect(sale.status).toBe(201)
    const saleId = sale.json.posSale.id

    const noClientSale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      paymentMethod: 'cash',
    })
    expect(noClientSale.status).toBe(201)
    const noClient = await req('POST', `/api/pos-sales/${noClientSale.json.posSale.id}/invoice`)
    expect(noClient.status).toBe(400)

    const converted = await req('POST', `/api/pos-sales/${saleId}/invoice`)
    expect(converted.status).toBe(201)
    expect(converted.json.invoice.grandTotal).toBe('25000.00')
    expect(converted.json.invoice.status).toBe('draft')

    const again = await req('POST', `/api/pos-sales/${saleId}/invoice`)
    expect(again.status).toBe(409)
  }, 60000)

  it('config POS: default retail tanpa PPN; meja ditolak saat floor plan mati', async () => {
    const cfg = await req('GET', '/api/pos-sessions/config')
    expect(cfg.status).toBe(200)
    expect(cfg.json.config.businessType).toBe('retail')
    expect(cfg.json.config.taxEnabled).toBe(false)
    expect(cfg.json.config.enableFloorPlan).toBe(false)

    const table = await req('POST', '/api/pos-sessions/tables', { name: 'Meja Uji', seats: 4 })
    expect(table.status).toBe(201)

    const withTable = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      paymentMethod: 'cash',
      tableId: table.json.table.id,
    })
    expect(withTable.status).toBe(400)
  }, 60000)

  it('PPN aktif + resto floor plan: checkout 25000 menjadi total 27750 dengan kredit pajak 2750; meja tersimpan; retail memaksa floor plan mati', async () => {
    const patched = await req('PATCH', '/api/pos-sessions/config', {
      taxEnabled: true, taxRate: '11.00', businessType: 'restaurant', enableFloorPlan: true,
    })
    expect(patched.status).toBe(200)
    expect(patched.json.config).toMatchObject({ taxEnabled: true, businessType: 'restaurant', enableFloorPlan: true })

    const tables = await req('GET', '/api/pos-sessions/tables')
    expect(tables.status).toBe(200)
    expect(tables.json.tables.length).toBeGreaterThan(0)
    const tableId = tables.json.tables[0].id

    const mismatch = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '25000.00' }],
      tableId,
    })
    expect(mismatch.status).toBe(400)

    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '27750.00' }],
      tableId,
    })
    expect(sale.status).toBe(201)
    expect(sale.json.posSale.total).toBe('27750.00')
    expect(sale.json.posSale.subtotal).toBe('25000.00')
    expect(sale.json.posSale.taxAmount).toBe('2750.00')
    expect(sale.json.posSale.tableId).toBe(tableId)

    const journal = await journalLinesFor('pos_sale', sale.json.posSale.id)
    const credits = journal!.lines.filter((l: any) => Number(l.credit) > 0).map((l: any) => Number(l.credit)).sort((a: number, b: number) => b - a)
    expect(credits).toContain(2750)
    expect(credits).toContain(25000)

    const detail = await req('GET', `/api/pos-sales/${sale.json.posSale.id}`)
    expect(detail.json.posSale.soldByName).toBeTruthy()

    const backRetail = await req('PATCH', '/api/pos-sessions/config', { businessType: 'retail' })
    expect(backRetail.status).toBe(200)
    expect(backRetail.json.config.enableFloorPlan).toBe(false)

    const otherTables = await req('GET', '/api/pos-sessions/tables', undefined, otherTenantId)
    if (otherTables.status === 200) expect(otherTables.json.tables).toHaveLength(0)
    else expect([403, 404]).toContain(otherTables.status)
  }, 90000)

  it('refund parsial per baris: prorata neto+pajak, stok kembali bertahap, status partially_refunded lalu refunded, over-refund 400', async () => {
    const before = await req('GET', `/api/catalog/items/${itemId}`)
    const stockBefore = before.json.item.stockQuantity as number

    // PPN masih aktif dari test konfigurasi: 4 x 25000 = 100000 + 11000 = 111000.
    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 4 }],
      payments: [{ method: 'cash', amount: '111000.00' }],
    })
    expect(sale.status).toBe(201)
    const saleId = sale.json.posSale.id
    const lineId = (await req('GET', `/api/pos-sales/${saleId}`)).json.lines[0].id

    const over = await req('POST', `/api/pos-sales/${saleId}/refund-lines`, {
      lines: [{ lineId, quantity: 99 }],
    })
    expect(over.status).toBe(400)

    const partial = await req('POST', `/api/pos-sales/${saleId}/refund-lines`, {
      lines: [{ lineId, quantity: 1 }],
    })
    expect(partial.status).toBe(200)
    expect(partial.json.refundGrandTotal).toBe('27750.00')
    expect(partial.json.refundNetTotal).toBe('25000.00')
    expect(partial.json.refundTaxTotal).toBe('2750.00')
    expect(partial.json.posSale.status).toBe('partially_refunded')
    expect(partial.json.posSale.refundedAmount).toBe('27750.00')

    const midStock = await req('GET', `/api/catalog/items/${itemId}`)
    expect(midStock.json.item.stockQuantity).toBe(stockBefore - 3)

    const rest = await req('POST', `/api/pos-sales/${saleId}/refund-lines`, {
      lines: [{ lineId, quantity: 3 }],
    })
    expect(rest.status).toBe(200)
    expect(rest.json.posSale.status).toBe('refunded')
    expect(rest.json.posSale.refundedAmount).toBe('111000.00')

    const endStock = await req('GET', `/api/catalog/items/${itemId}`)
    expect(endStock.json.item.stockQuantity).toBe(stockBefore)

    const again = await req('POST', `/api/pos-sales/${saleId}/refund-lines`, {
      lines: [{ lineId, quantity: 1 }],
    })
    expect(again.status).toBe(409)
  }, 90000)

  it('multi-store: toko dibuat, register ditempel, penjualan bertag toko, laporan per toko mengelompokkan omzet', async () => {
    const created = await req('POST', '/api/pos-sessions/stores', { name: 'Toko B' })
    expect(created.status).toBe(201)
    const storeB = created.json.store.id

    const listed = await req('GET', '/api/pos-sessions/stores')
    expect(listed.status).toBe(200)
    expect(listed.json.stores.some((st: any) => st.id === storeB && st.name === 'Toko B')).toBe(true)

    const patched = await req('PATCH', '/api/pos-sessions/config', { storeId: storeB })
    expect(patched.status).toBe(200)
    expect(patched.json.config.storeId).toBe(storeB)

    // PPN masih aktif dari test sebelumnya: 25000 + 11% = 27750.
    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '27750.00' }],
    })
    expect(sale.status).toBe(201)
    expect(sale.json.posSale.storeId).toBe(storeB)

    const report = await req('GET', '/api/pos-sales/report?from=2026-01-01&to=2027-12-31')
    expect(report.status).toBe(200)
    const rowB = (report.json.stores as any[]).find((r) => r.storeId === storeB)
    expect(rowB).toBeTruthy()
    expect(rowB.storeName).toBe('Toko B')
    expect(rowB.ordersPosted).toBe(1)
    expect(rowB.omzetPosted).toBe('27750.00')
    expect(rowB.omzetNeto).toBe('27750.00')
    expect(rowB.avgBasket).toBe('27750.00')
    const rowNone = (report.json.stores as any[]).find((r) => r.storeId === null)
    expect(rowNone).toBeTruthy()
    expect(rowNone.ordersPosted).toBeGreaterThanOrEqual(1)

    const onlyB = await req('GET', `/api/pos-sales/report?storeId=${storeB}`)
    expect(onlyB.status).toBe(200)
    expect(onlyB.json.stores).toHaveLength(1)
    expect(onlyB.json.stores[0].storeId).toBe(storeB)
    expect(onlyB.json.totals.ordersPosted).toBe(1)
  }, 90000)

  it('serial/lot capture: checkout serial spesifik memotong lot, serial asing 400, refund memulihkan; lot FIFO terpotong', async () => {
    await req('PATCH', '/api/pos-sessions/config', { taxEnabled: false })
    const { eq, and } = await import('drizzle-orm')

    const serialItem = await req('POST', '/api/catalog/items', {
      itemCode: 'POS-SER-1', name: 'Laptop Kasir', type: 'item', price: 100000, costPrice: 80000,
      unit: 'unit', isTrackInventory: true, trackSerial: true, stockQuantity: 0,
    })
    expect(serialItem.status).toBe(201)
    const serialItemId = serialItem.json.item.id

    const lotItem = await req('POST', '/api/catalog/items', {
      itemCode: 'POS-LOT-1', name: 'Semen Lot POS', type: 'item', price: 50000, costPrice: 40000,
      unit: 'sak', isTrackInventory: true, stockQuantity: 0,
    })
    expect(lotItem.status).toBe(201)
    const lotItemId = lotItem.json.item.id

    async function receipt(lines: any[]) {
      const created = await req('POST', '/api/stock-pickings', { type: 'receipt', lines })
      expect(created.status).toBe(201)
      const picking = created.json.picking
      const done = await req('POST', `/api/stock-pickings/${picking.id}/validate`, {
        lines: picking.moves.map((mv: any) => ({ moveId: mv.id, quantityDone: mv.quantityDemand })),
        createBackorder: false,
      })
      expect(done.status).toBe(200)
    }
    await receipt([{ catalogItemId: serialItemId, quantity: 2, serialNumbers: ['SN-POS-1', 'SN-POS-2'] }])
    await receipt([{ catalogItemId: lotItemId, quantity: 10, lotCode: 'BATCH-POS' }])

    const badSerial = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: serialItemId, quantity: 1, serialNumbers: ['SN-TIDAK-ADA'] }],
      paymentMethod: 'cash',
    })
    expect(badSerial.status).toBe(400)

    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: serialItemId, quantity: 1, serialNumbers: ['SN-POS-1'] }],
      paymentMethod: 'cash',
    })
    expect(sale.status).toBe(201)
    const saleId = sale.json.posSale.id

    const [lot1] = await db.select().from(schema.stockLots)
      .where(and(eq(schema.stockLots.tenantId, tenantId), eq(schema.stockLots.serialNumber, 'SN-POS-1')))
    expect(lot1.quantity).toBe(0)

    const detail = await req('GET', `/api/pos-sales/${saleId}`)
    expect(detail.json.lines[0].serialNumbers).toEqual(['SN-POS-1'])

    const refunded = await req('POST', `/api/pos-sales/${saleId}/refund-lines`, {
      lines: [{ lineId: detail.json.lines[0].id, quantity: 1, serialNumbers: ['SN-POS-1'] }],
    })
    expect(refunded.status).toBe(200)
    const [lot1After] = await db.select().from(schema.stockLots)
      .where(and(eq(schema.stockLots.tenantId, tenantId), eq(schema.stockLots.serialNumber, 'SN-POS-1')))
    expect(lot1After.quantity).toBe(1)
    const detailAfter = await req('GET', `/api/pos-sales/${saleId}`)
    expect(detailAfter.json.lines[0].returnedSerialNumbers).toEqual(['SN-POS-1'])

    const lotSale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: lotItemId, quantity: 3 }],
      paymentMethod: 'cash',
    })
    expect(lotSale.status).toBe(201)
    const [batchRow] = await db.select().from(schema.stockLots)
      .where(and(eq(schema.stockLots.tenantId, tenantId), eq(schema.stockLots.lotCode, 'BATCH-POS')))
    expect(batchRow.quantity).toBe(7)
    const lotDetail = await req('GET', `/api/pos-sales/${lotSale.json.posSale.id}`)
    expect(lotDetail.json.lines[0].lotAllocations[0]).toMatchObject({ lotCode: 'BATCH-POS', quantity: 3 })
  }, 120000)

  it('diskon global + pricelist: gate config, potongan se-order, harga pricelist, dan default pricelist pelanggan', async () => {
    const gated = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '22500.00' }],
      orderDiscountPct: 10,
    })
    expect(gated.status).toBe(400)

    const enabled = await req('PATCH', '/api/pos-sessions/config', { globalDiscountEnabled: true })
    expect(enabled.status).toBe(200)
    expect(enabled.json.config.globalDiscountEnabled).toBe(true)

    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 2 }],
      payments: [{ method: 'cash', amount: '45000.00' }],
      orderDiscountPct: 10,
    })
    expect(sale.status).toBe(201)
    expect(sale.json.posSale.subtotal).toBe('50000.00')
    expect(sale.json.posSale.orderDiscountAmount).toBe('5000.00')
    expect(sale.json.posSale.total).toBe('45000.00')

    const pl = await req('POST', '/api/pos-sessions/pricelists', { name: 'Harga Khusus Uji' })
    expect(pl.status).toBe(201)
    const pricelistId = pl.json.pricelist.id
    const put = await req('PUT', `/api/pos-sessions/pricelists/${pricelistId}/items`, {
      items: [{ catalogItemId: itemId, price: '20000.00' }],
    })
    expect(put.status).toBe(200)
    const plItems = await req('GET', `/api/pos-sessions/pricelists/${pricelistId}/items`)
    expect(plItems.json.items[0]).toMatchObject({ catalogItemId: itemId, price: '20000.00' })

    const plSale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '20000.00' }],
      pricelistId,
    })
    expect(plSale.status).toBe(201)
    const plDetail = await req('GET', `/api/pos-sales/${plSale.json.posSale.id}`)
    expect(plDetail.json.lines[0].unitPrice).toBe('20000.00')
    expect(plDetail.json.posSale.pricelistId).toBe(pricelistId)

    const [client] = await db.insert(schema.clients).values({
      tenantId, name: 'Pelanggan Pricelist', defaultPricelistId: pricelistId,
    }).returning()
    const clientSale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '20000.00' }],
      clientId: client.id,
    })
    expect(clientSale.status).toBe(201)
    const clientDetail = await req('GET', `/api/pos-sales/${clientSale.json.posSale.id}`)
    expect(clientDetail.json.lines[0].unitPrice).toBe('20000.00')
  }, 90000)

  it('customer account + loyalty + giftcard: deposit, charge, settle, poin earn/redeem, saldo kartu terpotong', async () => {
    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Akun Uji' }).returning()

    const noClient = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'account', amount: '25000.00' }],
    })
    expect(noClient.status).toBe(400)

    const deposit = await req('POST', '/api/pos-sales/customer-deposit', {
      clientId: client.id, amount: '50000.00', method: 'cash',
    })
    expect(deposit.status).toBe(201)

    let account = await req('GET', `/api/pos-sales/customer-account?clientId=${client.id}`)
    expect(account.json).toMatchObject({ deposits: '50000.00', outstanding: '0.00', netPosition: '50000.00' })

    const charged = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'account', amount: '25000.00' }],
      clientId: client.id,
    })
    expect(charged.status).toBe(201)

    account = await req('GET', `/api/pos-sales/customer-account?clientId=${client.id}`)
    expect(account.json.outstanding).toBe('25000.00')
    expect(account.json.netPosition).toBe('25000.00')
    const chargeId = account.json.unsettledCharges[0].id

    const settled = await req('POST', '/api/pos-sales/customer-settle', {
      clientId: client.id, entryIds: [chargeId], payments: [{ method: 'cash', amount: '25000.00' }],
    })
    expect(settled.status).toBe(200)
    account = await req('GET', `/api/pos-sales/customer-account?clientId=${client.id}`)
    expect(account.json.outstanding).toBe('0.00')

    const loyaltyCfg = await req('PATCH', '/api/pos-sessions/config', {
      loyaltyEnabled: true, loyaltyEarnAmount: '10000.00', loyaltyPointValue: '100.00',
    })
    expect(loyaltyCfg.status).toBe(200)

    const earnSale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 2 }],
      payments: [{ method: 'cash', amount: '50000.00' }],
      clientId: client.id,
    })
    expect(earnSale.status).toBe(201)
    expect(earnSale.json.posSale.loyaltyPointsEarned).toBe(5)

    const redeemSale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '24800.00' }],
      clientId: client.id,
      loyaltyRedeemPoints: 2,
    })
    expect(redeemSale.status).toBe(201)
    expect(redeemSale.json.posSale.total).toBe('24800.00')
    expect(redeemSale.json.posSale.loyaltyRedeemedPoints).toBe(2)
    // 5 - 2 redeemed + 2 earned (24800/10000) = 5
    account = await req('GET', `/api/pos-sales/customer-account?clientId=${client.id}`)
    expect(account.json.loyaltyPoints).toBe(5)

    const card = await req('POST', '/api/pos-sessions/giftcards', { code: 'GC-UJI-1', balance: '50000.00' })
    expect(card.status).toBe(201)
    const gcSale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [
        { method: 'giftcard', amount: '20000.00', giftcardCode: 'GC-UJI-1' },
        { method: 'cash', amount: '5000.00' },
      ],
    })
    expect(gcSale.status).toBe(201)
    const cards = await req('GET', '/api/pos-sessions/giftcards')
    expect(cards.json.giftcards.find((g: any) => g.code === 'GC-UJI-1').balance).toBe('30000.00')

    const overdraw = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'giftcard', amount: '99999.00', giftcardCode: 'GC-UJI-1' }],
    })
    expect(overdraw.status).toBe(400)
  }, 120000)

  it('resto: order dapur + preparation + split/merge/transfer + bayar dengan tip + booking + self-order publik', async () => {
    const cfg = await req('PATCH', '/api/pos-sessions/config', {
      businessType: 'restaurant', enableFloorPlan: true, enableTips: true, enablePreparation: true, selfOrderEnabled: true,
    })
    expect(cfg.status).toBe(200)

    const tables = await req('GET', '/api/pos-sessions/tables')
    const tableId = tables.json.tables[0].id
    const table2Res = await req('POST', '/api/pos-sessions/tables', { name: 'Meja 2', seats: 2 })
    expect(table2Res.status).toBe(201)
    const table2Id = table2Res.json.table.id

    const stock0 = (await req('GET', `/api/catalog/items/${itemId}`)).json.item.stockQuantity as number

    const kitchen = await req('POST', '/api/pos-sales/kitchen', {
      items: [
        { catalogItemId: itemId, quantity: 2, course: 1 },
        { catalogItemId: itemId, quantity: 1, course: 2 },
      ],
      tableId,
    })
    expect(kitchen.status).toBe(201)
    expect(kitchen.json.posSale.status).toBe('kitchen')
    expect(kitchen.json.posSale.total).toBe('75000.00')
    const saleId = kitchen.json.posSale.id
    // Stok belum bergerak sebelum dibayar.
    expect((await req('GET', `/api/catalog/items/${itemId}`)).json.item.stockQuantity).toBe(stock0)

    const prep = await req('GET', '/api/pos-sales/preparation')
    expect(prep.status).toBe(200)
    expect(prep.json.orders.some((o: any) => o.id === saleId)).toBe(true)

    const badStage = await req('POST', `/api/pos-sales/${saleId}/preparation`, { stage: 'completed' })
    expect(badStage.status).toBe(409)
    const ready = await req('POST', `/api/pos-sales/${saleId}/preparation`, { stage: 'ready' })
    expect(ready.status).toBe(200)
    const fired = await req('POST', `/api/pos-sales/${saleId}/fire-course`)
    expect(fired.status).toBe(200)
    expect(fired.json.posSale.nextCourse).toBe(2)
    expect((await req('POST', `/api/pos-sales/${saleId}/fire-course`)).status).toBe(409)

    const detail = await req('GET', `/api/pos-sales/${saleId}`)
    const course1Line = detail.json.lines.find((l: any) => l.course === 1)
    const split = await req('POST', `/api/pos-sales/${saleId}/split`, {
      splits: [{ lines: [{ lineId: course1Line.id, quantity: 1 }] }],
    })
    expect(split.status).toBe(201)
    const subId = split.json.created[0].id
    const afterSplit = await req('GET', `/api/pos-sales/${saleId}`)
    expect(afterSplit.json.lines.find((l: any) => l.course === 1).quantity).toBe(1)

    const paySub = await req('POST', `/api/pos-sales/${subId}/pay`, {
      payments: [{ method: 'cash', amount: '30000.00' }],
      tipAmount: '5000.00',
    })
    expect(paySub.status).toBe(200)
    expect(paySub.json.posSale.status).toBe('posted')
    expect(paySub.json.posSale.tipAmount).toBe('5000.00')
    expect((await req('GET', `/api/catalog/items/${itemId}`)).json.item.stockQuantity).toBe(stock0 - 1)

    const otherKitchen = await req('POST', '/api/pos-sales/kitchen', {
      items: [{ catalogItemId: itemId, quantity: 1, course: 1 }],
      tableId,
    })
    expect(otherKitchen.status).toBe(201)
    const merged = await req('POST', `/api/pos-sales/${saleId}/merge`, { otherId: otherKitchen.json.posSale.id })
    expect(merged.status).toBe(200)
    const mergedDetail = await req('GET', `/api/pos-sales/${saleId}`)
    expect(mergedDetail.json.lines.find((l: any) => l.course === 1).quantity).toBe(2)
    const cancelled = await req('GET', `/api/pos-sales/${otherKitchen.json.posSale.id}`)
    expect(cancelled.json.posSale.status).toBe('cancelled')

    const transferred = await req('PATCH', `/api/pos-sales/${saleId}/table`, { tableId: table2Id })
    expect(transferred.status).toBe(200)
    expect(transferred.json.posSale.tableId).toBe(table2Id)

    const booking = await req('POST', '/api/pos-sessions/bookings', {
      tableId, name: 'Tamu Uji', phone: '0812000111', startsAt: '2026-12-20T18:00:00Z', guests: 4,
    })
    expect(booking.status).toBe(201)
    const checkedIn = await req('PATCH', `/api/pos-sessions/bookings/${booking.json.booking.id}`, { status: 'checked_in' })
    expect(checkedIn.json.booking.status).toBe('checked_in')

    // Self-order publik: tanpa header auth sama sekali.
    const menuRes = await app.request(`/api/public-pos/menu?tableId=${tableId}`)
    expect(menuRes.status).toBe(200)
    const menu = await menuRes.json()
    expect(menu.items.some((i: any) => i.id === itemId)).toBe(true)
    const orderRes = await app.request('/api/public-pos/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tableId, items: [{ catalogItemId: itemId, quantity: 1 }], customerName: 'Tamu QR' }),
    })
    expect(orderRes.status).toBe(201)
    const prep2 = await req('GET', '/api/pos-sales/preparation')
    expect(prep2.json.orders.length).toBeGreaterThanOrEqual(2)
  }, 120000)

  it('operasional: barcode katalog, ship later membuat picking terjadwal tanpa potong stok, PIN kasir + soldBy kasir pengganti, email struk', async () => {
    const { eq, and } = await import('drizzle-orm')

    const barcoded = await req('POST', '/api/catalog/items', {
      itemCode: 'POS-BAR-1', name: 'Barang Barcode', type: 'item', price: 10000, costPrice: 7000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 5, barcode: 'BAR-001',
    })
    expect(barcoded.status).toBe(201)
    expect(barcoded.json.item.barcode).toBe('BAR-001')

    const noClient = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '25000.00' }],
      shipLaterDate: '2026-12-20',
    })
    // Ship later masih mati di config → 400 (gate config atau client).
    expect(noClient.status).toBe(400)

    const enabled = await req('PATCH', '/api/pos-sessions/config', { enableShipLater: true })
    expect(enabled.status).toBe(200)

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Ship Later' }).returning()
    const stockBefore = (await req('GET', `/api/catalog/items/${itemId}`)).json.item.stockQuantity as number
    const shipped = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '25000.00' }],
      clientId: client.id,
      shipLaterDate: '2026-12-20',
    })
    expect(shipped.status).toBe(201)
    expect(shipped.json.posSale.shipLaterDate).toBe('2026-12-20')
    expect((await req('GET', `/api/catalog/items/${itemId}`)).json.item.stockQuantity).toBe(stockBefore)
    const [picking] = await db.select().from(schema.stockPickings)
      .where(and(eq(schema.stockPickings.tenantId, tenantId), eq(schema.stockPickings.origin, shipped.json.posSale.saleNumber)))
    expect(picking).toBeTruthy()
    expect(String(picking.scheduledDate).slice(0, 10)).toBe('2026-12-20')
    expect(picking.type).toBe('delivery')

    const pinSet = await req('POST', '/api/pos-sessions/cashier-set-pin', { pin: '1234' })
    expect(pinSet.status).toBe(200)
    const wrong = await req('POST', '/api/pos-sessions/cashier-verify', { userId, pin: '9999' })
    expect(wrong.status).toBe(401)
    const right = await req('POST', '/api/pos-sessions/cashier-verify', { userId, pin: '1234' })
    expect(right.status).toBe(200)

    const [cashier2] = await db.insert(schema.users).values({
      email: `cashier2-${Date.now().toString(36)}@test.local`, passwordHash: 'x', fullName: 'Kasir Dua',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    await db.insert(schema.tenantMembers).values({ tenantId, userId: cashier2.id, role: 'member' })
    const asCashier = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '25000.00' }],
      cashierId: cashier2.id,
    })
    expect(asCashier.status).toBe(201)
    const asDetail = await req('GET', `/api/pos-sales/${asCashier.json.posSale.id}`)
    expect(asDetail.json.posSale.soldBy).toBe(cashier2.id)
    expect(asDetail.json.posSale.soldByName).toBe('Kasir Dua')

    const bogusCashier = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      payments: [{ method: 'cash', amount: '25000.00' }],
      cashierId: '00000000-0000-0000-0000-000000000001',
    })
    expect(bogusCashier.status).toBe(400)

    const mail = await req('POST', `/api/pos-sales/${asCashier.json.posSale.id}/send-receipt`, { email: 'tt@test.local' })
    if (!process.env.SMTP_HOST) expect(mail.status).toBe(503)
    else expect([200, 502]).toContain(mail.status)
  }, 120000)

  it('isolasi tenant: sale tenant lain tidak terbaca dan tidak bisa direfund (404)', async () => {
    const read = await req('GET', `/api/pos-sales/${splitSaleId}`, undefined, otherTenantId)
    expect(read.status).toBe(404)
    const refund = await req('POST', `/api/pos-sales/${splitSaleId}/refund`, {}, otherTenantId)
    expect(refund.status).toBe(404)
  }, 30000)
})
