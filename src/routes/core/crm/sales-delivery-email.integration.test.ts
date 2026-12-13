/**
 * Regression test integrasi fidelitas Sales tahap 2:
 * - picking delivery tertaut quotation (quotation_id) dan delivered
 *   per line terhitung dari quantity_done picking yang sudah validate;
 * - quotation_id asing pada picking ditolak 404;
 * - send-email: client tanpa email -> 400; SMTP belum dikonfigurasi
 *   -> 503 tanpa mengubah status quotation.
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

// Deterministik: pastikan jalur 503 tidak bergantung env host.
delete process.env.SMTP_HOST
delete process.env.MAIL_FROM

const hasDb = Boolean(process.env.DATABASE_URL && process.env.JWT_SECRET)

describe.skipIf(!hasDb)('Sales delivery link + send email', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let adminId = ''
  let clientId = ''
  let itemId = ''
  let quotationId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'SalesDelivery', slug: `salesdel-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `salesdel-${stamp}@test.local`, passwordHash: 'x', fullName: 'Sales Delivery',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({
      tenantId, name: 'Client Delivery', type: 'corporate', billingEmail: 'buyer@example.test',
    }).returning()
    clientId = client.id

    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'SD-ITEM-1', name: 'Barang Delivery', type: 'item', price: 10000, costPrice: 6000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 10,
    })
    expect(item.status).toBe(201)
    itemId = item.json.item.id

    const loc = await req('POST', '/api/catalog/locations', { name: 'Gudang SD', address: 'Jl. SD 1' })
    expect(loc.status).toBe(201)
    const alloc = await req('POST', '/api/stock-movements/adjust', {
      itemId, quantity: 10, type: 'in', locationId: loc.json.location.id,
    })
    expect(alloc.status).toBe(200)

    const q = await req('POST', '/api/quotations', {
      clientId, title: 'SO Delivery Uji', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'Barang Delivery', quantity: '3', unitPrice: '10000.00', catalogItemId: itemId }],
    })
    expect(q.status).toBe(201)
    quotationId = q.json.quotation.id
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

  it('delivery tertaut SO: validate menaikkan deliveredQuantity dan deliveryCount', async () => {
    const bad = await req('POST', '/api/stock-pickings', {
      type: 'delivery', quotationId: '00000000-0000-0000-0000-000000000999',
      lines: [{ catalogItemId: itemId, quantity: 1 }],
    })
    expect(bad.status).toBe(404)

    const created = await req('POST', '/api/stock-pickings', {
      type: 'delivery', quotationId, partnerId: clientId, origin: 'SO Delivery Uji',
      lines: [{ catalogItemId: itemId, quantity: 3 }],
    })
    expect(created.status).toBe(201)
    const pickingId = created.json.picking.id
    const moveId = created.json.picking.moves[0].id

    expect((await req('POST', `/api/stock-pickings/${pickingId}/check-availability`)).status).toBe(200)
    const validated = await req('POST', `/api/stock-pickings/${pickingId}/validate`, {
      lines: [{ moveId, quantityDone: 3 }],
    })
    expect(validated.status).toBe(200)

    const detail = await req('GET', `/api/quotations/${quotationId}`)
    expect(detail.status).toBe(200)
    expect(detail.json.quotation.deliveryCount).toBe(1)
    expect(detail.json.quotation.items[0].deliveredQuantity).toBe('3')
  }, 60000)

  it('send-email: SMTP belum dikonfigurasi -> 503 dan status tidak berubah', async () => {
    const res = await req('POST', `/api/quotations/${quotationId}/send-email`)
    expect(res.status).toBe(503)
    const detail = await req('GET', `/api/quotations/${quotationId}`)
    expect(detail.json.quotation.status).toBe('draft')
  }, 30000)

  it('send-email: client tanpa email -> 400', async () => {
    const { eq } = await import('drizzle-orm')
    await db.update(schema.clients).set({ billingEmail: null }).where(eq(schema.clients.id, clientId))
    const res = await req('POST', `/api/quotations/${quotationId}/send-email`)
    expect(res.status).toBe(400)
  }, 30000)
})
