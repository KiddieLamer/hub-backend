/**
 * Pilot T-SO-1 (adopsi katalog Domain 4): tahap confirmed (SO) pada
 * quotations, invoice_status turunan header, lines terkunci sesudah
 * confirmed, konversi tetap berjalan dari accepted maupun confirmed.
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

describe.skipIf(!hasDb)('T-SO-1 pilot sale-order lifecycle', () => {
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

  async function makeQuotation(title: string): Promise<string> {
    const created = await req('POST', '/api/quotations', {
      clientId, title, issueDate: '2026-12-12', validUntil: '2027-01-12',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'Jasa pilot', quantity: '2', unitPrice: '100000.00' }],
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'SO Pilot', slug: `sopilot-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `sopilot-${stamp}@test.local`, passwordHash: 'x', fullName: 'SO Pilot',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client SO Pilot', type: 'corporate' }).returning()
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

  it('confirmed adalah gerbang opsional sebelum konversi; invoice_status turunan header', async () => {
    const id = await makeQuotation('Pilot SO utama')
    await acceptFlow(id)

    const detail1 = await req('GET', `/api/quotations/${id}`)
    expect(detail1.json.quotation.invoiceStatus).toBe('no')

    const confirmed = await req('POST', `/api/quotations/${id}/status`, { status: 'confirmed' })
    expect(confirmed.status).toBe(200)
    expect(confirmed.json.quotation.status).toBe('confirmed')
    expect(confirmed.json.quotation.invoiceStatus).toBe('to_invoice')

    // Lines terkunci sesudah confirmed.
    const patch = await req('PATCH', `/api/quotations/${id}`, { title: 'Diubah' })
    expect(patch.status).toBe(409)

    // Backward transition confirmed -> accepted ditolak oleh peta transisi.
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'accepted' })).status).toBe(400)

    const conv = await req('POST', `/api/quotations/${id}/convert-to-invoice`)
    expect(conv.status).toBe(201)

    const detail2 = await req('GET', `/api/quotations/${id}`)
    expect(detail2.json.quotation.status).toBe('converted_to_invoice')
    expect(detail2.json.quotation.invoiceStatus).toBe('invoiced')

    expect((await req('POST', `/api/quotations/${id}/convert-to-invoice`)).status).toBe(409)
  }, 30000)

  it('transisi ilegal dan jalur lama accepted→convert tetap berfungsi', async () => {
    const id = await makeQuotation('Pilot SO langsung')
    // draft -> confirmed langsung: ilegal.
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'confirmed' })).status).toBe(400)

    await acceptFlow(id)
    const conv = await req('POST', `/api/quotations/${id}/convert-to-invoice`)
    expect(conv.status).toBe(201)
    expect(conv.json.invoice.partnerContractId ?? null).toBeNull()
  }, 30000)
})
