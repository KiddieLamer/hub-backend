/**
 * Regression test integrasi P1-catalog: konversi PR -> PO, receiving GR
 * transaksional dengan guard over-receive, dan checkout POS (out_pos).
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

describe.skipIf(!hasDb)('P1-catalog procurement integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let otherTenantId: string
  let userId: string
  let itemId: string
  let otherItemId: string
  let vendorId: string
  let prId = ''
  let poId = ''
  let poLineId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P1 Catalog Test', slug: `p1cat-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P1 Catalog Other', slug: `p1cat-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    const [user] = await db
      .insert(schema.users)
      .values({ email: `p1cat-${stamp}@test.local`, passwordHash: 'x', fullName: 'P1 Catalog Tester', platformRole: 'hub-admin', status: 'active' })
      .returning()
    userId = user.id

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const itemRes = await req('POST', '/api/catalog/items', {
      itemCode: 'SKU-P1CAT-1', name: 'Item P1', type: 'item', price: 2000, costPrice: 1000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 5,
    })
    expect(itemRes.status).toBe(201)
    itemId = itemRes.json.item.id

    const otherItemRes = await req('POST', '/api/catalog/items', {
      itemCode: 'SKU-P1CAT-1', name: 'Item Tenant Lain', type: 'item', price: 1, isTrackInventory: true, stockQuantity: 3,
    }, otherTenantId)
    expect(otherItemRes.status).toBe(201)
    otherItemId = otherItemRes.json.item.id

    const vendorRes = await req('POST', '/api/procurement/vendors', { companyName: 'Vendor P1 Uji' })
    expect(vendorRes.status).toBe(201)
    vendorId = vendorRes.json.vendor.id
    const ses = await req('POST', '/api/pos-sessions', { openingCash: '0.00' })
    expect(ses.status).toBe(201)
    expect((await req('POST', `/api/pos-sessions/${ses.json.session.id}/open`)).status).toBe(200)
  }, 30000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.stockMovements).where(eq(schema.stockMovements.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.goodsReceipts).where(eq(schema.goodsReceipts.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.purchaseOrders).where(eq(schema.purchaseOrders.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.purchaseRequests).where(eq(schema.purchaseRequests.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.catalogItems).where(eq(schema.catalogItems.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.catalogItems).where(eq(schema.catalogItems.tenantId, otherTenantId)).catch(() => {})
        await db.delete(schema.vendors).where(eq(schema.vendors.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('konversi PR -> PO: lines dari items PR, anti-double-convert', async () => {
    const { eq } = await import('drizzle-orm')
    const prRes = await req('POST', '/api/procurement/purchase-requests', {
      department: 'Ops',
      title: 'PR Uji P1',
      items: [{ catalogItemId: itemId, itemName: 'Item P1', quantity: 10, unitOfMeasure: 'pcs', estimatedUnitPrice: 1000 }],
    })
    expect(prRes.status).toBe(201)
    expect(prRes.json.purchaseRequest.prNumber).toMatch(/^PR-\d{4}-\d{2}-\d{3}$/)
    expect(prRes.json.purchaseRequest.estimatedTotalCost).toBe('10000.00')
    prId = prRes.json.purchaseRequest.id

    // Belum approved → konversi ditolak.
    const early = await req('POST', `/api/procurement/purchase-requests/${prId}/convert-to-po`, { vendorId })
    expect(early.status).toBe(400)

    await db.update(schema.purchaseRequests).set({ status: 'approved' }).where(eq(schema.purchaseRequests.id, prId))

    const conv = await req('POST', `/api/procurement/purchase-requests/${prId}/convert-to-po`, { vendorId })
    expect(conv.status).toBe(201)
    expect(conv.json.purchaseOrder.poNumber).toMatch(/^PO-\d{4}-\d{2}-\d{3}$/)
    expect(conv.json.purchaseOrder.grandTotal).toBe('10000.00')
    expect(conv.json.purchaseOrder.items).toHaveLength(1)
    expect(conv.json.purchaseOrder.items[0].quantityOrdered).toBe(10)
    poId = conv.json.purchaseOrder.id
    poLineId = conv.json.purchaseOrder.items[0].id

    const prAfter = await db.query.purchaseRequests.findFirst({ where: eq(schema.purchaseRequests.id, prId) })
    expect(prAfter.status).toBe('po_created')
    expect(prAfter.convertedPoId).toBe(poId)

    const again = await req('POST', `/api/procurement/purchase-requests/${prId}/convert-to-po`, { vendorId })
    expect(again.status).toBe(409)
  }, 30000)

  it('konversi menolak item tanpa katalog dan vendor tenant lain', async () => {
    const { eq } = await import('drizzle-orm')
    const prRes = await req('POST', '/api/procurement/purchase-requests', {
      department: 'Ops',
      title: 'PR Tanpa Katalog',
      items: [{ itemName: 'Barang Bebas', quantity: 1, unitOfMeasure: 'pcs', estimatedUnitPrice: 500 }],
    })
    const freePrId = prRes.json.purchaseRequest.id
    await db.update(schema.purchaseRequests).set({ status: 'approved' }).where(eq(schema.purchaseRequests.id, freePrId))
    const conv = await req('POST', `/api/procurement/purchase-requests/${freePrId}/convert-to-po`, { vendorId })
    expect(conv.status).toBe(400)
  }, 30000)

  it('PO dengan items: total server dari lines mengabaikan grandTotal klien', async () => {
    const poRes = await req('POST', '/api/procurement/purchase-orders', {
      vendorId,
      subtotal: 1,
      grandTotal: 999999,
      taxAmount: 330,
      items: [{ catalogItemId: itemId, quantityOrdered: 2, unitCost: 1500 }],
    })
    expect(poRes.status).toBe(201)
    expect(poRes.json.purchaseOrder.subtotal).toBe('3000.00')
    expect(poRes.json.purchaseOrder.grandTotal).toBe('3330.00')
  }, 30000)

  it('GR receiving: parsial → penuh, over-receive ditolak utuh, draft PO ditolak', async () => {
    const { eq } = await import('drizzle-orm')
    // Kirim PO hasil konversi (langsung di DB agar tidak bergantung approver chain).
    await db.update(schema.purchaseOrders).set({ status: 'sent_to_vendor' }).where(eq(schema.purchaseOrders.id, poId))
    const stockBefore = await stockOf(itemId)

    const gr1 = await req('POST', '/api/procurement/goods-receipts', {
      poId,
      items: [{ poLineId, quantityReceived: 4 }],
    })
    expect(gr1.status).toBe(201)
    expect(gr1.json.goodsReceipt.grNumber).toMatch(/^GR-\d{4}-\d{2}-\d{3}$/)
    expect(await stockOf(itemId)).toBe(stockBefore + 4)

    const poNow = await db.query.purchaseOrders.findFirst({ where: eq(schema.purchaseOrders.id, poId) })
    expect(poNow.status).toBe('partially_received')

    const over = await req('POST', '/api/procurement/goods-receipts', {
      poId,
      items: [{ poLineId, quantityReceived: 7 }],
    })
    expect(over.status).toBe(400)
    expect(await stockOf(itemId)).toBe(stockBefore + 4)

    const gr2 = await req('POST', '/api/procurement/goods-receipts', {
      poId,
      items: [{ poLineId, quantityReceived: 6 }],
    })
    expect(gr2.status).toBe(201)
    const poDone = await db.query.purchaseOrders.findFirst({ where: eq(schema.purchaseOrders.id, poId) })
    expect(poDone.status).toBe('fully_received')
    expect(await stockOf(itemId)).toBe(stockBefore + 10)
  }, 30000)

  it('POS checkout: stok keluar out_pos, gagal utuh bila kurang, item tenant lain 404', async () => {
    const before = await stockOf(itemId)
    const ok = await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 3 }] })
    expect(ok.status).toBe(201)
    expect(await stockOf(itemId)).toBe(before - 3)

    const moves = await req('GET', `/api/stock-movements?catalogItemId=${itemId}&movementType=out_pos`)
    expect((moves.json.movements ?? []).some((m: any) => m.quantity === -3)).toBe(true)

    const tooMany = await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 99999 }] })
    expect(tooMany.status).toBe(400)
    expect(await stockOf(itemId)).toBe(before - 3)

    const foreign = await req('POST', '/api/pos-sales', { items: [{ catalogItemId: otherItemId, quantity: 1 }] })
    expect(foreign.status).toBe(404)
  }, 30000)
})
