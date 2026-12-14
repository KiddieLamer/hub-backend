/**
 * Regression test Finance FX + laporan manajemen + deferrals:
 * invoice/bill valuta asing (unrealized & realized selisih kurs),
 * executive summary, product margins, budget vs actual, deferral
 * recognition. Suite di-skip bila env DB tidak tersedia.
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

describe.skipIf(!hasDb)('finance fx + management reports integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let userId = ''
  let clientId = ''
  let vendorId = ''
  let itemId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'FX Tenant', slug: `fx-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'FX Other', slug: `fx-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [user] = await db.insert(schema.users).values({
      email: `fx-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin FX',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })
    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan FX' }).returning()
    clientId = client.id
    const [vendor] = await db.insert(schema.vendors).values({ tenantId, companyName: 'PT Vendor FX' }).returning()
    vendorId = vendor.id

    const itemRes = await req('POST', '/api/catalog/items', {
      itemCode: 'FX-ITEM-1', name: 'Barang FX', type: 'item', price: 160000000, costPrice: 100000000,
      unit: 'unit', isTrackInventory: false, stockQuantity: 0,
    })
    expect(itemRes.status).toBe(201)
    itemId = itemRes.json.item.id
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

  it('FX invoice: kurs 16000→17000 unrealized +10jt; bayar USD 5000 @16500 relief 80jt + gain 2,5jt ke 4102', async () => {
    const rate1 = await req('POST', '/api/finance/fx/rates', { currency: 'USD', rate: 16000, date: '2026-01-01' })
    expect(rate1.status).toBe(201)

    const inv = await req('POST', '/api/finance/invoices', {
      clientId, issueDate: '2026-01-05', dueDate: '2026-02-04', taxRate: 0,
      currency: 'USD', exchangeRate: 16000,
      items: [{ catalogItemId: itemId, itemName: 'Barang FX', quantity: 1, unitPrice: 160000000 }],
    })
    expect(inv.status).toBe(201)
    const invoiceId = inv.json.invoice.id
    expect((await req('POST', `/api/finance/invoices/${invoiceId}/status`, { status: 'sent' })).status).toBe(200)

    const rate2 = await req('POST', '/api/finance/fx/rates', { currency: 'USD', rate: 17000, date: '2026-01-02' })
    expect(rate2.status).toBe(201)

    const unreal = await req('GET', '/api/finance/fx/unrealized?asOf=2026-01-02')
    expect(unreal.status).toBe(200)
    expect(unreal.json.receivables[0].unrealizedGain).toBe('10000000.00')
    expect(unreal.json.totals.receivableUnrealizedGain).toBe('10000000.00')

    const pay = await req('POST', `/api/finance/invoices/${invoiceId}/payments`, {
      amount: '5000.00', paymentMethod: 'bank_transfer', paymentDate: '2026-01-10T00:00:00.000Z', exchangeRate: 16500,
    })
    expect(pay.status).toBe(201)
    expect(pay.json.payment.amount).toBe('80000000.00')
    expect(pay.json.payment.cashReceivedAmount).toBe('82500000.00')
    expect(pay.json.payment.fxDiffAmount).toBe('2500000.00')

    const { eq, and } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, 'invoice_payment'), eq(schema.journalEntries.sourceId, pay.json.payment.id)))
      .limit(1)
    expect(entry).toBeTruthy()
    const lines = await db.select({
      code: schema.accounts.code, debit: schema.journalLines.debit, credit: schema.journalLines.credit,
    }).from(schema.journalLines)
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalLines.accountId))
      .where(eq(schema.journalLines.journalEntryId, entry.id))
    const gainLine = lines.find((l: any) => l.code === '4102')
    expect(gainLine).toBeTruthy()
    expect(Number(gainLine.credit)).toBe(2500000)
  }, 120000)

  it('FX vendor bill: bayar USD di bawah kurs tercatat untung (Cr 4102), saldo relief benar', async () => {
    const bill = await req('POST', '/api/finance/vendor-bills', {
      vendorId, billDate: '2026-01-06', dueDate: '2026-02-05', currency: 'USD', exchangeRate: 16000,
      items: [{ itemName: 'Jasa FX', quantity: 1, unitPrice: 160000000, taxRate: 0 }],
    })
    expect(bill.status).toBe(201)
    expect((await req('POST', `/api/finance/vendor-bills/${bill.json.vendorBill.id}/post`)).status).toBe(200)

    const pay = await req('POST', `/api/finance/vendor-bills/${bill.json.vendorBill.id}/payments`, {
      amount: '5000.00', paymentMethod: 'bank_transfer', exchangeRate: 15500,
    })
    expect(pay.status).toBe(201)
    // Relief 80jt, kas keluar 77,5jt → gain 2,5jt.
    expect(pay.json.payment.amount).toBe('80000000.00')
    expect(pay.json.payment.cashReceivedAmount).toBe('77500000.00')
    expect(pay.json.payment.fxDiffAmount).toBe('-2500000.00')
  }, 120000)

  it('laporan manajemen + deferral + budget vs actual', async () => {
    const exec = await req('GET', '/api/finance/reports/executive-summary?asOf=2026-01-31')
    expect(exec.status).toBe(200)
    expect(exec.json.receivablesOpen).toBe('80000000.00')

    const analysis = await req('GET', '/api/finance/reports/invoice-analysis?from=2026-01-01&to=2026-01-31&groupBy=client')
    expect(analysis.status).toBe(200)
    const crow = (analysis.json.rows as any[]).find((r) => r.key === clientId)
    expect(crow.grandTotal).toBe('160000000.00')

    const margins = await req('GET', '/api/finance/reports/product-margins?from=2026-01-01&to=2026-01-31')
    expect(margins.status).toBe(200)
    expect(margins.json.rows.some((r: any) => r.revenue === '160000000.00')).toBe(true)

    const { eq, and } = await import('drizzle-orm')
    const [analytic] = await db.insert(schema.analyticAccounts).values({ tenantId, name: 'Operasional', code: 'OPS' }).returning()
    await db.insert(schema.departmentBudgets).values({
      tenantId, department: 'Operasional', periodMonth: 1, periodYear: 2026, allocatedBudget: '10000000.00',
    })
    const [expenseAcc] = await db.select().from(schema.accounts)
      .where(and(eq(schema.accounts.tenantId, tenantId), eq(schema.accounts.code, '6104'))).limit(1)
    const { postJournalEntry } = await import('../../../lib/journal')
    await db.transaction(async (tx: any) => {
      await postJournalEntry(tx, tenantId, userId, {
        entryDate: '2026-01-15',
        sourceType: 'manual_test',
        sourceId: userId,
        memo: 'Beban operasional uji',
        lines: [
          { accountId: expenseAcc.id, debitCents: 4000000n, analyticAccountId: analytic.id, description: 'Ops Januari' },
          { accountType: 'cash', creditCents: 4000000n, description: 'Ops Januari' },
        ],
      })
    })
    const bva = await req('GET', '/api/finance/reports/budget-vs-actual?year=2026&month=1')
    expect(bva.status).toBe(200)
    expect(bva.json.rows[0]).toMatchObject({ department: 'Operasional', allocatedBudget: '10000000.00', actual: '40000.00', remaining: '9960000.00' })

    const def = await req('POST', '/api/finance/reports/deferrals', {
      kind: 'revenue', name: 'Kontrak Tahunan Uji', accountCode: '4101', totalAmount: '12000000.00',
      startDate: '2026-01-01', months: 12, clientId,
    })
    expect(def.status).toBe(201)
    const run = await req('POST', '/api/finance/reports/deferrals/run', { throughDate: '2026-03-31' })
    expect(run.status).toBe(200)
    expect(run.json.count).toBe(1)
    expect(run.json.posted[0].recognizedNow).toBe('3000000.00')
    const runAgain = await req('POST', '/api/finance/reports/deferrals/run', { throughDate: '2026-03-31' })
    expect(runAgain.json.count).toBe(0)
  }, 120000)

  it('isolasi tenant: unrealized & rates tenant lain kosong', async () => {
    const unreal = await req('GET', '/api/finance/fx/unrealized', undefined, otherTenantId)
    if (unreal.status === 200) {
      expect(unreal.json.receivables).toHaveLength(0)
      expect(unreal.json.totals.netUnrealizedGain).toBe('0.00')
    } else {
      expect([403, 404]).toContain(unreal.status)
    }
  }, 60000)
})
