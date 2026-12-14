/**
 * Regression test alur payslip ala Odoo: generate -> tambah work
 * entry manual -> Compute menghitung ulang komponen otomatis
 * (lembur dari entries, potongan cuti tak berbayar, salary
 * attachment berjalan) -> processed -> paid mengurangi sisa
 * pinjaman -> void memulihkannya.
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

describe.skipIf(!hasDb)('payroll compute integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let adminToken = ''
  let empToken = ''
  let adminId = ''
  let empId = ''
  let payrollId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'PayrollCompute Tenant', slug: `pc-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `pc-admin-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin PC',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })
    adminToken = await sign(adminId)

    const [emp] = await db.insert(schema.users).values({
      email: `pc-emp-${stamp}@test.local`, passwordHash: 'x', fullName: 'Karyawan PC',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    empId = emp.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: empId, role: 'admin' })
    empToken = await sign(empId)

    await db.insert(schema.hrContracts).values({
      tenantId, userId: empId, wageBasic: '5500000.00', startDate: '2026-01-01', status: 'open', createdBy: adminId,
    })
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      await db.insert(schema.attendances).values({
        tenantId, userId: empId, attendanceDate: d,
        checkInTime: new Date(`${d}T08:00:00Z`), checkOutTime: new Date(`${d}T17:00:00Z`), status: 'present',
      })
    }
    const [unpaidType] = await db.insert(schema.leaveTypes).values({
      tenantId, name: 'Cuti Tanpa Gaji PC', isPaid: false, totalQuota: 0,
    }).returning()
    await db.insert(schema.leaveRequests).values({
      tenantId, userId: empId, leaveTypeId: unpaidType.id,
      startDate: '2026-12-10', endDate: '2026-12-11', totalDays: 2,
      reason: 'Urusan keluarga', status: 'approved', approvedBy: adminId,
    })
    await db.insert(schema.overtimeRequests).values({
      tenantId, userId: empId, overtimeDate: '2026-12-04',
      startTime: '18:00', endTime: '22:00', totalHours: '4.00', multiplierRate: '1.50',
      status: 'approved', approvedBy: adminId,
    })

    const gen = await req('POST', '/api/hris/payroll/generate', { periodMonth: 12, periodYear: 2026, userId: empId })
    expect(gen.status).toBe(200)
    expect(gen.json.created).toHaveLength(1)
    payrollId = gen.json.created[0].payrollId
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

  it('compute: attachment 400rb terpotong, item manual dipertahankan, work entry manual menambah lembur', async () => {
    const att = await req('POST', '/api/hris/payroll/attachments', {
      userId: empId, name: 'Pinjaman Laptop', totalAmount: '1200000.00', installmentAmount: '400000.00', startDate: '2026-12-01',
    })
    expect(att.status).toBe(201)

    const manual = await req('POST', `/api/hris/payroll/${payrollId}/items`, {
      itemType: 'allowance', itemName: 'Tunjangan Transport Manual', amount: '250000.00',
    })
    expect(manual.status).toBe(201)

    const entry = await req('POST', `/api/hris/payroll/${payrollId}/work-entries`, {
      workType: 'overtime', workDate: '2026-12-05', durationDays: 0, durationHours: 2, amount: '100000.00',
    })
    expect(entry.status).toBe(201)

    const computed = await req('POST', `/api/hris/payroll/${payrollId}/compute`)
    expect(computed.status).toBe(200)
    const items = computed.json.items as any[]
    const overtime = items.find((i) => i.source === 'work_entry' && i.itemType === 'allowance')
    expect(overtime.itemName).toContain('Lembur')
    expect(overtime.amount).toBe('290751.45') // 190751.45 (generate) + 100000 (entry manual)
    const unpaid = items.find((i) => i.itemName === 'Potongan cuti tidak berbayar')
    expect(unpaid.amount).toBe('478260.87') // 2 hari x 5.500.000/23 hari kerja
    const loan = items.find((i) => i.source === 'attachment')
    expect(loan.amount).toBe('400000.00')
    const manualItem = items.find((i) => i.itemName === 'Tunjangan Transport Manual')
    expect(manualItem).toBeTruthy()
    // 5.500.000 + 290.751,45 + 250.000 - 478.260,87 - 400.000
    expect(computed.json.payroll.netSalary).toBe('5162490.58')
  }, 60000)

  it('proses -> paid mengurangi sisa pinjaman; tambah work entry saat processed ditolak; void memulihkan', async () => {
    const processed = await req('PATCH', `/api/hris/payroll/${payrollId}`, { status: 'processed' })
    expect(processed.status).toBe(200)

    const lateEntry = await req('POST', `/api/hris/payroll/${payrollId}/work-entries`, {
      workType: 'attendance', workDate: '2026-12-06', durationDays: 1, durationHours: 0,
    })
    expect(lateEntry.status).toBe(409)

    const paid = await req('PATCH', `/api/hris/payroll/${payrollId}`, { status: 'paid' })
    expect(paid.status).toBe(200)

    const atts = await req('GET', `/api/hris/payroll/attachments?userId=${empId}`)
    expect(atts.status).toBe(200)
    expect(atts.json.attachments[0].remainingAmount).toBe('800000.00')

    const voided = await req('POST', `/api/hris/payroll/${payrollId}/void`, { reason: 'Salah hitung, hitung ulang' })
    expect(voided.status).toBe(200)

    const atts2 = await req('GET', `/api/hris/payroll/attachments?userId=${empId}`)
    expect(atts2.json.attachments[0].remainingAmount).toBe('1200000.00')
    expect(atts2.json.attachments[0].status).toBe('active')
  }, 60000)

  it('karyawan biasa hanya bisa melihat attachment sendiri (403 untuk orang lain)', async () => {
    const other = await req('GET', `/api/hris/payroll/attachments?userId=${adminId}`, undefined, empToken)
    // emp adalah admin tenant di fixture ini sehingga privileged; gunakan user polos baru
    const [plain] = await db.insert(schema.users).values({
      email: `pc-plain-${Date.now().toString(36)}@test.local`, passwordHash: 'x', fullName: 'Plain PC',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    await db.insert(schema.tenantMembers).values({ tenantId, userId: plain.id, role: 'member' })
    const { SignJWT } = await import('jose')
    const envMod = await import('../../../config/env')
    const plainToken = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(plain.id)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    const denied = await req('GET', `/api/hris/payroll/attachments?userId=${empId}`, undefined, plainToken)
    expect(denied.status).toBe(403)
    expect(other.status).toBe(200)
  }, 60000)
})
