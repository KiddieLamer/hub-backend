/**
 * Regression test integrasi P0-reporting: Trial Balance, General Ledger,
 * Neraca dan Laba-Rugi berbasis jurnal. Membutuhkan DATABASE_URL (dimuat
 * dari .env lokal bila belum ada); bila tidak ada, suite di-skip.
 * Data scratch dibuat di tenant sendiri dan dibersihkan di afterAll.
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

describe.skipIf(!hasDb)('P0-reporting integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let otherTenantId: string
  let userId: string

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

  let clientId = ''
  let invoiceDecId = ''
  let invoiceJanId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P0 Reporting Test', slug: `p0rep-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P0 Reporting Other', slug: `p0rep-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    const [user] = await db
      .insert(schema.users)
      .values({ email: `p0rep-${stamp}@test.local`, passwordHash: 'x', fullName: 'P0 Reporting Tester', platformRole: 'hub-admin', status: 'active' })
      .returning()
    userId = user.id

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Laporan', type: 'corporate' }).returning()
    clientId = client.id

    async function makeInvoice(issueDate: string, amount: number): Promise<string> {
      const created = await req('POST', '/api/finance/invoices', {
        clientId,
        issueDate,
        dueDate: '2027-01-01',
        taxRate: 0,
        discountAmount: 0,
        items: [{ itemName: 'Jasa Laporan', quantity: 1, unitPrice: amount }],
      })
      expect(created.status).toBe(201)
      const id = created.json.invoice.id
      const sent = await req('POST', `/api/finance/invoices/${id}/status`, { status: 'sent' })
      expect(sent.status).toBe(200)
      return id
    }

    invoiceDecId = await makeInvoice('2025-12-15', 100000)
    invoiceJanId = await makeInvoice('2026-01-10', 50000)

    const pay = await req('POST', `/api/finance/invoices/${invoiceJanId}/payments`, { amount: '20000.00', paymentDate: '2026-01-20' })
    expect(pay.status).toBe(201)
  }, 60000)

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

  it('Trial Balance: saldo awal BS melewati tahun fiskal, PL dipotong di fy_start', async () => {
    const tb = await req('GET', '/api/finance/reports/trial-balance?from=2026-01-01&to=2026-01-31')
    expect(tb.status).toBe(200)
    const byCode = new Map((tb.json.rows ?? []).map((r: any) => [r.code, r]))

    // Piutang (BS): awal = invoice Des 2025 penuh.
    expect(byCode.get('1101')?.initialDebit).toBe('100000.00')
    // Pendapatan (PL): awal 2026 dikosongkan oleh potongan fy_start.
    expect(byCode.get('4101')?.initialCredit).toBe('0.00')
    expect(byCode.get('4101')?.credit).toBe('50000.00')
    // Kas: mutasi Januari saja.
    expect(byCode.get('1001')?.debit).toBe('20000.00')
    expect(Number(tb.json.totals.debit)).toBe(Number(tb.json.totals.credit))
  }, 30000)

  it('General Ledger: saldo berjalan per akun dari saldo awal yang benar', async () => {
    const accountsRes = await req('GET', '/api/finance/accounts')
    const receivable = (accountsRes.json.accounts ?? []).find((a: any) => a.code === '1101')
    const gl = await req('GET', `/api/finance/reports/general-ledger?from=2026-01-01&to=2026-01-31&accountId=${receivable.id}`)
    expect(gl.status).toBe(200)
    const acc = gl.json.accounts[0]
    expect(acc.openingBalance).toBe('100000.00')
    expect(acc.lines.map((l: any) => l.balance)).toEqual(['150000.00', '130000.00'])
    expect(acc.closingBalance).toBe('130000.00')
  }, 30000)

  it('Neraca: seimbang dengan laba tahun sebelumnya dan berjalan terpisah', async () => {
    const bs = await req('GET', '/api/finance/reports/balance-sheet?asOf=2026-01-31')
    expect(bs.status).toBe(200)
    expect(bs.json.retainedEarnings).toBe('100000.00')
    expect(bs.json.currentYearEarnings).toBe('50000.00')
    expect(Number(bs.json.totalAssets)).toBe(150000)
    expect(Number(bs.json.totalLiabilities)).toBe(0)
    expect(bs.json.balanced).toBe(true)
  }, 30000)

  it('Laba-Rugi: periode terisolasi per bulan, bukan kumulatif fiskal', async () => {
    const jan = await req('GET', '/api/finance/reports/profit-loss?from=2026-01-01&to=2026-01-31')
    expect(jan.json.totalRevenue).toBe('50000.00')
    expect(jan.json.netProfit).toBe('50000.00')

    const dec = await req('GET', '/api/finance/reports/profit-loss?from=2025-12-01&to=2025-12-31')
    expect(dec.json.totalRevenue).toBe('100000.00')
  }, 30000)

  it('validasi: rentang terbalik dan tanggal buruk 400; periode kosong nol; akun tenant lain 404', async () => {
    const reversed = await req('GET', '/api/finance/reports/trial-balance?from=2026-02-01&to=2026-01-01')
    expect(reversed.status).toBe(400)

    const bad = await req('GET', '/api/finance/reports/general-ledger?from=bukan-tanggal')
    expect(bad.status).toBe(400)

    const empty = await req('GET', '/api/finance/reports/trial-balance?from=2024-01-01&to=2024-01-31')
    expect(empty.status).toBe(200)
    expect(empty.json.rows).toHaveLength(0)
    expect(empty.json.totals.debit).toBe('0.00')

    const accountsRes = await req('GET', '/api/finance/accounts')
    const receivable = (accountsRes.json.accounts ?? []).find((a: any) => a.code === '1101')
    const cross = await req('GET', `/api/finance/reports/general-ledger?accountId=${receivable.id}`, undefined, otherTenantId)
    expect(cross.status).toBe(404)
  }, 30000)

  it('platform scope: laporan kosong yang aman (bukan 500)', async () => {
    const tb = await req('GET', '/api/finance/reports/trial-balance', undefined, tenantId, true)
    expect(tb.status).toBe(200)
    expect(tb.json.rows).toHaveLength(0)

    const bs = await req('GET', '/api/finance/reports/balance-sheet', undefined, tenantId, true)
    expect(bs.status).toBe(200)
    expect(bs.json.balanced).toBe(true)
    expect(bs.json.totalAssets).toBe('0.00')
  }, 30000)
})
