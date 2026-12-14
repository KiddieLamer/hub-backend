/**
 * Regression test Finance bank & pinjaman: internal transfer,
 * reconciliation models (+ apply me-reklasifikasi jurnal statement),
 * loans (jadwal anuitas, pencairan, cicilan), follow-up tunggakan.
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

describe.skipIf(!hasDb)('finance bank + loans integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let userId = ''
  let cashAId = ''
  let cashBId = ''
  let clientId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Bank Tenant', slug: `bank-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'Bank Other', slug: `bank-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [user] = await db.insert(schema.users).values({
      email: `bank-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin Bank',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })
    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const accA = await req('POST', '/api/finance/accounts', { code: '1010', name: 'Kas Toko A', type: 'cash' })
    expect(accA.status).toBe(201)
    cashAId = accA.json.account.id
    const accB = await req('POST', '/api/finance/accounts', { code: '1020', name: 'Bank Toko B', type: 'cash' })
    expect(accB.status).toBe(201)
    cashBId = accB.json.account.id

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Bank' }).returning()
    clientId = client.id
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

  it('internal transfer antar akun kas: jurnal seimbang; akun sama ditolak', async () => {
    const same = await req('POST', '/api/finance/bank-statements/internal-transfer', {
      fromAccountId: cashAId, toAccountId: cashAId, amount: '1000.00',
    })
    expect(same.status).toBe(400)

    const moved = await req('POST', '/api/finance/bank-statements/internal-transfer', {
      fromAccountId: cashAId, toAccountId: cashBId, amount: '250000.00', memo: 'Setor kas toko',
    })
    expect(moved.status).toBe(201)
    const { eq } = await import('drizzle-orm')
    const lines = await db.select().from(schema.journalLines).where(eq(schema.journalLines.journalEntryId, moved.json.journalEntry.id))
    const debit = lines.reduce((a: number, l: any) => a + Number(l.debit), 0)
    const credit = lines.reduce((a: number, l: any) => a + Number(l.credit), 0)
    expect(debit).toBe(250000)
    expect(credit).toBe(250000)
  }, 60000)

  it('reconciliation model: saran model muncul, apply me-reklasifikasi jurnal statement', async () => {
    const { eq, and } = await import('drizzle-orm')
    const [expense6104] = await db.select().from(schema.accounts)
      .where(and(eq(schema.accounts.tenantId, tenantId), eq(schema.accounts.code, '6104'))).limit(1)
    // Pastikan akun default 6104 ada (posting jurnal apa pun memicunya).
    const model = await req('POST', '/api/finance/bank-statements/reconciliation-models', {
      name: 'Biaya Admin Bank', matchText: 'BIAYA ADMIN', accountId: expense6104?.id,
    })
    if (!expense6104) {
      // Akun default belum dibuat: picu via satu jurnal lewat internal transfer tidak membuat 6104;
      // buat akun manual lalu ulang.
      const created = await req('POST', '/api/finance/accounts', { code: '6104', name: 'Beban Operasional', type: 'expense' })
      expect(created.status).toBe(201)
      const retry = await req('POST', '/api/finance/bank-statements/reconciliation-models', {
        name: 'Biaya Admin Bank', matchText: 'BIAYA ADMIN', accountId: created.json.account.id,
      })
      expect(retry.status).toBe(201)
      await runStatementFlow(retry.json.model.id)
      return
    }
    expect(model.status).toBe(201)
    await runStatementFlow(model.json.model.id)
  }, 90000)

  async function runStatementFlow(modelId: string) {
    const imp = await req('POST', '/api/finance/bank-statements/import', {
      statementNumber: `BST-F7-${Date.now().toString(36)}`,
      periodStart: '2026-01-01', periodEnd: '2026-01-31',
      lines: [{ date: '2026-01-05', description: 'BIAYA ADMIN BANK', amount: '-25000.00' }],
    })
    expect(imp.status).toBe(201)
    const statementId = imp.json.statement.id
    const lineId = imp.json.lines[0].id
    const originalJournalId = imp.json.lines[0].journalEntryId
    expect(originalJournalId).toBeTruthy()

    const sugg = await req('GET', `/api/finance/bank-statements/${statementId}/lines/${lineId}/suggestions`)
    expect(sugg.status).toBe(200)
    expect(sugg.json.modelSuggestions?.[0]?.modelId).toBe(modelId)

    const applied = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${lineId}/apply-model`, { modelId })
    expect(applied.status).toBe(201)
    expect(applied.json.journalEntry.id).toBeTruthy()
    expect(applied.json.journalEntry.id).not.toBe(originalJournalId)

    const detail = await req('GET', `/api/finance/bank-statements/${statementId}`)
    const line = (detail.json.lines ?? []).find((l: any) => l.id === lineId)
    expect(line.journalEntryId).toBe(applied.json.journalEntry.id)
  }

  it('loans: jadwal anuitas, pencairan, bayar cicilan, dobel bayar 409', async () => {
    const loan = await req('POST', '/api/finance/loans', {
      name: 'Kredit Modal Uji', principal: '120000000.00', annualRate: 12, termMonths: 12,
      startDate: '2026-01-01', bankAccountId: cashBId,
    })
    expect(loan.status).toBe(201)
    const loanId = loan.json.loan.id

    const detail = await req('GET', `/api/finance/loans/${loanId}`)
    expect(detail.json.installments).toHaveLength(12)
    const sumPrincipal = detail.json.installments.reduce((a: number, i: any) => a + Number(i.principalAmount), 0)
    expect(sumPrincipal).toBe(120000000)

    const disb = await req('POST', `/api/finance/loans/${loanId}/disburse`, {})
    expect(disb.status).toBe(200)
    expect((await req('POST', `/api/finance/loans/${loanId}/disburse`, {})).status).toBe(409)

    const first = detail.json.installments[0]
    const paid = await req('POST', `/api/finance/loans/${loanId}/installments/${first.id}/pay`, {})
    expect(paid.status).toBe(200)
    expect(Number(paid.json.installment.paidAmount)).toBe(Number(first.totalAmount))
    expect((await req('POST', `/api/finance/loans/${loanId}/installments/${first.id}/pay`, {})).status).toBe(409)

    const list = await req('GET', '/api/finance/loans')
    const row = (list.json.loans as any[]).find((l) => l.id === loanId)
    expect(Number(row.outstandingPrincipal)).toBeLessThan(120000000)
  }, 120000)

  it('follow-up: invoice jatuh tempo terdaftar; send-reminder tanpa SMTP 503', async () => {
    const inv = await req('POST', '/api/finance/invoices', {
      clientId, issueDate: '2026-01-01', dueDate: '2026-01-15', taxRate: 0,
      items: [{ itemName: 'Jasa Follow Up', quantity: 1, unitPrice: 300000 }],
    })
    expect(inv.status).toBe(201)
    expect((await req('POST', `/api/finance/invoices/${inv.json.invoice.id}/status`, { status: 'sent' })).status).toBe(200)

    const fu = await req('GET', '/api/finance/reports/follow-up?asOf=2026-02-01')
    expect(fu.status).toBe(200)
    const found = (fu.json.invoices as any[]).find((i) => i.id === inv.json.invoice.id)
    expect(found).toBeTruthy()
    expect(found.remaining).toBe('300000.00')
    expect(found.daysOverdue).toBe(17)

    const reminder = await req('POST', `/api/finance/invoices/${inv.json.invoice.id}/send-reminder`, { email: 'tt@test.local' })
    if (!process.env.SMTP_HOST) expect(reminder.status).toBe(503)
    else expect([200, 502]).toContain(reminder.status)
  }, 90000)

  it('isolasi tenant: transfer & loans tenant lain tidak terlihat', async () => {
    const loans = await req('GET', '/api/finance/loans', undefined, otherTenantId)
    if (loans.status === 200) expect(loans.json.loans).toHaveLength(0)
    else expect([403, 404]).toContain(loans.status)
    const models = await req('GET', '/api/finance/bank-statements/reconciliation-models', undefined, otherTenantId)
    if (models.status === 200) expect(models.json.models).toHaveLength(0)
    else expect([403, 404]).toContain(models.status)
  }, 60000)
})
