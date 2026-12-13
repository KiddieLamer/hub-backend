/**
 * Regression test integrasi RFQ pengadaan (tahap Purchase):
 * bucket To Send/Waiting/Late terhitung server, konversi RFQ sent
 * menjadi PO kanonis, baris tanpa katalog ditolak saat konversi,
 * dan akses khusus purchase (viewer read-only ditolak termasuk GET).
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

describe.skipIf(!hasDb)('Purchase RFQ integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let viewerToken = ''
  let adminId = ''
  let vendorId = ''
  let itemId = ''
  let prId = ''

  async function req(method: string, path: string, body?: unknown, tok = token) {
    const headers: Record<string, string> = { Authorization: `Bearer ${tok}`, 'X-Tenant-ID': tenantId }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'RFQ Tenant', slug: `rfq-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `rfq-${stamp}@test.local`, passwordHash: 'x', fullName: 'Buyer RFQ',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    const [viewer] = await db.insert(schema.users).values({
      email: `rfq-viewer-${stamp}@test.local`, passwordHash: 'x', fullName: 'Viewer RFQ',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    await db.insert(schema.tenantMembers).values({ tenantId, userId: viewer.id, role: 'member' })

    const sign = (id: string) => new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(id)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    token = await sign(adminId)
    viewerToken = await sign(viewer.id)

    const [vendor] = await db.insert(schema.vendors).values({
      tenantId, companyName: 'Vendor RFQ Uji', email: 'vendor@example.test',
    }).returning()
    vendorId = vendor.id

    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'RFQ-ITEM-1', name: 'Barang RFQ', type: 'item', price: 50000, costPrice: 30000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 0,
    })
    expect(item.status).toBe(201)
    itemId = item.json.item.id

    const [pr] = await db.insert(schema.purchaseRequests).values({
      tenantId, prNumber: `PR-RFQ-${stamp}`, requesterId: adminId,
      department: 'Operasional', title: 'Kebutuhan RFQ', status: 'approved',
    }).returning()
    prId = pr.id
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (adminId) await db.delete(schema.users).where(eq(schema.users.id, adminId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  let rfqId = ''

  it('create draft dari PR: bucket to_send, stats All/My terhitung, vendor asing 404', async () => {
    const bad = await req('POST', '/api/procurement/rfqs', {
      vendorId: '00000000-0000-0000-0000-000000000999',
      lines: [{ itemName: 'X', quantity: 1, unitPrice: '1000.00' }],
    })
    expect(bad.status).toBe(404)

    const created = await req('POST', '/api/procurement/rfqs', {
      vendorId, purchaseRequestId: prId,
      lines: [{ catalogItemId: itemId, itemName: 'Barang RFQ', quantity: 2, unitPrice: '50000.00' }],
    })
    expect(created.status).toBe(201)
    rfqId = created.json.rfq.id
    expect(created.json.rfq.status).toBe('draft')
    expect(created.json.rfq.bucket).toBe('to_send')
    expect(created.json.rfq.totalAmount).toBe('100000.00')
    expect(created.json.rfq.sourceDocument).toBeTruthy()

    const stats = await req('GET', '/api/procurement/rfqs/stats')
    expect(stats.status).toBe(200)
    expect(stats.json.stats.all.toSend).toBeGreaterThanOrEqual(1)
    expect(stats.json.stats.mine.toSend).toBeGreaterThanOrEqual(1)
  }, 30000)

  it('send -> waiting; deadline lewat -> late terdeteksi di list dan stats', async () => {
    expect((await req('POST', `/api/procurement/rfqs/${rfqId}/send`)).status).toBe(200)

    const waiting = await req('GET', '/api/procurement/rfqs?bucket=waiting')
    expect((waiting.json.rfqs ?? []).some((r: any) => r.id === rfqId)).toBe(true)

    const { eq } = await import('drizzle-orm')
    await db.update(schema.purchaseRfqs).set({ deadline: '2020-01-01' }).where(eq(schema.purchaseRfqs.id, rfqId))

    const late = await req('GET', '/api/procurement/rfqs?bucket=late')
    expect((late.json.rfqs ?? []).some((r: any) => r.id === rfqId)).toBe(true)
    const stats = await req('GET', '/api/procurement/rfqs/stats')
    expect(stats.json.stats.all.late).toBeGreaterThanOrEqual(1)
  }, 30000)

  it('konversi ke PO: PO draft kanonis terbentuk, RFQ converted, konversi kedua 409', async () => {
    const converted = await req('POST', `/api/procurement/rfqs/${rfqId}/convert-to-po`)
    expect(converted.status).toBe(201)
    expect(converted.json.purchaseOrder.status).toBe('draft')
    expect(converted.json.purchaseOrder.grandTotal).toBe('100000.00')
    expect(converted.json.rfq.status).toBe('converted')
    expect(converted.json.rfq.convertedPoId).toBe(converted.json.purchaseOrder.id)

    expect((await req('POST', `/api/procurement/rfqs/${rfqId}/convert-to-po`)).status).toBe(409)
  }, 30000)

  it('baris tanpa katalog tidak dapat dikonversi ke PO (400)', async () => {
    const created = await req('POST', '/api/procurement/rfqs', {
      vendorId,
      lines: [{ itemName: 'Jasa Bebas', quantity: 1, unitPrice: '75000.00' }],
    })
    expect(created.status).toBe(201)
    const freeId = created.json.rfq.id
    expect((await req('POST', `/api/procurement/rfqs/${freeId}/send`)).status).toBe(200)
    const convert = await req('POST', `/api/procurement/rfqs/${freeId}/convert-to-po`)
    expect(convert.status).toBe(400)
  }, 30000)

  it('akses khusus purchase: member tanpa akses procurement:write ditolak termasuk list (403)', async () => {
    const res = await req('GET', '/api/procurement/rfqs', undefined, viewerToken)
    expect(res.status).toBe(403)
  }, 30000)
})
