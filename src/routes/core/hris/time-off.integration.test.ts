/**
 * Regression test Time Off (ala Odoo): hari kerja server-side,
 * alokasi jatah per karyawan + saldo (taken/reserved/remaining),
 * enforcement saldo saat buat & approve, fallback kuota global
 * bila belum ada alokasi, dan daftar management.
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

describe.skipIf(!hasDb)('time off integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let adminToken = ''
  let empToken = ''
  let adminId = ''
  let empId = ''
  let typeId = ''
  let quotaTypeId = ''

  async function req(method: string, path: string, body?: unknown, tok = empToken) {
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

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'TimeOff Tenant', slug: `to-${stamp}` }).returning()
    tenantId = tenant.id

    const sign = (id: string) => new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(id)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [admin] = await db.insert(schema.users).values({
      email: `to-admin-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin TO',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })
    adminToken = await sign(adminId)

    const [emp] = await db.insert(schema.users).values({
      email: `to-emp-${stamp}@test.local`, passwordHash: 'x', fullName: 'Karyawan TO',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    empId = emp.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: empId, role: 'admin' })
    empToken = await sign(empId)

    const t1 = await req('POST', '/api/hris/leaves/types', { name: 'Cuti Tahunan', isPaid: true, totalQuota: 12 }, adminToken)
    expect(t1.status).toBe(201)
    typeId = t1.json.leaveType.id
    const t2 = await req('POST', '/api/hris/leaves/types', { name: 'Cuti Khusus', isPaid: true, totalQuota: 2 }, adminToken)
    expect(t2.status).toBe(201)
    quotaTypeId = t2.json.leaveType.id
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

  let firstRequestId = ''

  it('hari kerja: Jumat–Senin = 2 hari kerja; rentang weekend-only ditolak 400', async () => {
    const weekend = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId: typeId, startDate: '2026-12-19', endDate: '2026-12-20', totalDays: 2, reason: 'Weekend saja',
    })
    expect(weekend.status).toBe(400)

    const created = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId: typeId, startDate: '2026-12-18', endDate: '2026-12-21', totalDays: 99, reason: 'Libur akhir tahun',
    })
    expect(created.status).toBe(201)
    expect(created.json.leaveRequest.totalDays).toBe(2)
    firstRequestId = created.json.leaveRequest.id
  }, 30000)

  it('alokasi 5 hari: saldo reserved mengurangi sisa; request berlebih ditolak 409', async () => {
    const alloc = await req('POST', '/api/hris/leaves/allocations', {
      userId: empId, leaveTypeId: typeId, year: 2026, allocatedDays: 5,
    }, adminToken)
    expect(alloc.status).toBe(201)

    const bal = await req('GET', `/api/hris/leaves/balances?year=2026`)
    expect(bal.status).toBe(200)
    const row = (bal.json.balances ?? []).find((b: any) => b.leaveTypeId === typeId)
    expect(row.mode).toBe('allocation')
    expect(row.limit).toBe(5)
    expect(row.reserved).toBe(2)
    expect(row.remaining).toBe(3)

    // Selasa–Jumat minggu berikutnya = 4 hari kerja > sisa 3
    const over = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId: typeId, startDate: '2026-12-22', endDate: '2026-12-25', totalDays: 4, reason: 'Terlalu panjang',
    })
    expect(over.status).toBe(409)
  }, 30000)

  it('approve mengurangi saldo (taken); daftar management memuat pengajuan; saldo orang lain ditolak employee biasa', async () => {
    const approved = await req('PATCH', `/api/hris/leaves/requests/${firstRequestId}/approve`, undefined, adminToken)
    expect(approved.status).toBe(200)
    expect(approved.json.leaveRequest.status).toBe('approved')

    const bal = await req('GET', `/api/hris/leaves/balances?year=2026`)
    const row = (bal.json.balances ?? []).find((b: any) => b.leaveTypeId === typeId)
    expect(row.taken).toBe(2)
    expect(row.remaining).toBe(3)

    // Member polos tanpa permission hris:read ditolak middleware (403)
    // sebelum handler — saldo orang lain tidak bisa diintip.
    const plain = await db.insert(schema.users).values({
      email: `to-plain-${Date.now().toString(36)}@test.local`, passwordHash: 'x', fullName: 'Plain TO',
      platformRole: null, status: 'active', currentTenantId: tenantId,
    }).returning()
    await db.insert(schema.tenantMembers).values({ tenantId, userId: plain[0].id, role: 'member' })
    const { SignJWT } = await import('jose')
    const envMod = await import('../../../config/env')
    const plainToken = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(plain[0].id)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    const other = await req('GET', `/api/hris/leaves/balances?userId=${adminId}&year=2026`, undefined, plainToken)
    expect(other.status).toBe(403)

    const mgmt = await req('GET', '/api/hris/leaves/requests/management', undefined, adminToken)
    expect(mgmt.status).toBe(200)
    expect((mgmt.json.leaveRequests ?? []).some((r: any) => r.id === firstRequestId)).toBe(true)
  }, 30000)

  it('fallback kuota global tetap ditegakkan saat approve bila belum ada alokasi', async () => {
    const created = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId: quotaTypeId, startDate: '2026-12-22', endDate: '2026-12-24', totalDays: 3, reason: 'Keperluan keluarga',
    })
    expect(created.status).toBe(201)
    const approved = await req('PATCH', `/api/hris/leaves/requests/${created.json.leaveRequest.id}/approve`, undefined, adminToken)
    expect(approved.status).toBe(409)
  }, 30000)
})
