/**
 * Regression test Finance pajak: fiscal positions, cash-basis tax
 * (ditangguhkan saat terbit, diakui prorata pembayaran), tax
 * return + setoran, daftar bukti potong, export CSV.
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

describe.skipIf(!hasDb)('finance tax integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let userId = ''
  let clientId = ''
  let fiscalClientId = ''
  let ppn11Id = ''
  let ppnCashId = ''
  let freeId = ''
  let vendorId = ''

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

  async function journalLinesBySource(sourceType: string, sourceId: string) {
    const { eq, and } = await import('drizzle-orm')
    const entries = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, sourceType), eq(schema.journalEntries.sourceId, sourceId)))
    const out: any[] = []
    for (const e of entries) {
      const lines = await db.select({
        accountId: schema.journalLines.accountId, debit: schema.journalLines.debit, credit: schema.journalLines.credit,
        code: schema.accounts.code,
      }).from(schema.journalLines)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalLines.accountId))
        .where(eq(schema.journalLines.journalEntryId, e.id))
      out.push(...lines)
    }
    return out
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Tax Tenant', slug: `tax-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'Tax Other', slug: `tax-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [user] = await db.insert(schema.users).values({
      email: `tax-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin Tax',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })
    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [ppn11] = await db.insert(schema.financeTaxCodes).values({ tenantId, code: 'PPN11', name: 'PPN 11%', type: 'ppn', rate: '11.00' }).returning()
    ppn11Id = ppn11.id
    const [ppnCash] = await db.insert(schema.financeTaxCodes).values({ tenantId, code: 'PPNCASH', name: 'PPN Kas 11%', type: 'ppn', rate: '11.00', cashBasis: true }).returning()
    ppnCashId = ppnCash.id
    const [free] = await db.insert(schema.financeTaxCodes).values({ tenantId, code: 'BEBAS', name: 'Dibebaskan', type: 'ppn', rate: '0.00' }).returning()
    freeId = free.id

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Pajak' }).returning()
    clientId = client.id
    const [fclient] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Bebas' }).returning()
    fiscalClientId = fclient.id

    const [vendor] = await db.insert(schema.vendors).values({ tenantId, companyName: 'PT Vendor Pajak' }).returning()
    vendorId = vendor.id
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

  it('fiscal position: pajak pelanggan bebas pajak menjadi 0% saat invoice terbit', async () => {
    const pos = await req('POST', '/api/finance/fiscal-positions', { name: 'Bebas Pajak Uji' })
    expect(pos.status).toBe(201)
    const put = await req('PUT', `/api/finance/fiscal-positions/${pos.json.fiscalPosition.id}/mappings`, {
      mappings: [{ taxCodeInId: ppn11Id, taxCodeOutId: freeId }],
    })
    expect(put.status).toBe(200)

    const patched = await req('PATCH', `/api/clients/${fiscalClientId}`, { fiscalPositionId: pos.json.fiscalPosition.id })
    expect(patched.status).toBe(200)

    const inv = await req('POST', '/api/finance/invoices', {
      clientId: fiscalClientId, issueDate: '2026-01-05', dueDate: '2026-02-04', taxRate: 0,
      items: [{ itemName: 'Jasa Bebas', quantity: 1, unitPrice: 100000, taxCodeId: ppn11Id }],
    })
    expect(inv.status).toBe(201)
    expect((await req('POST', `/api/finance/invoices/${inv.json.invoice.id}/status`, { status: 'sent' })).status).toBe(200)
    const detail = await req('GET', `/api/finance/invoices/${inv.json.invoice.id}`)
    const item = (detail.json.items ?? detail.json.invoice?.items ?? [])[0]
    expect(String(item.taxRateSnapshot)).toBe('0.00')
  }, 90000)

  it('cash-basis: PPN ditangguhkan ke 2112 saat terbit, diakui prorata pembayaran', async () => {
    const inv = await req('POST', '/api/finance/invoices', {
      clientId, issueDate: '2026-01-06', dueDate: '2026-02-05', taxRate: 0,
      items: [{ itemName: 'Jasa Kas Basis', quantity: 1, unitPrice: 100000, taxCodeId: ppnCashId }],
    })
    expect(inv.status).toBe(201)
    const invoiceId = inv.json.invoice.id
    expect((await req('POST', `/api/finance/invoices/${invoiceId}/status`, { status: 'sent' })).status).toBe(200)

    const issued = await journalLinesBySource('invoice_issued', invoiceId)
    const deferredCredit = issued.filter((l: any) => l.code === '2112').reduce((a: number, l: any) => a + Number(l.credit), 0)
    const payableCredit = issued.filter((l: any) => l.code === '2101').reduce((a: number, l: any) => a + Number(l.credit), 0)
    expect(deferredCredit).toBe(11000)
    expect(payableCredit).toBe(0)

    const half = await req('POST', `/api/finance/invoices/${invoiceId}/payments`, {
      amount: '55500.00', paymentMethod: 'cash',
    })
    expect(half.status).toBe(201)
    const recognized1 = await journalLinesBySource('invoice_cash_tax', half.json.payment.id)
    expect(recognized1.filter((l: any) => l.code === '2101').reduce((a: number, l: any) => a + Number(l.credit), 0)).toBe(5500)

    const rest = await req('POST', `/api/finance/invoices/${invoiceId}/payments`, {
      amount: '55500.00', paymentMethod: 'cash',
    })
    expect(rest.status).toBe(201)
    const recognized2 = await journalLinesBySource('invoice_cash_tax', rest.json.payment.id)
    expect(recognized2.filter((l: any) => l.code === '2101').reduce((a: number, l: any) => a + Number(l.credit), 0)).toBe(5500)
  }, 120000)

  it('tax return periode: output dari invoice Januari, setoran mengurangi payable, bukti potong & CSV', async () => {
    const bill = await req('POST', '/api/finance/vendor-bills', {
      vendorId, billDate: '2026-01-12', dueDate: '2026-02-11', withholdingRate: 2,
      items: [{ itemName: 'Jasa Vendor', quantity: 1, unitPrice: 500000 }],
    })
    expect(bill.status).toBe(201)
    expect((await req('POST', `/api/finance/vendor-bills/${bill.json.vendorBill.id}/post`)).status).toBe(200)

    const ret = await req('GET', '/api/finance/reports/tax-return?period=2026-01')
    expect(ret.status).toBe(200)
    // Output: invoice kas-basis 11000 (fiscal bebas 0). Input: bill 55000. Neto: -44000 (carryover).
    expect(ret.json.outputTax).toBe('11000.00')
    expect(ret.json.inputTax).toBe('55000.00')
    expect(ret.json.netPeriod).toBe('-44000.00')
    expect(ret.json.withholdingCollected).toBe('10000.00')

    const certs = await req('GET', '/api/finance/reports/withholding-certificates?period=2026-01')
    expect(certs.status).toBe(200)
    expect(certs.json.certificates).toHaveLength(1)
    expect(certs.json.certificates[0].withholdingAmount).toBe('10000.00')

    const pay = await req('POST', '/api/finance/reports/tax-payments', {
      period: '2026-01', amount: '5000.00', method: 'bank_transfer',
    })
    expect(pay.status).toBe(201)
    const ret2 = await req('GET', '/api/finance/reports/tax-return?period=2026-01')
    expect(ret2.json.payableNow).toBe('-49000.00')

    const csvRes = await app.request('/api/finance/reports/tax-return/export?period=2026-01', {
      headers: { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tenantId },
    })
    expect(csvRes.status).toBe(200)
    const csv = await csvRes.text()
    expect(csv.split('\n')[0]).toContain('Faktur')
    expect(csv).toContain('11000')

    const other = await req('GET', '/api/finance/reports/tax-return?period=2026-01', undefined, otherTenantId)
    if (other.status === 200) expect(other.json.outputTax).toBe('0.00')
    else expect([403, 404]).toContain(other.status)
  }, 120000)
})
