/**
 * Regression test integrasi T-BANK-2 (impor bank statement):
 * impor transaksional memposting setiap line ke akun penampungan
 * `1009` lawan akun kas `1001`, nomor statement duplikat ditolak 409
 * tanpa posting ganda, validasi periode/nominal nol, nomor
 * ter-generate dari sequence, dan isolasi tenant.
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

describe.skipIf(!hasDb)('Bank statement import T-BANK-2', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let statementId = ''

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
    const [ta] = await db.insert(schema.tenants).values({ name: 'BankSt A', slug: `bankst-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'BankSt B', slug: `bankst-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    const [admin] = await db.insert(schema.users).values({
      email: `bankst-${stamp}@test.local`, passwordHash: 'x', fullName: 'Bank Stmt Admin',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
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

  const payload = {
    statementNumber: 'BST-UJI-001',
    bankName: 'Bank Uji',
    accountNumber: '1234-5678',
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
    sourceFileName: 'mutasi-des2026.csv',
    lines: [
      { date: '2026-12-03', description: 'Transfer masuk customer A', amount: '1000000.00', reference: 'REF-A' },
      { date: '2026-12-05', description: 'Pembayaran vendor', amount: '-250000.00' },
      { date: '2026-12-10', description: 'Transfer masuk customer B', amount: '500000.00' },
    ],
  }

  it('impor: statement + 3 line terposting ke penampungan 1009 lawan kas 1001', async () => {
    const res = await req('POST', '/api/finance/bank-statements/import', payload)
    expect(res.status).toBe(201)
    statementId = res.json.statement.id
    expect(res.json.statement.statementNumber).toBe('BST-UJI-001')
    expect(res.json.lines).toHaveLength(3)
    for (const line of res.json.lines) expect(line.journalEntryId).toBeTruthy()

    const { eq, and, sql } = await import('drizzle-orm')
    const rows = await db.execute(sql`
      select a.code as code, coalesce(sum(jl.debit), 0) as debit_sum, coalesce(sum(jl.credit), 0) as credit_sum
      from journal_lines jl
      join journal_entries je on je.id = jl.journal_entry_id
      join accounts a on a.id = jl.account_id
      where je.tenant_id = ${tenantId} and je.source_type = 'bank_statement_line'
      group by a.code
    `)
    const byCode = new Map((rows as any[]).map((r: any) => [r.code, r]))
    // Masuk 1.500.000: Dr kas / Cr 1009. Keluar 250.000: Dr 1009 / Cr kas.
    expect(Number(byCode.get('1009')?.credit_sum)).toBe(1500000)
    expect(Number(byCode.get('1009')?.debit_sum)).toBe(250000)
    expect(Number(byCode.get('1001')?.debit_sum)).toBe(1500000)
    expect(Number(byCode.get('1001')?.credit_sum)).toBe(250000)

    const detail = await req('GET', `/api/finance/bank-statements/${statementId}`)
    expect(detail.status).toBe(200)
    expect(detail.json.lines).toHaveLength(3)
    expect(detail.json.lines[0].amount).toBe('1000000.00')

    const [audit] = await db.select({ value: (await import('drizzle-orm')).count() })
      .from(schema.systemAuditLogs)
      .where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, 'bank_statement.import')))
    expect(Number((audit as any).value)).toBeGreaterThanOrEqual(1)
  }, 30000)

  it('duplikat nomor statement ditolak 409 tanpa posting ganda; validasi menolak yang tidak valid', async () => {
    const dup = await req('POST', '/api/finance/bank-statements/import', payload)
    expect(dup.status).toBe(409)

    const list = await req('GET', '/api/finance/bank-statements')
    const mine = (list.json.statements ?? []).filter((s: any) => s.statementNumber === 'BST-UJI-001')
    expect(mine).toHaveLength(1)
    expect(mine[0].lineCount).toBe(3)
    expect(mine[0].totalAmount).toBe('1250000.00')

    const zero = await req('POST', '/api/finance/bank-statements/import', {
      periodStart: '2026-12-01', periodEnd: '2026-12-31',
      lines: [{ date: '2026-12-02', description: 'Nol', amount: '0.00' }],
    })
    expect(zero.status).toBe(400)

    const outside = await req('POST', '/api/finance/bank-statements/import', {
      periodStart: '2026-12-01', periodEnd: '2026-12-31',
      lines: [{ date: '2026-11-30', description: 'Di luar periode', amount: '100.00' }],
    })
    expect(outside.status).toBe(400)

    const badPeriod = await req('POST', '/api/finance/bank-statements/import', {
      periodStart: '2026-12-31', periodEnd: '2026-12-01',
      lines: [{ date: '2026-12-15', description: 'Periode terbalik', amount: '100.00' }],
    })
    expect(badPeriod.status).toBe(400)
  }, 30000)

  it('nomor ter-generate dari sequence BST bila tidak diberikan; isolasi tenant 404', async () => {
    const gen = await req('POST', '/api/finance/bank-statements/import', {
      periodStart: '2027-01-01', periodEnd: '2027-01-31',
      lines: [{ date: '2027-01-05', description: 'Mutasi Januari', amount: '75000.00' }],
    })
    expect(gen.status).toBe(201)
    expect(gen.json.statement.statementNumber).toMatch(/^BST-\d{4}-\d{2}-\d{3}$/)

    const cross = await req('GET', `/api/finance/bank-statements/${statementId}`, undefined, otherTenantId)
    expect(cross.status).toBe(404)
  }, 30000)

  it('impor CSV gaya bank lokal: titik koma, DD/MM/YYYY, desimal koma, debit/kredit terpisah', async () => {
    const csvText = [
      'Tanggal;Keterangan;Debit;Kredit;Saldo',
      '03/01/2027;"Transfer masuk, customer C";0,00;2.500.000,00;12.500.000,00',
      '04/01/2027;Biaya admin;15.000,00;;12.485.000,00',
    ].join('\n')

    const res = await req('POST', '/api/finance/bank-statements/import', {
      statementNumber: 'BST-CSV-001',
      bankName: 'Bank Uji CSV',
      periodStart: '2027-01-01',
      periodEnd: '2027-01-31',
      sourceFileName: 'mutasi-jan2027.csv',
      csvText,
    })
    expect(res.status).toBe(201)
    expect(res.json.lines).toHaveLength(2)
    expect(res.json.lines[0].lineDate).toBe('2027-01-03')
    expect(res.json.lines[0].description).toContain('customer C')
    expect(res.json.lines[0].amount).toBe('2500000.00')
    expect(res.json.lines[1].amount).toBe('-15000.00')

    const badCsv = await req('POST', '/api/finance/bank-statements/import', {
      periodStart: '2027-02-01', periodEnd: '2027-02-28',
      csvText: 'Tanggal;Keterangan;Jumlah\n32/13/2027;Rusak;100,00',
    })
    expect(badCsv.status).toBe(400)
    expect(badCsv.json.error).toContain('Baris 2')
  }, 30000)
})
