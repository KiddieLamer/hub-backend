/**
 * Regression test integrasi P2-reporting: tie-out rekonsiliasi jurnal vs
 * subledger operasional dan konfigurasi awal tahun fiskal tenant
 * (`tenants.fiscalYearStartMonth`, migrasi 0031). Membutuhkan DATABASE_URL
 * + JWT_SECRET (dimuat dari .env lokal bila belum ada); bila tidak ada,
 * suite di-skip. Data scratch dibersihkan di afterAll.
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

describe.skipIf(!hasDb)('P2-reporting integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let otherTenantId: string
  let userId: string
  let clientId = ''
  let janInvoiceId = ''

  async function req(method: string, path: string, body?: unknown, tenant = tenantId, platformScope = false) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
    if (!platformScope) headers['X-Tenant-ID'] = tenant
    else headers['X-Platform-Scope'] = 'all'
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
    const { eq } = await import('drizzle-orm')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P2 Reporting Test', slug: `p2rep-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P2 Reporting Other', slug: `p2rep-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    const [user] = await db
      .insert(schema.users)
      .values({
        email: `p2rep-${stamp}@test.local`, passwordHash: 'x', fullName: 'P2 Reporting Tester',
        platformRole: 'hub-admin', status: 'active', currentTenantId: tenant.id,
      })
      .returning()
    userId = user.id

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Tieout', type: 'corporate' }).returning()
    clientId = client.id

    async function makeInvoice(issueDate: string, dueDate: string, amount: number): Promise<string> {
      const created = await req('POST', '/api/finance/invoices', {
        clientId, issueDate, dueDate, taxRate: 0, discountAmount: 0,
        items: [{ itemName: 'Jasa Tieout', quantity: 1, unitPrice: amount }],
      })
      expect(created.status).toBe(201)
      const id = created.json.invoice.id
      const sent = await req('POST', `/api/finance/invoices/${id}/status`, { status: 'sent' })
      expect(sent.status).toBe(200)
      return id
    }

    await makeInvoice('2025-12-15', '2025-12-20', 100000)
    janInvoiceId = await makeInvoice('2026-01-10', '2026-02-15', 50000)

    const pay = await req('POST', `/api/finance/invoices/${janInvoiceId}/payments`, { amount: '20000.00', paymentDate: '2026-01-20' })
    expect(pay.status).toBe(201)

    // Rantai pembelian -> GR agar sisi persediaan/hutang punya pasangan operasional.
    const itemRes = await req('POST', '/api/catalog/items', {
      itemCode: 'SKU-P2REP-1', name: 'Item P2Rep', type: 'item', price: 2000, costPrice: 1000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 0,
    })
    expect(itemRes.status).toBe(201)
    const itemId = itemRes.json.item.id

    const vendorRes = await req('POST', '/api/procurement/vendors', { companyName: 'Vendor P2Rep' })
    expect(vendorRes.status).toBe(201)
    const vendorId = vendorRes.json.vendor.id

    const prRes = await req('POST', '/api/procurement/purchase-requests', {
      department: 'Ops',
      title: 'PR Tieout P2Rep',
      items: [{ catalogItemId: itemId, itemName: 'Item P2Rep', quantity: 10, unitOfMeasure: 'pcs', estimatedUnitPrice: 1000 }],
    })
    expect(prRes.status).toBe(201)
    const prId = prRes.json.purchaseRequest.id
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
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('tie-out nol pada alur penuh (terbit -> bayar -> GR)', async () => {
    const tie = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=2027-06-30')
    expect(tie.status).toBe(200)
    expect(tie.json.balanced).toBe(true)
    expect(tie.json.fiscalYearStartMonth).toBe(1)
    const byKey = new Map((tie.json.rows ?? []).map((r: any) => [r.key, r]))
    expect(byKey.get('receivable')).toMatchObject({ journalAmount: '130000.00', operationalAmount: '130000.00', difference: '0.00', balanced: true })
    expect(byKey.get('cash')).toMatchObject({ journalAmount: '20000.00', operationalAmount: '20000.00', difference: '0.00' })
    expect(byKey.get('inventory')).toMatchObject({ journalAmount: '4000.00', operationalAmount: '4000.00', difference: '0.00' })
    expect(byKey.get('payable')).toMatchObject({ journalAmount: '4000.00', operationalAmount: '4000.00', difference: '0.00' })
  }, 30000)

  it('tie-out mendeteksi selisih bila satu jurnal dihapus paksa', async () => {
    const { eq, and } = await import('drizzle-orm')
    const [payment] = await db.select().from(schema.paymentsReceived).where(eq(schema.paymentsReceived.invoiceId, janInvoiceId))
    expect(payment).toBeTruthy()
    const [entry] = await db.select().from(schema.journalEntries).where(and(
      eq(schema.journalEntries.sourceType, 'invoice_payment'),
      eq(schema.journalEntries.sourceId, payment.id),
    ))
    expect(entry).toBeTruthy()
    await db.delete(schema.journalEntries).where(eq(schema.journalEntries.id, entry.id))

    const tie = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=2027-06-30')
    expect(tie.json.balanced).toBe(false)
    const byKey = new Map((tie.json.rows ?? []).map((r: any) => [r.key, r]))
    expect(byKey.get('cash')?.difference).toBe('-20000.00')
    expect(byKey.get('receivable')?.difference).toBe('20000.00')
    expect(byKey.get('inventory')?.balanced).toBe(true)
  }, 30000)

  it('konfigurasi awal tahun fiskal mengubah pemotongan saldo awal PL di TB dan Neraca', async () => {
    const bad = await req('PATCH', '/api/tenants/current', { fiscalYearStartMonth: 13 })
    expect(bad.status).toBe(400)

    const patch = await req('PATCH', '/api/tenants/current', { fiscalYearStartMonth: 4 })
    expect(patch.status).toBe(200)
    expect(patch.json.tenant.fiscalYearStartMonth).toBe(4)

    // FY mulai April: Des 2025 + Jan 2026 sama-sama tahun fiskal berjalan per 31 Jan 2026.
    const bs = await req('GET', '/api/finance/reports/balance-sheet?asOf=2026-01-31')
    expect(bs.json.retainedEarnings).toBe('0.00')
    expect(bs.json.currentYearEarnings).toBe('150000.00')

    // TB from=Jan 2026: saldo awal PL kini sejak 2025-04-01 → kredit Des 2025 ikut.
    const tb = await req('GET', '/api/finance/reports/trial-balance?from=2026-01-01&to=2026-01-31')
    const revenue = (tb.json.rows ?? []).find((r: any) => r.code === '4101')
    expect(revenue?.initialCredit).toBe('100000.00')
  }, 30000)

  it('platform scope tie-out kosong yang aman; asOf buruk 400', async () => {
    const platform = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=2027-06-30', undefined, tenantId, true)
    expect(platform.status).toBe(200)
    expect(platform.json.rows).toHaveLength(0)
    expect(platform.json.balanced).toBe(true)

    const bad = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=bukan-tanggal')
    expect(bad.status).toBe(400)
  }, 30000)
})
