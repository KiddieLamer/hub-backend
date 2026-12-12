/**
 * Regression test integrasi Recurrence Kontrak Partner (T-REC-1..3):
 * seeding next_billing_date saat aktivasi (R3), run-recurrence
 * menghasilkan satu invoice periode terbaru dengan audit drift (R5),
 * besaran = sisa nilai kontrak tervalidasi server (R2), kontrak
 * belum jatuh tempo/suspended dilewati, dan dua run konkuren hanya
 * menghasilkan satu invoice per kontrak.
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

function addMonths(ymdStr: string, months: number): string {
  const [y, m, d] = ymdStr.split('-').map(Number)
  const dt = new Date(y, m - 1 + months, 1)
  const lastDay = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate()
  return ymd(new Date(dt.getFullYear(), dt.getMonth(), Math.min(d, lastDay)))
}

describe.skipIf(!hasDb)('Partner contract recurrence T-REC', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let adminId = ''
  let clientId = ''
  const today = ymd(new Date())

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

  async function makeContract(opts: {
    title: string; value: string; billingType?: string; billingInterval?: string; startDate?: string
  }): Promise<string> {
    const created = await req('POST', '/api/finance/partner-contracts', {
      clientId, title: opts.title, contractValue: opts.value,
      billingType: opts.billingType ?? 'fixed',
      ...(opts.billingInterval ? { billingInterval: opts.billingInterval } : {}),
      ...(opts.startDate ? { startDate: opts.startDate } : {}),
    })
    expect(created.status).toBe(201)
    return created.json.contract.id
  }

  async function activate(id: string) {
    expect((await req('PATCH', `/api/finance/partner-contracts/${id}/status`, { status: 'active' })).status).toBe(200)
  }

  async function getContract(id: string) {
    const res = await req('GET', `/api/finance/partner-contracts?clientId=${clientId}`)
    return (res.json.contracts ?? []).find((c: any) => c.id === id)
  }

  async function setNextBilling(id: string, date: string | null) {
    const { eq } = await import('drizzle-orm')
    await db.update(schema.partnerContracts).set({ nextBillingDate: date }).where(eq(schema.partnerContracts.id, id))
  }

  async function invoicesOf(contractId: string): Promise<number> {
    const { eq, count } = await import('drizzle-orm')
    const [row] = await db.select({ value: count() }).from(schema.invoices)
      .where(eq(schema.invoices.partnerContractId, contractId))
    return Number(row.value)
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Recurrence', slug: `trec-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `trec-${stamp}@test.local`, passwordHash: 'x', fullName: 'Recurrence Admin',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Recurrence', type: 'corporate' }).returning()
    clientId = client.id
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

  it('aktivasi: kontrak recurring ter-seed nextBillingDate dari startDate; fixed tetap null', async () => {
    const recId = await makeContract({ title: 'Recurring Seed', value: '1200000.00', billingType: 'recurring', billingInterval: 'monthly', startDate: '2026-12-01' })
    await activate(recId)
    const rec = await getContract(recId)
    expect(rec.nextBillingDate).toBe('2026-12-01')
    expect(rec.billingInterval).toBe('monthly')

    const fixedId = await makeContract({ title: 'Fixed Polos', value: '500000.00', startDate: '2026-12-01' })
    await activate(fixedId)
    const fixed = await getContract(fixedId)
    expect(fixed.nextBillingDate).toBeNull()
  }, 30000)

  it('due: satu invoice periode terbaru + audit drift 3 periode terlewat (R5); sisa penuh tertagih (R2)', async () => {
    const id = await makeContract({ title: 'Recurring Drift', value: '3000000.00', billingType: 'recurring', billingInterval: 'monthly', startDate: addMonths(today, -3) })
    await activate(id)
    await setNextBilling(id, addMonths(today, -3))

    const run = await req('POST', '/api/finance/partner-contracts/run-recurrence')
    expect(run.status).toBe(200)
    const result = (run.json.results ?? []).find((r: any) => r.id === id)
    expect(result?.ok).toBe(true)
    expect(result?.driftPeriods).toBe(3)
    expect(result?.periodDate).toBe(today)

    expect(await invoicesOf(id)).toBe(1)
    const contract = await getContract(id)
    expect(contract.billedAmount).toBe('3000000.00')
    // Sisa habis (R2: tagihan = sisa penuh) -> jadwal dimatikan.
    expect(contract.nextBillingDate).toBeNull()
    expect(contract.lastGeneratedDate).toBe(today)

    const { eq, and } = await import('drizzle-orm')
    const audits = await db.select().from(schema.systemAuditLogs)
      .where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, 'contract.recurrence_generate')))
    const mine = audits.filter((a: any) => a.recordId === id)
    expect(mine.length).toBe(1)
    // newValues tersimpan sebagai teks JSON (kolom text di system_audit_logs).
    const parsed = typeof mine[0].newValues === 'string' ? JSON.parse(mine[0].newValues) : mine[0].newValues
    expect(parsed.driftPeriods).toBe(3)
    expect(parsed.periodDate).toBe(today)
  }, 30000)

  it('belum due dan suspended dilewati tanpa invoice', async () => {
    const futureId = await makeContract({ title: 'Belum Due', value: '1000000.00', billingType: 'recurring', billingInterval: 'yearly', startDate: '2027-06-01' })
    await activate(futureId)
    await setNextBilling(futureId, addMonths(today, 3))

    const suspendedId = await makeContract({ title: 'Due Tapi Suspended', value: '1000000.00', billingType: 'recurring', billingInterval: 'monthly', startDate: today })
    await activate(suspendedId)
    await setNextBilling(suspendedId, today)
    expect((await req('PATCH', `/api/finance/partner-contracts/${suspendedId}/status`, { status: 'suspended' })).status).toBe(200)

    const run = await req('POST', '/api/finance/partner-contracts/run-recurrence')
    expect(run.status).toBe(200)
    const ids = (run.json.results ?? []).map((r: any) => r.id)
    expect(ids).not.toContain(futureId)
    expect(ids).not.toContain(suspendedId)
    expect(await invoicesOf(futureId)).toBe(0)
    expect(await invoicesOf(suspendedId)).toBe(0)
    const suspended = await getContract(suspendedId)
    expect(suspended.billedAmount).toBe('0.00')
  }, 30000)

  it('race: dua run-recurrence konkuren menghasilkan tepat satu invoice', async () => {
    const id = await makeContract({ title: 'Race Recurrence', value: '2000000.00', billingType: 'recurring', billingInterval: 'quarterly', startDate: today })
    await activate(id)
    await setNextBilling(id, today)

    const [r1, r2] = await Promise.all([
      req('POST', '/api/finance/partner-contracts/run-recurrence'),
      req('POST', '/api/finance/partner-contracts/run-recurrence'),
    ])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(await invoicesOf(id)).toBe(1)
    const contract = await getContract(id)
    expect(contract.billedAmount).toBe('2000000.00')
  }, 30000)
})
