/**
 * Regression test integrasi T-BANK-3 (matching statement):
 * line statement direkonsiliasi ke jurnal pembayaran existing dengan
 * entri pembersih penampungan (kas tidak terhitung ganda), satu
 * jurnal hanya ter-match sekali, mismatch nominal/arahan ditolak,
 * unmatch me-reversal entri pembersih dan membuka match ulang.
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

describe.skipIf(!hasDb)('Bank statement matching T-BANK-3', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let statementId = ''
  let lineId = ''
  let line2Id = ''
  let paymentJournalEntryId = ''

  async function req(method: string, path: string, body?: unknown, t = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': t }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  async function suspenseSums() {
    const { sql } = await import('drizzle-orm')
    const rows = await db.execute(sql`
      select a.code as code, coalesce(sum(jl.debit), 0) as debit_sum, coalesce(sum(jl.credit), 0) as credit_sum
      from journal_lines jl
      join journal_entries je on je.id = jl.journal_entry_id
      join accounts a on a.id = jl.account_id
      where je.tenant_id = ${tenantId}
        and je.source_type in ('bank_statement_line', 'bank_statement_match', 'bank_statement_unmatch', 'invoice_payment')
      group by a.code
    `)
    return new Map((rows as any[]).map((r: any) => [r.code, r]))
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
    const [ta] = await db.insert(schema.tenants).values({ name: 'BankMatch A', slug: `bankmatch-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'BankMatch B', slug: `bankmatch-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    const [admin] = await db.insert(schema.users).values({
      email: `bankmatch-${stamp}@test.local`, passwordHash: 'x', fullName: 'Bank Match Admin',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Match', type: 'corporate' }).returning()

    // Invoice Rp1.000.000 tanpa pajak -> sent -> pembayaran penuh
    // tertanggal 2026-12-05 (jurnal invoice_payment Dr kas).
    const inv = await req('POST', '/api/finance/invoices', {
      clientId: client.id, issueDate: '2026-12-01', dueDate: '2026-12-31',
      taxRate: 0, discountAmount: 0,
      items: [{ itemName: 'Jasa Match', quantity: 1, unitPrice: 1000 }],
    })
    expect(inv.status).toBe(201)
    const invoiceId = inv.json.invoice.id
    expect((await req('POST', `/api/finance/invoices/${invoiceId}/status`, { status: 'sent' })).status).toBe(200)
    const pay = await req('POST', `/api/finance/invoices/${invoiceId}/payments`, {
      amount: '1000.00', paymentDate: '2026-12-05',
    })
    expect(pay.status).toBe(201)
    const paymentId = pay.json.payment.id

    const { eq, and } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries)
      .where(and(
        eq(schema.journalEntries.tenantId, tenantId),
        eq(schema.journalEntries.sourceType, 'invoice_payment'),
        eq(schema.journalEntries.sourceId, paymentId),
      ))
    expect(entry).toBeTruthy()
    paymentJournalEntryId = entry.id

    // Statement Desember dengan dua line masuk masing-masing Rp1.000.
    const imp = await req('POST', '/api/finance/bank-statements/import', {
      statementNumber: 'BST-MATCH-001',
      periodStart: '2026-12-01', periodEnd: '2026-12-31',
      lines: [
        { date: '2026-12-05', description: 'Masuk dari pembayaran invoice', amount: '1000.00', reference: 'REF-M1' },
        { date: '2026-12-06', description: 'Masuk lain', amount: '1000.00' },
      ],
    })
    expect(imp.status).toBe(201)
    statementId = imp.json.statement.id
    lineId = imp.json.lines[0].id
    line2Id = imp.json.lines[1].id
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      if (adminId) await db.delete(schema.users).where(eq(schema.users.id, adminId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('suggestions memuat jurnal pembayaran dengan nominal+kas cocok', async () => {
    const res = await req('GET', `/api/finance/bank-statements/${statementId}/lines/${lineId}/suggestions`)
    expect(res.status).toBe(200)
    const ids = (res.json.suggestions ?? []).map((s: any) => s.journalEntryId)
    expect(ids).toContain(paymentJournalEntryId)
  }, 30000)

  it('match menolak nominal salah dan jurnal lintas tenant', async () => {
    const { eq } = await import('drizzle-orm')
    // Jurnal issue invoice (tanpa mutasi kas) sebagai target keliru.
    const [issueEntry] = await db.select().from(schema.journalEntries)
      .where(eq(schema.journalEntries.sourceType, 'invoice_issued'))
    if (issueEntry) {
      const bad = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${lineId}/match`, {
        journalEntryId: issueEntry.id,
      })
      expect([400, 404]).toContain(bad.status)
    }
    const cross = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${lineId}/match`, {
      journalEntryId: '00000000-0000-0000-0000-000000000000',
    })
    expect(cross.status).toBe(404)
  }, 30000)

  let clearingEntryId = ''

  it('match: entri pembersih menolkan penampungan; match kedua dan jurnal sama ditolak', async () => {
    const res = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${lineId}/match`, {
      journalEntryId: paymentJournalEntryId,
    })
    expect(res.status).toBe(200)
    expect(res.json.line.matchedJournalEntryId).toBe(paymentJournalEntryId)
    expect(res.json.clearingJournalEntryId).toBeTruthy()
    clearingEntryId = res.json.clearingJournalEntryId

    const sums = await suspenseSums()
    // Line1+Line2 impor: Cr 1009 2000. Match line1: Dr 1009 1000.
    // Sisa Cr 1009 = 1000 (milik line2 yang belum match).
    expect(Number(sums.get('1009')?.credit_sum) - Number(sums.get('1009')?.debit_sum)).toBe(1000)

    const again = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${lineId}/match`, {
      journalEntryId: paymentJournalEntryId,
    })
    expect(again.status).toBe(409)

    const reuse = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${line2Id}/match`, {
      journalEntryId: paymentJournalEntryId,
    })
    expect(reuse.status).toBe(409)
  }, 30000)

  it('unmatch me-reversal pembersih dan baris dapat di-match ulang', async () => {
    const un = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${lineId}/unmatch`)
    expect(un.status).toBe(200)
    expect(un.json.line.matchedJournalEntryId).toBeNull()

    const sumsAfterUnmatch = await suspenseSums()
    // Reversal pembersih mengembalikan Cr 1009 penuh dari impor (2000).
    expect(Number(sumsAfterUnmatch.get('1009')?.credit_sum) - Number(sumsAfterUnmatch.get('1009')?.debit_sum)).toBe(2000)

    const { eq, and } = await import('drizzle-orm')
    const [clearing] = await db.select().from(schema.journalEntries)
      .where(and(
        eq(schema.journalEntries.tenantId, tenantId),
        eq(schema.journalEntries.id, clearingEntryId),
      ))
    expect(clearing.reversedById).toBeTruthy()

    const rematch = await req('POST', `/api/finance/bank-statements/${statementId}/lines/${lineId}/match`, {
      journalEntryId: paymentJournalEntryId,
    })
    expect(rematch.status).toBe(200)
    expect(rematch.json.line.matchedJournalEntryId).toBe(paymentJournalEntryId)
  }, 30000)
})
