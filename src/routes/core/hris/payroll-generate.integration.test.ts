/**
 * Regression test payroll generate (Work Entries ala Odoo):
 * payslip draft dibuat dari kontrak open + komponen otomatis
 * lembur disetujui & potongan cuti tidak berbayar; work entries
 * attendance/leave/overtime tercatat; generate ulang di-skip;
 * user biasa tidak bisa generate untuk orang lain.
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

describe.skipIf(!hasDb)('payroll generate integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let adminToken = ''
  let empToken = ''
  let adminId = ''
  let empId = ''

  async function req(method: string, path: string, body?: unknown, tok = adminToken) {
    const headers: Record<string, string> = { Authorization: `Bearer ${tok}`, 'X-Tenant-ID': tenantId }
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

    const sign = (id: string) => new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(id)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'PayrollGen Tenant', slug: `pg-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `pg-admin-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin PG',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })
    adminToken = await sign(adminId)

    const [emp] = await db.insert(schema.users).values({
      email: `pg-emp-${stamp}@test.local`, passwordHash: 'x', fullName: 'Karyawan PG',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    empId = emp.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: empId, role: 'admin' })
    empToken = await sign(empId)

    // Kontrak open: wage dasar 5.500.000
    await db.insert(schema.hrContracts).values({
      tenantId, userId: empId, wageBasic: '5500000.00', startDate: '2026-01-01', status: 'open', createdBy: adminId,
    })

    // Kehadiran: Sen 1, Sel 2, Rab 3 Des 2026 (check-in terisi)
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      await db.insert(schema.attendances).values({
        tenantId, userId: empId, attendanceDate: d,
        checkInTime: new Date(`${d}T08:00:00Z`), checkOutTime: new Date(`${d}T17:00:00Z`), status: 'present',
      })
    }

    // Tipe cuti tak berbayar + pengajuan disetujui 2 hari kerja (Kam–Jum 10–11 Des 2026)
    const [unpaidType] = await db.insert(schema.leaveTypes).values({
      tenantId, name: 'Cuti Tanpa Gaji', isPaid: false, totalQuota: 0,
    }).returning()
    await db.insert(schema.leaveRequests).values({
      tenantId, userId: empId, leaveTypeId: unpaidType.id,
      startDate: '2026-12-10', endDate: '2026-12-11', totalDays: 2,
      reason: 'Urusan keluarga', status: 'approved', approvedBy: adminId,
    })

    // Lembur disetujui: 4 jam @1.5, amount kosong (dihitung dari wage/173)
    await db.insert(schema.overtimeRequests).values({
      tenantId, userId: empId, overtimeDate: '2026-12-04',
      startTime: '18:00', endTime: '22:00', totalHours: '4.00', multiplierRate: '1.50',
      status: 'approved', approvedBy: adminId,
    })
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (adminId) await db.delete(schema.users).where(eq(schema.users.id, adminId)).catch(() => {})
      if (empId) await db.delete(schema.users).where(eq(schema.users.id, empId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('generate: payslip draft dari kontrak + work entries 5 baris + item lembur & potongan cuti', async () => {
    const gen = await req('POST', '/api/hris/payroll/generate', { periodMonth: 12, periodYear: 2026, userId: empId })
    expect(gen.status).toBe(200)
    expect(gen.json.created).toHaveLength(1)
    expect(gen.json.created[0].workEntries).toBe(5)
    expect(gen.json.created[0].items).toBe(2)
    const payrollId = gen.json.created[0].payrollId

    const detail = await req('GET', `/api/hris/payroll/${payrollId}`)
    expect(detail.status).toBe(200)
    expect(detail.json.payroll.basicSalary).toBe('5500000.00')
    expect(detail.json.workEntries).toHaveLength(5)
    const byType = (t: string) => detail.json.workEntries.filter((w: any) => w.workType === t)
    expect(byType('attendance')).toHaveLength(3)
    expect(byType('leave_unpaid')).toHaveLength(1)
    expect(Number(byType('leave_unpaid')[0].durationDays)).toBe(2)
    expect(byType('overtime')).toHaveLength(1)

    const overtimeItem = detail.json.items.find((i: any) => i.itemType === 'allowance')
    expect(overtimeItem.itemName).toContain('Lembur')
    // 5.500.000/173 * 4 * 1.5 = 190.751,45
    expect(overtimeItem.amount).toBe('190751.45')

    const deduction = detail.json.items.find((i: any) => i.itemType === 'deduction')
    expect(deduction).toBeTruthy()
    expect(Number(deduction.amount)).toBeGreaterThan(0)
    expect(Number(detail.json.payroll.netSalary)).toBeCloseTo(5500000 + 190751.45 - Number(deduction.amount), 2)
  }, 60000)

  it('generate ulang periode yang sama: di-skip, bukan duplikat', async () => {
    const gen = await req('POST', '/api/hris/payroll/generate', { periodMonth: 12, periodYear: 2026, userId: empId })
    expect(gen.status).toBe(200)
    expect(gen.json.created).toHaveLength(0)
    expect(gen.json.skipped.some((s: any) => s.userId === empId && /sudah ada/.test(s.reason))).toBe(true)
  }, 30000)

  it('karyawan biasa tidak bisa generate payroll orang lain (403)', async () => {
    const [plain] = await db.insert(schema.users).values({
      email: `pg-plain-${Date.now().toString(36)}@test.local`, passwordHash: 'x', fullName: 'Plain PG',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    await db.insert(schema.tenantMembers).values({ tenantId, userId: plain.id, role: 'member' })
    const { SignJWT } = await import('jose')
    const envMod = await import('../../../config/env')
    const plainToken = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(plain.id)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    const gen = await req('POST', '/api/hris/payroll/generate', { periodMonth: 11, periodYear: 2026, userId: adminId }, plainToken)
    expect(gen.status).toBe(403)
  }, 30000)
})
