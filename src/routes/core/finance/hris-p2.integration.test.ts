/**
 * Regression test integrasi P2-hris-audit: jurnal payroll saat paid
 * (Dr Beban Gaji / Cr Kas / Cr Hutang Gaji), rollback atomik bila posting
 * jurnal gagal, void beralasan + reversal berpasangan, dan perluasan
 * tie-out kas oleh gaji terbayar.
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

describe.skipIf(!hasDb)('P2-hris-audit integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let userId = ''
  let payrollId = ''
  let payroll2Id = ''

  async function req(method: string, path: string, body?: unknown, platformScope = false) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
    if (!platformScope) headers['X-Tenant-ID'] = tenantId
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

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P2 HRIS Test', slug: `p2hris-${stamp}` }).returning()
    tenantId = tenant.id

    const [user] = await db.insert(schema.users).values({
      email: `p2hris-${stamp}@test.local`, passwordHash: 'x', fullName: 'P2 HRIS Tester',
      platformRole: 'hub-admin', status: 'active',
    }).returning()
    userId = user.id

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    // Arus kas masuk operasional agar tie-out kas punya kedua sisi nyata.
    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client P2HRIS', type: 'corporate' }).returning()
    const created = await req('POST', '/api/finance/invoices', {
      clientId: client.id, issueDate: '2026-01-10', dueDate: '2026-02-15',
      taxRate: 0, discountAmount: 0,
      items: [{ itemName: 'Jasa', quantity: 1, unitPrice: 50000 }],
    })
    expect(created.status).toBe(201)
    const invId = created.json.invoice.id
    expect((await req('POST', `/api/finance/invoices/${invId}/status`, { status: 'sent' })).status).toBe(200)
    expect((await req('POST', `/api/finance/invoices/${invId}/payments`, { amount: '20000.00', paymentDate: '2026-01-20' })).status).toBe(201)
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  async function makePayroll(month: number): Promise<string> {
    const created = await req('POST', '/api/hris/payroll', {
      periodMonth: month, periodYear: 2026,
      basicSalary: '4000000.00', totalAllowances: '500000.00', totalDeductions: '300000.00',
    })
    expect(created.status).toBe(201)
    expect(created.json.payroll.netSalary).toBe('4200000.00')
    const id = created.json.payroll.id
    expect((await req('PATCH', `/api/hris/payroll/${id}`, { status: 'processed' })).status).toBe(200)
    return id
  }

  it('paid memposting jurnal seimbang Dr Beban Gaji / Cr Kas / Cr Hutang Gaji', async () => {
    payrollId = await makePayroll(3)
    const paid = await req('PATCH', `/api/hris/payroll/${payrollId}`, { status: 'paid' })
    expect(paid.status).toBe(200)
    expect(paid.json.payroll.status).toBe('paid')
    expect(paid.json.payroll.paidAt).toBeTruthy()

    const { eq } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.sourceId, payrollId))
    expect(entry).toBeTruthy()
    expect(entry.sourceType).toBe('payroll_paid')

    const lines = await db.select().from(schema.journalLines).where(eq(schema.journalLines.journalEntryId, entry.id))
    const accounts = await db.select().from(schema.accounts).where(eq(schema.accounts.tenantId, tenantId))
    const codeOf = new Map(accounts.map((a: any) => [a.id, a.code]))
    const byCode = new Map(lines.map((l: any) => [codeOf.get(l.accountId), l]))
    expect(byCode.get('6101')?.debit).toBe('4500000.00')
    expect(byCode.get('1001')?.credit).toBe('4200000.00')
    expect(byCode.get('2103')?.credit).toBe('300000.00')
    for (const l of lines) expect(l.analyticAccountId).toBeNull()
  }, 30000)

  it('tie-out kas memperhitungkan gaji terbayar (nol selisih)', async () => {
    const tie = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=2027-06-30')
    expect(tie.status).toBe(200)
    const byKey = new Map((tie.json.rows ?? []).map((r: any) => [r.key, r]))
    expect(byKey.get('cash')).toMatchObject({ journalAmount: '-4180000.00', operationalAmount: '-4180000.00', difference: '0.00', balanced: true })
    expect(byKey.get('receivable')?.balanced).toBe(true)
    expect(tie.json.balanced).toBe(true)
  }, 30000)

  it('posting jurnal gagal membatalkan paid secara atomik', async () => {
    payroll2Id = await makePayroll(4)
    const { eq, and } = await import('drizzle-orm')
    await db.update(schema.accounts)
      .set({ isActive: false })
      .where(and(eq(schema.accounts.tenantId, tenantId), eq(schema.accounts.type, 'cash')))

    const failed = await req('PATCH', `/api/hris/payroll/${payroll2Id}`, { status: 'paid' })
    expect(failed.status).toBe(400)

    const [row] = await db.select().from(schema.payrolls).where(eq(schema.payrolls.id, payroll2Id))
    expect(row.status).toBe('processed')
    expect(row.paidAt).toBeNull()

    await db.update(schema.accounts)
      .set({ isActive: true })
      .where(and(eq(schema.accounts.tenantId, tenantId), eq(schema.accounts.type, 'cash')))

    const ok = await req('PATCH', `/api/hris/payroll/${payroll2Id}`, { status: 'paid' })
    expect(ok.status).toBe(200)
  }, 30000)

  it('void beralasan: alasan wajib, reversal berpasangan, tie-out kembali nol', async () => {
    const noReason = await req('POST', `/api/hris/payroll/${payrollId}/void`, {})
    expect(noReason.status).toBe(400)

    const voided = await req('POST', `/api/hris/payroll/${payrollId}/void`, { reason: 'Salah periode, akan dibuat ulang' })
    expect(voided.status).toBe(200)
    expect(voided.json.payroll.status).toBe('void')
    expect(voided.json.payroll.voidReason).toBe('Salah periode, akan dibuat ulang')

    const { eq } = await import('drizzle-orm')
    const { and } = await import('drizzle-orm')
    const [paidEntry] = await db.select().from(schema.journalEntries).where(and(
      eq(schema.journalEntries.sourceId, payrollId),
      eq(schema.journalEntries.sourceType, 'payroll_paid'),
    ))
    const reversals = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.reversalOfId, paidEntry.id))
    expect(reversals).toHaveLength(1)

    const again = await req('POST', `/api/hris/payroll/${payrollId}/void`, { reason: 'Kedua' })
    expect(again.status).toBe(409)

    // Kas: jurnal −4180000 + reversal 4200000 − payroll2 4200000 = −4200000;
    // operasional: 20000 − 4200000 (payroll2) = −4180000... payroll void keluar
    // dari operasional sehingga keduanya −4180000.00.
    const tie = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=2027-06-30')
    const cash = (tie.json.rows ?? []).find((r: any) => r.key === 'cash')
    expect(cash?.balanced).toBe(true)
    expect(cash?.difference).toBe('0.00')

    const platform = await req('GET', '/api/finance/reports/reconcile-tieout?asOf=2027-06-30', undefined, true)
    expect(platform.status).toBe(200)
    expect(platform.json.balanced).toBe(true)
  }, 30000)
})
