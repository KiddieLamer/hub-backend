/**
 * Lanjutan pilot T-SO (Wave adopsi V1): batch convert, lock/unlock SO,
 * dan sale-warn partner/produk (block = 400, warning = field warning).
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

describe.skipIf(!hasDb)('T-SO-2/3/4 pilot lanjutan', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let adminId = ''
  let clientId = ''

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

  async function makeQuotation(title: string, items: unknown[] = [{ itemName: 'Jasa pilot2', quantity: '1', unitPrice: '50000.00' }]): Promise<string> {
    const created = await req('POST', '/api/quotations', {
      clientId, title, issueDate: '2026-12-12', validUntil: '2027-01-12',
      discountAmount: '0.00', taxAmount: '0.00', items,
    })
    expect(created.status).toBe(201)
    return created.json.quotation.id
  }

  async function acceptFlow(id: string) {
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'pending_approval' })).status).toBe(200)
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'accepted' })).status).toBe(200)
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'SO Pilot2', slug: `sopilot2-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `sopilot2-${stamp}@test.local`, passwordHash: 'x', fullName: 'SO Pilot2',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Pilot2', type: 'corporate' }).returning()
    clientId = client.id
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

  it('batch convert: dua accepted terkonversi, satu id buruk dilaporkan per item', async () => {
    const a = await makeQuotation('Batch A'); await acceptFlow(a)
    const b = await makeQuotation('Batch B'); await acceptFlow(b)

    const res = await req('POST', '/api/quotations/convert-batch', {
      ids: [a, b, '00000000-0000-0000-0000-000000000000'],
    })
    expect(res.status).toBe(201)
    const byId = new Map((res.json.results ?? []).map((r: any) => [r.id, r]))
    expect(byId.get(a)?.ok).toBe(true)
    expect(byId.get(b)?.ok).toBe(true)
    expect(byId.get('00000000-0000-0000-0000-000000000000')?.ok).toBe(false)

    const detailA = await req('GET', `/api/quotations/${a}`)
    expect(detailA.json.quotation.invoiceStatus).toBe('invoiced')
  }, 30000)

  it('lock/unlock SO: confirmed→locked→confirmed, convert dari locked berjalan', async () => {
    const id = await makeQuotation('Pilot Lock')
    await acceptFlow(id)
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'confirmed' })).status).toBe(200)
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'locked' })).status).toBe(200)

    const detail = await req('GET', `/api/quotations/${id}`)
    expect(detail.json.quotation.invoiceStatus).toBe('to_invoice')

    expect((await req('PATCH', `/api/quotations/${id}`, { title: 'Diubah' })).status).toBe(409)
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'confirmed' })).status).toBe(200)

    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'locked' })).status).toBe(200)
    expect((await req('POST', `/api/quotations/${id}/convert-to-invoice`)).status).toBe(201)
  }, 30000)

  it('sale-warn: partner block menolak, warning lolos dengan field warning; produk block menolak', async () => {
    const { eq } = await import('drizzle-orm')
    await db.update(schema.clients).set({ saleWarn: 'block' }).where(eq(schema.clients.id, clientId))
    const blocked = await req('POST', '/api/quotations', {
      clientId, title: 'Diblokir', issueDate: '2026-12-12', validUntil: '2027-01-12',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1000.00' }],
    })
    expect(blocked.status).toBe(400)

    await db.update(schema.clients).set({ saleWarn: 'warning' }).where(eq(schema.clients.id, clientId))
    const warned = await req('POST', '/api/quotations', {
      clientId, title: 'Diperingatkan', issueDate: '2026-12-12', validUntil: '2027-01-12',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1000.00' }],
    })
    expect(warned.status).toBe(201)
    expect(warned.json.warning).toBeTruthy()

    await db.update(schema.clients).set({ saleWarn: 'none' }).where(eq(schema.clients.id, clientId))
    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'SOPILOT2-BLOCK', name: 'Barang Blokir', type: 'item', price: 1000, costPrice: 500,
      unit: 'pcs', isTrackInventory: false, stockQuantity: 0, saleWarn: 'block',
    })
    expect(item.status).toBe(201)
    const badItem = await req('POST', '/api/quotations', {
      clientId, title: 'Produk blokir', issueDate: '2026-12-12', validUntil: '2027-01-12',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'Barang Blokir', quantity: '1', unitPrice: '1000.00', catalogItemId: item.json.item.id }],
    })
    expect(badItem.status).toBe(400)
  }, 30000)
})
