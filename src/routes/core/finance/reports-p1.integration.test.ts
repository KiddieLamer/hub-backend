/**
 * Regression test integrasi P1-reporting: dimensi analitik tunggal
 * (analytic_accounts + pengisian dari departemen PR saat posting GR,
 * filter/group pada TB/GL/PL) dan Partner Statement (activity jurnal +
 * open items per bucket as-of). Membutuhkan DATABASE_URL + JWT_SECRET
 * (dimuat dari .env lokal bila belum ada); bila tidak ada, suite di-skip.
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

describe.skipIf(!hasDb)('P1-reporting integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let otherTenantId: string
  let userId: string
  let clientId = ''
  let analyticId = ''
  let grId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P1 Reporting Test', slug: `p1rep-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P1 Reporting Other', slug: `p1rep-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    const [user] = await db
      .insert(schema.users)
      .values({ email: `p1rep-${stamp}@test.local`, passwordHash: 'x', fullName: 'P1 Reporting Tester', platformRole: 'hub-admin', status: 'active' })
      .returning()
    userId = user.id

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Statement', type: 'corporate' }).returning()
    clientId = client.id

    // Akun analitik master via API (departemen PR 'OPS' harus match case-insensitive).
    const analyticRes = await req('POST', '/api/finance/analytic-accounts', { code: 'OPS', name: 'Ops', isActive: true })
    expect(analyticRes.status).toBe(201)
    analyticId = analyticRes.json.analyticAccount.id

    async function makeInvoice(issueDate: string, dueDate: string, amount: number, send = true): Promise<string> {
      const created = await req('POST', '/api/finance/invoices', {
        clientId, issueDate, dueDate, taxRate: 0, discountAmount: 0,
        items: [{ itemName: 'Jasa Statement', quantity: 1, unitPrice: amount }],
      })
      expect(created.status).toBe(201)
      const id = created.json.invoice.id
      if (send) {
        const sent = await req('POST', `/api/finance/invoices/${id}/status`, { status: 'sent' })
        expect(sent.status).toBe(200)
      }
      return id
    }

    const decId = await makeInvoice('2025-12-15', '2025-12-20', 100000)
    const janId = await makeInvoice('2026-01-10', '2026-02-15', 50000)
    await makeInvoice('2026-01-05', '2026-01-06', 777, false) // draft — harus keluar dari open items

    const payJan = await req('POST', `/api/finance/invoices/${janId}/payments`, { amount: '20000.00', paymentDate: '2026-01-20' })
    expect(payJan.status).toBe(201)
    // Pembayaran setelah asOf uji (31 Jan) — tidak boleh mengurangi open items as-of.
    const payFeb = await req('POST', `/api/finance/invoices/${janId}/payments`, { amount: '5000.00', paymentDate: '2026-02-10' })
    expect(payFeb.status).toBe(201)
    expect(decId).toBeTruthy()

    // Rantai pembelian: PR (departemen 'OPS') -> PO -> GR memakai jurnal pembelian.
    const itemRes = await req('POST', '/api/catalog/items', {
      itemCode: 'SKU-P1REP-1', name: 'Item P1Rep', type: 'item', price: 2000, costPrice: 1000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 0,
    })
    expect(itemRes.status).toBe(201)
    const itemId = itemRes.json.item.id

    const vendorRes = await req('POST', '/api/procurement/vendors', { companyName: 'Vendor P1Rep' })
    expect(vendorRes.status).toBe(201)
    const vendorId = vendorRes.json.vendor.id

    const prRes = await req('POST', '/api/procurement/purchase-requests', {
      department: 'OPS',
      title: 'PR Analitik P1Rep',
      items: [{ catalogItemId: itemId, itemName: 'Item P1Rep', quantity: 10, unitOfMeasure: 'pcs', estimatedUnitPrice: 1000 }],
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
    grId = gr.json.goodsReceipt.id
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

  it('posting GR mengisi dimensi analitik dari departemen PR (case-insensitive); penjualan tetap null', async () => {
    const { eq } = await import('drizzle-orm')
    const entries = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.sourceId, grId))
    expect(entries).toHaveLength(1)
    const lines = await db.select().from(schema.journalLines).where(eq(schema.journalLines.journalEntryId, entries[0].id))
    expect(lines).toHaveLength(2)
    for (const l of lines) expect(l.analyticAccountId).toBe(analyticId)

    const saleLines = await db
      .select()
      .from(schema.journalLines)
      .where(eq(schema.journalLines.tenantId, tenantId))
    const sale = saleLines.filter((l: any) => l.analyticAccountId === null)
    expect(sale.length).toBeGreaterThan(0)
  }, 30000)

  it('master akun analitik: kode unik per tenant (duplikat 409), list memuat akun', async () => {
    const dup = await req('POST', '/api/finance/analytic-accounts', { code: 'OPS', name: 'Ops Lagi', isActive: true })
    expect(dup.status).toBe(409)

    const list = await req('GET', '/api/finance/analytic-accounts')
    expect(list.status).toBe(200)
    expect((list.json.analyticAccounts ?? []).some((a: any) => a.id === analyticId)).toBe(true)
  }, 30000)

  it('Trial Balance: filter analitik hanya memuat grup itu; groupByAnalytic memecah per dimensi', async () => {
    const filtered = await req('GET', `/api/finance/reports/trial-balance?from=2026-01-01&to=2026-12-31&analyticAccountId=${analyticId}`)
    expect(filtered.status).toBe(200)
    const codes = (filtered.json.rows ?? []).map((r: any) => r.code)
    expect(codes).toContain('1401')
    expect(codes).toContain('2102')
    expect(codes).not.toContain('1101')
    expect(filtered.json.totals.debit).toBe('4000.00')
    const inv = (filtered.json.rows ?? []).find((r: any) => r.code === '1401')
    expect(inv.debit).toBe('4000.00')

    const grouped = await req('GET', '/api/finance/reports/trial-balance?from=2026-01-01&to=2026-12-31&groupByAnalytic=true')
    expect(grouped.status).toBe(200)
    const invRow = (grouped.json.rows ?? []).find((r: any) => r.code === '1401' && r.analyticName === 'Ops')
    expect(invRow?.debit).toBe('4000.00')
    const recRow = (grouped.json.rows ?? []).find((r: any) => r.code === '1101')
    expect(recRow?.analyticName).toBe('Tanpa analitik')
  }, 30000)

  it('General Ledger & Laba-Rugi menghormati filter analitik (saldo awal ikut terfilter)', async () => {
    const gl = await req('GET', `/api/finance/reports/general-ledger?from=2026-01-01&to=2026-12-31&analyticAccountId=${analyticId}`)
    expect(gl.status).toBe(200)
    const inv = (gl.json.accounts ?? []).find((a: any) => a.code === '1401')
    expect(inv?.openingBalance).toBe('0.00')
    expect(inv?.closingBalance).toBe('4000.00')
    expect((gl.json.accounts ?? []).some((a: any) => a.code === '1101')).toBe(false)

    const pl = await req('GET', `/api/finance/reports/profit-loss?from=2026-01-01&to=2026-12-31&analyticAccountId=${analyticId}`)
    expect(pl.json.totalRevenue).toBe('0.00')

    const plAll = await req('GET', '/api/finance/reports/profit-loss?from=2026-01-01&to=2026-12-31')
    expect(plAll.json.totalRevenue).toBe('50000.00')
  }, 30000)

  it('Partner Statement: activity jurnal piutang + open items as-of per bucket', async () => {
    const ps = await req('GET', `/api/finance/reports/partner-statement?clientId=${clientId}&asOf=2026-01-31`)
    expect(ps.status).toBe(200)
    expect(ps.json.journal.openingBalance).toBe('100000.00')
    expect(ps.json.journal.lines.map((l: any) => l.balance)).toEqual(['150000.00', '130000.00'])
    expect(ps.json.journal.closingBalance).toBe('130000.00')

    // Draft 777 tidak ikut; pembayaran Feb (setelah asOf) tidak mengurangi.
    expect(ps.json.openItems.items).toHaveLength(2)
    expect(ps.json.openItems.buckets.b31_60).toBe('100000.00')
    expect(ps.json.openItems.buckets.current).toBe('30000.00')
    expect(ps.json.openItems.totalRemaining).toBe('130000.00')
    const janItem = (ps.json.openItems.items ?? []).find((i: any) => i.remaining === '30000.00')
    expect(janItem.paidAmount).toBe('20000.00')
  }, 30000)

  it('isolasi & validasi: analitik/client tenant lain 404, clientId hilang 400, platform scope aman', async () => {
    const crossAnalytic = await req('GET', `/api/finance/reports/trial-balance?analyticAccountId=${analyticId}`, undefined, otherTenantId)
    expect(crossAnalytic.status).toBe(404)

    const crossClient = await req('GET', `/api/finance/reports/partner-statement?clientId=${clientId}&asOf=2026-01-31`, undefined, otherTenantId)
    expect(crossClient.status).toBe(404)

    const missing = await req('GET', '/api/finance/reports/partner-statement?asOf=2026-01-31')
    expect(missing.status).toBe(400)

    const platform = await req('GET', `/api/finance/reports/partner-statement?clientId=${clientId}&asOf=2026-01-31`, undefined, tenantId, true)
    expect(platform.status).toBe(200)
    expect(platform.json.journal.lines).toHaveLength(0)
    expect(platform.json.openItems.totalRemaining).toBe('0.00')

    const platformAnalytic = await req('GET', '/api/finance/analytic-accounts', undefined, tenantId, true)
    expect(platformAnalytic.status).toBe(200)
    expect(platformAnalytic.json.analyticAccounts).toHaveLength(0)
  }, 30000)
})
