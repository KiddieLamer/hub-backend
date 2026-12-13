/**
 * Regression test integrasi field Sales di quotations (fidelitas Odoo
 * Sales tahap 1): sales_person_id + payment_term persisten, validasi
 * salesperson member tenant, dan due date invoice hasil konversi
 * mengikuti payment term (immediate/15d/30d/60d/end_of_month)
 * menggantikan offset tetap +30 hari.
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

function ymd(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

describe.skipIf(!hasDb)('Quotation sales fields (salesperson + payment term)', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let adminId = ''
  let clientId = ''
  let taxId = ''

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

  async function makeQuotation(extra: Record<string, unknown> = {}): Promise<any> {
    const res = await req('POST', '/api/quotations', {
      clientId, title: 'Sales Fields Uji', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'Jasa Sales Fields', quantity: '1', unitPrice: '100000.00' }],
      ...extra,
    })
    expect(res.status).toBe(201)
    return res.json.quotation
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'SalesFields', slug: `salesfields-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `salesfields-${stamp}@test.local`, passwordHash: 'x', fullName: 'Sales Fields',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client SalesFields', type: 'corporate' }).returning()
    clientId = client.id

    const [tax] = await db.insert(schema.financeTaxCodes).values({
      tenantId, code: 'PPN11', name: 'PPN 11%', type: 'ppn', rate: '11.00',
    }).returning()
    taxId = tax.id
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

  it('payment_term + sales_person_id persisten; default 30d dan pembuat sebagai salesperson', async () => {
    const explicit = await makeQuotation({ paymentTerm: 'immediate', salesPersonId: adminId })
    expect(explicit.paymentTerm).toBe('immediate')
    expect(explicit.salesPersonId).toBe(adminId)

    const defaulted = await makeQuotation()
    expect(defaulted.paymentTerm).toBe('30d')
    expect(defaulted.salesPersonId).toBe(adminId)
  }, 30000)

  it('salesperson asing ditolak 404; payment term tidak dikenal ditolak validasi', async () => {
    const badPerson = await req('POST', '/api/quotations', {
      clientId, title: 'Salesperson Asing', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00', salesPersonId: '00000000-0000-0000-0000-000000000999',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1000.00' }],
    })
    expect(badPerson.status).toBe(404)

    const badTerm = await req('POST', '/api/quotations', {
      clientId, title: 'Term Asing', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00', paymentTerm: '90d',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1000.00' }],
    })
    expect(badTerm.status).toBe(400)
  }, 30000)

  it('due date invoice mengikuti payment term 60d saat konversi; PATCH term pada draft bekerja', async () => {
    const q = await makeQuotation({ paymentTerm: '30d' })
    const patched = await req('PATCH', `/api/quotations/${q.id}`, { paymentTerm: '60d' })
    expect(patched.status).toBe(200)
    expect(patched.json.quotation.paymentTerm).toBe('60d')

    expect((await req('POST', `/api/quotations/${q.id}/status`, { status: 'pending_approval' })).status).toBe(200)
    expect((await req('POST', `/api/quotations/${q.id}/status`, { status: 'accepted' })).status).toBe(200)

    const now = new Date()
    const expectedDue = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 60))
    const converted = await req('POST', `/api/quotations/${q.id}/convert-to-invoice`)
    expect(converted.status).toBe(201)
    expect(converted.json.invoice.dueDate).toBe(expectedDue)
    expect(converted.json.invoice.issueDate).toBe(ymd(now))
  }, 30000)

  it('default sales tax tenant terpakai pada quotation tanpa tax code; id asing ditolak PATCH', async () => {
    const badPatch = await req('PATCH', '/api/tenants/current', { defaultSaleTaxId: '00000000-0000-0000-0000-000000000999' })
    expect(badPatch.status).toBe(400)

    const setDefault = await req('PATCH', '/api/tenants/current', { defaultSaleTaxId: taxId })
    expect(setDefault.status).toBe(200)
    expect(setDefault.json.tenant.defaultSaleTaxId).toBe(taxId)

    const q = await makeQuotation()
    expect(q.taxAmount).toBe('11000.00')
    expect(q.grandTotal).toBe('111000.00')
    const detail = await req('GET', `/api/quotations/${q.id}`)
    expect(detail.json.quotation.items[0].taxCodeId).toBe(taxId)

    await req('PATCH', '/api/tenants/current', { defaultSaleTaxId: null })
  }, 30000)

  it('sale warnings toggle: warning non-blocking hilang saat dinonaktifkan, block tetap menolak', async () => {
    const { eq } = await import('drizzle-orm')
    await db.update(schema.clients).set({ saleWarn: 'warning' }).where(eq(schema.clients.id, clientId))
    await req('PATCH', '/api/tenants/current', { defaultSaleTaxId: null })

    const warned = await req('POST', '/api/quotations', {
      clientId, title: 'Warning Aktif', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1000.00' }],
    })
    expect(warned.status).toBe(201)
    expect(warned.json.warning).toBeTruthy()

    await req('PATCH', '/api/tenants/current', { saleWarningsEnabled: false })
    const muted = await req('POST', '/api/quotations', {
      clientId, title: 'Warning Mati', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1000.00' }],
    })
    expect(muted.status).toBe(201)
    expect(muted.json.warning).toBeUndefined()

    await db.update(schema.clients).set({ saleWarn: 'block' }).where(eq(schema.clients.id, clientId))
    const blocked = await req('POST', '/api/quotations', {
      clientId, title: 'Tetap Diblokir', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1000.00' }],
    })
    expect(blocked.status).toBe(400)

    await db.update(schema.clients).set({ saleWarn: 'none' }).where(eq(schema.clients.id, clientId))
    await req('PATCH', '/api/tenants/current', { saleWarningsEnabled: true })
  }, 30000)

  it('lockConfirmedSales: false membuka PATCH pada confirmed; true menguncinya lagi', async () => {
    const q = await makeQuotation()
    expect((await req('POST', `/api/quotations/${q.id}/status`, { status: 'pending_approval' })).status).toBe(200)
    expect((await req('POST', `/api/quotations/${q.id}/status`, { status: 'accepted' })).status).toBe(200)
    expect((await req('POST', `/api/quotations/${q.id}/status`, { status: 'confirmed' })).status).toBe(200)

    const lockedDefault = await req('PATCH', `/api/quotations/${q.id}`, { title: 'Tidak Boleh' })
    expect(lockedDefault.status).toBe(409)

    await req('PATCH', '/api/tenants/current', { lockConfirmedSales: false })
    const unlocked = await req('PATCH', `/api/quotations/${q.id}`, { title: 'Boleh Diubah' })
    expect(unlocked.status).toBe(200)
    expect(unlocked.json.quotation.title).toBe('Boleh Diubah')

    await req('PATCH', '/api/tenants/current', { lockConfirmedSales: true })
    const relocked = await req('PATCH', `/api/quotations/${q.id}`, { title: 'Tidak Boleh Lagi' })
    expect(relocked.status).toBe(409)
  }, 30000)
})
