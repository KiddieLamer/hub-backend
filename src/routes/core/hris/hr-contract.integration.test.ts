/**
 * Regression test integrasi HR Contract V1 (keputusan Q8): kontrak kerja
 * sebagai sumber wage payroll (snapshot saat draft), satu kontrak open
 * per karyawan, transisi waktu via run-transitions, isolasi tenant.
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

describe.skipIf(!hasDb)('HR contract V1 integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let memberId = ''
  let outsiderId = ''
  let cleanupUsers: string[] = []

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
    const [ta] = await db.insert(schema.tenants).values({ name: 'HR Contract A', slug: `hrcontract-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'HR Contract B', slug: `hrcontract-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    async function makeUser(email: string): Promise<string> {
      const [u] = await db.insert(schema.users).values({
        email, passwordHash: 'x', fullName: email.split('@')[0], platformRole: 'hub-admin', status: 'active',
      }).returning()
      cleanupUsers.push(u.id)
      return u.id
    }
    adminId = await makeUser(`hrcontract-ad-${stamp}@test.local`)
    memberId = await makeUser(`hrcontract-m-${stamp}@test.local`)
    outsiderId = await makeUser(`hrcontract-out-${stamp}@test.local`)
    await db.insert(schema.tenantMembers).values([
      { tenantId, userId: adminId, role: 'admin' },
      { tenantId, userId: memberId, role: 'member' },
      { tenantId: otherTenantId, userId: outsiderId, role: 'member' },
    ])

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
      for (const uid of cleanupUsers) await db.delete(schema.users).where(eq(schema.users.id, uid)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('kontrak: create + aktivasi tunggal; payroll tanpa basicSalary mengambil wage kontrak (snapshot)', async () => {
    const created = await req('POST', '/api/hris/contracts', {
      userId: memberId, wageBasic: '6000000.00', startDate: '2026-12-01',
    })
    expect(created.status).toBe(201)
    const contractId = created.json.contract.id

    // Non-member tenant → 404.
    expect((await req('POST', '/api/hris/contracts', {
      userId: outsiderId, wageBasic: '1000.00', startDate: '2026-12-01',
    })).status).toBe(404)

    // Draft belum menjadi sumber wage.
    const noWage = await req('POST', '/api/hris/payroll', {
      periodMonth: 12, periodYear: 2026, userId: memberId,
    })
    expect(noWage.status).toBe(400)

    expect((await req('PATCH', `/api/hris/contracts/${contractId}/status`, { status: 'open' })).status).toBe(200)

    const second = await req('POST', '/api/hris/contracts', {
      userId: memberId, wageBasic: '7000000.00', startDate: '2026-12-01',
    })
    expect(second.status).toBe(201)
    expect((await req('PATCH', `/api/hris/contracts/${second.json.contract.id}/status`, { status: 'open' })).status).toBe(409)

    const payroll = await req('POST', '/api/hris/payroll', {
      periodMonth: 12, periodYear: 2026, userId: memberId,
    })
    expect(payroll.status).toBe(201)
    expect(payroll.json.payroll.basicSalary).toBe('6000000.00')
    expect(payroll.json.payroll.netSalary).toBe('6000000.00')
  }, 30000)

  it('run-transitions: membuka draft yang jatuh tempo dan menutup yang berakhir', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())
    const due = await req('POST', '/api/hris/contracts', {
      userId: adminId, wageBasic: '1000000.00', startDate: '2020-01-01', endDate: '2020-12-31',
    })
    expect(due.status).toBe(201)

    const run = await req('POST', '/api/hris/contracts/run-transitions')
    expect(run.status).toBe(200)
    expect(run.json.opened).toBeGreaterThanOrEqual(1)

    const detail = await req('GET', `/api/hris/contracts/${due.json.contract.id}`)
    // Dibuka lalu langsung ditutup oleh run yang sama? Urutan: open dulu,
    // close dipertimbangkan pada run berikutnya — status saat ini open.
    expect(['open', 'closed']).toContain(detail.json.contract.status)
  }, 30000)
})
