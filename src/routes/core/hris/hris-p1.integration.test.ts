/**
 * Regression test integrasi P1-hris-audit: tulis payroll_items dengan
 * recompute total server, pembuatan payroll untuk karyawan lain oleh
 * admin, dan snapshot nilai lembur saat approve.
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

describe.skipIf(!hasDb)('P1-hris-audit integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId: string
  let otherTenantId: string
  let tokenAdmin = ''
  let tokenEmp2 = ''
  let tokenPlain = ''
  let adminId = ''
  let emp2Id = ''
  let otherUserId = ''
  let cleanupUserIds: string[] = []

  async function req(method: string, path: string, body?: unknown, token = tokenAdmin, tenant = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tenant }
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P1 HRIS Test', slug: `p1hris-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P1 HRIS Other', slug: `p1hris-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    async function makeUser(email: string, hubAdmin: boolean): Promise<string> {
      const [u] = await db.insert(schema.users).values({
        email, passwordHash: 'x', fullName: email.split('@')[0],
        platformRole: hubAdmin ? 'hub-admin' : null, status: 'active',
      }).returning()
      cleanupUserIds.push(u.id)
      return u.id
    }

    adminId = await makeUser(`p1hris-ad-${stamp}@test.local`, true)
    emp2Id = await makeUser(`p1hris-e2-${stamp}@test.local`, true)
    const plainId = await makeUser(`p1hris-pl-${stamp}@test.local`, false)
    otherUserId = await makeUser(`p1hris-ot-${stamp}@test.local`, false)

    await db.insert(schema.tenantMembers).values([
      { tenantId, userId: adminId, role: 'admin' },
      { tenantId, userId: emp2Id, role: 'member' },
      { tenantId, userId: plainId, role: 'member' },
      { tenantId: otherTenantId, userId: otherUserId, role: 'member' },
    ])

    async function sign(uid: string): Promise<string> {
      return new SignJWT({})
        .setProtectedHeader({ alg: 'HS256' }).setSubject(uid)
        .setIssuedAt().setExpirationTime('1h')
        .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    }
    tokenAdmin = await sign(adminId)
    tokenEmp2 = await sign(emp2Id)
    tokenPlain = await sign(plainId)
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      for (const uid of cleanupUserIds) {
        await db.delete(schema.users).where(eq(schema.users.id, uid)).catch(() => {})
      }
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('snapshot lembur: dihitung dari profil saat approve dan tak berubah setelah profil berubah', async () => {
    const prof = await req('POST', '/api/hris/payroll/profile', { basicSalary: '3460000.00' }, tokenEmp2)
    expect(prof.status).toBe(200)

    const ot = await req('POST', '/api/hris/overtime', {
      overtimeDate: '2026-03-10', startTime: '17:00', endTime: '19:30', totalHours: 2.5, multiplierRate: 1.5,
    }, tokenEmp2)
    expect(ot.status).toBe(201)
    const otId = ot.json.overtimeRequest.id

    const approved = await req('PATCH', `/api/hris/overtime/${otId}/approve`, undefined, tokenAdmin)
    expect(approved.status).toBe(200)
    // 3460000/173 = 20000 per jam; 2.5 × 1.5 × 20000 = 75000.
    expect(approved.json.overtimeRequest.amount).toBe('75000.00')

    const prof2 = await req('POST', '/api/hris/payroll/profile', { basicSalary: '1730000.00' }, tokenEmp2)
    expect(prof2.status).toBe(200)

    const list = await req('GET', '/api/hris/overtime', undefined, tokenEmp2)
    const row = (list.json.overtimeRequests ?? []).find((r: any) => r.id === otId)
    expect(row?.amount).toBe('75000.00')
  }, 30000)

  it('admin membuat payroll karyawan lain; non-admin 403; target luar tenant 404', async () => {
    const created = await req('POST', '/api/hris/payroll', {
      periodMonth: 5, periodYear: 2026, basicSalary: '3000000.00', userId: emp2Id,
    })
    expect(created.status).toBe(201)
    expect(created.json.payroll.userId).toBe(emp2Id)

    const plain = await req('POST', '/api/hris/payroll', {
      periodMonth: 6, periodYear: 2026, basicSalary: '1000.00', userId: emp2Id,
    }, tokenPlain)
    expect(plain.status).toBe(403)

    const cross = await req('POST', '/api/hris/payroll', {
      periodMonth: 6, periodYear: 2026, basicSalary: '1000.00', userId: otherUserId,
    })
    expect(cross.status).toBe(404)
  }, 30000)

  it('payroll_items: tulis memicu recompute total; terkunci setelah processed', async () => {
    const list = await req('GET', '/api/hris/payroll/all?month=5&year=2026')
    const payroll = (list.json.payrolls ?? []).find((p: any) => p.userId === emp2Id)
    expect(payroll).toBeTruthy()
    const payrollId = payroll.id

    const allow = await req('POST', `/api/hris/payroll/${payrollId}/items`, {
      itemType: 'allowance', itemName: 'Tunjangan Transport', amount: '500000.00',
    })
    expect(allow.status).toBe(201)

    let detail = await req('GET', `/api/hris/payroll/${payrollId}`)
    expect(detail.json.payroll.totalAllowances).toBe('500000.00')
    expect(detail.json.payroll.netSalary).toBe('3500000.00')

    const ded = await req('POST', `/api/hris/payroll/${payrollId}/items`, {
      itemType: 'deduction', itemName: 'Kasbon', amount: '300000.00',
    })
    expect(ded.status).toBe(201)
    const dedId = ded.json.payrollItem.id

    detail = await req('GET', `/api/hris/payroll/${payrollId}`)
    expect(detail.json.payroll.netSalary).toBe('3200000.00')

    const patched = await req('PATCH', `/api/hris/payroll/${payrollId}/items/${dedId}`, { amount: '400000.00' })
    expect(patched.status).toBe(200)

    detail = await req('GET', `/api/hris/payroll/${payrollId}`)
    expect(detail.json.payroll.totalDeductions).toBe('400000.00')
    expect(detail.json.payroll.netSalary).toBe('3100000.00')

    const over = await req('POST', `/api/hris/payroll/${payrollId}/items`, {
      itemType: 'deduction', itemName: 'Berlebihan', amount: '9999999.00',
    })
    expect(over.status).toBe(400)

    const del = await req('DELETE', `/api/hris/payroll/${payrollId}/items/${dedId}`)
    expect(del.status).toBe(200)
    detail = await req('GET', `/api/hris/payroll/${payrollId}`)
    expect(detail.json.payroll.netSalary).toBe('3500000.00')

    const processed = await req('PATCH', `/api/hris/payroll/${payrollId}`, { status: 'processed' })
    expect(processed.status).toBe(200)
    const lateItem = await req('POST', `/api/hris/payroll/${payrollId}/items`, {
      itemType: 'allowance', itemName: 'Terlambat', amount: '1.00',
    })
    expect(lateItem.status).toBe(409)
  }, 30000)

  it('items payroll tenant lain tidak terjangkau (404)', async () => {
    const list = await req('GET', '/api/hris/payroll/all?month=5&year=2026')
    const payroll = (list.json.payrolls ?? []).find((p: any) => p.userId === emp2Id)
    const cross = await req('POST', `/api/hris/payroll/${payroll.id}/items`, {
      itemType: 'allowance', itemName: 'Lintas', amount: '1.00',
    }, tokenAdmin, otherTenantId)
    expect(cross.status).toBe(404)
  }, 30000)
})
