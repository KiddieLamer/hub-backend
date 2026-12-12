/**
 * Regression test integrasi P0-hris-audit: soft-delete & isolasi, guard
 * platform scope, anti-duplikasi check-in, predikat transisi status
 * (leave/overtime/payroll), recompute server (hari cuti, net salary),
 * audit transaksional, dan pensiun kind 'po' pada approvals.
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

describe.skipIf(!hasDb)('P0-hris-audit integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId: string
  let otherTenantId: string
  let tokenU = ''
  let tokenApprover = ''
  let tokenEmp2 = ''
  let userUId = ''
  let emp2Id = ''
  let approverId = ''
  let cleanupUserIds: string[] = []

  async function req(method: string, path: string, body?: unknown, token = tokenU, tenant = tenantId, platformScope = false) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
    if (!platformScope) headers['X-Tenant-ID'] = tenant
    else headers['X-Platform-Scope'] = 'all'
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  async function auditCount(action: string): Promise<number> {
    const { and, eq, count } = await import('drizzle-orm')
    const [row] = await db.select({ value: count() }).from(schema.systemAuditLogs)
      .where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, action)))
    return Number(row.value)
  }

  let leaveTypeId = ''
  let quotaTypeId = ''
  let leaveId = ''
  let payrollId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P0 HRIS Test', slug: `p0hris-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P0 HRIS Other', slug: `p0hris-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    async function makeUser(email: string, hubAdmin = true): Promise<string> {
      const [u] = await db.insert(schema.users).values({
        email, passwordHash: 'x', fullName: email.split('@')[0],
        platformRole: hubAdmin ? 'hub-admin' : null, status: 'active',
      }).returning()
      cleanupUserIds.push(u.id)
      return u.id
    }

    userUId = await makeUser(`p0hris-u-${stamp}@test.local`)
    approverId = await makeUser(`p0hris-ap-${stamp}@test.local`)
    emp2Id = await makeUser(`p0hris-e2-${stamp}@test.local`)
    const otherUserId = await makeUser(`p0hris-o-${stamp}@test.local`, false)

    await db.insert(schema.tenantMembers).values([
      { tenantId, userId: userUId, role: 'admin' },
      { tenantId, userId: approverId, role: 'admin' },
      { tenantId, userId: emp2Id, role: 'member' },
      { tenantId: otherTenantId, userId: otherUserId, role: 'member' },
    ])

    async function sign(uid: string): Promise<string> {
      return new SignJWT({})
        .setProtectedHeader({ alg: 'HS256' }).setSubject(uid)
        .setIssuedAt().setExpirationTime('1h')
        .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    }
    tokenU = await sign(userUId)
    tokenApprover = await sign(approverId)
    tokenEmp2 = await sign(emp2Id)

    const typeRes = await req('POST', '/api/hris/leaves/types', { name: 'Tahunan', totalQuota: 10 })
    expect(typeRes.status).toBe(201)
    leaveTypeId = typeRes.json.leaveType.id

    const quotaRes = await req('POST', '/api/hris/leaves/types', { name: 'Kuota Kecil', totalQuota: 2 })
    expect(quotaRes.status).toBe(201)
    quotaTypeId = quotaRes.json.leaveType.id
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

  it('attendance: check-in/check-out WIB anti-duplikasi', async () => {
    const todayWIB = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())
    const in1 = await req('POST', '/api/hris/attendances/check-in', {})
    expect(in1.status).toBe(201)
    expect(in1.json.attendance.attendanceDate).toBe(todayWIB)

    const in2 = await req('POST', '/api/hris/attendances/check-in', {})
    expect(in2.status).toBe(400)

    const out1 = await req('POST', '/api/hris/attendances/check-out', {})
    expect(out1.status).toBe(200)
    const out2 = await req('POST', '/api/hris/attendances/check-out', {})
    expect(out2.status).toBe(400)

    expect(await auditCount('attendance.check_in')).toBeGreaterThanOrEqual(1)
    expect(await auditCount('attendance.check_out')).toBeGreaterThanOrEqual(1)
  }, 30000)

  it('leave: hari dihitung server, tumpang tindih 409, approve sekali saja, audit ada', async () => {
    const created = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId, startDate: '2026-03-02', endDate: '2026-03-04', totalDays: 99, reason: 'Uji',
    })
    expect(created.status).toBe(201)
    expect(created.json.leaveRequest.totalDays).toBe(3)
    leaveId = created.json.leaveRequest.id

    const overlap = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId, startDate: '2026-03-03', endDate: '2026-03-05', totalDays: 3, reason: 'Tumpang',
    })
    expect(overlap.status).toBe(409)

    const approved = await req('PATCH', `/api/hris/leaves/requests/${leaveId}/approve`, undefined, tokenApprover)
    expect(approved.status).toBe(200)
    expect(approved.json.leaveRequest.status).toBe('approved')
    expect(approved.json.leaveRequest.approvedBy).toBe(approverId)

    const again = await req('PATCH', `/api/hris/leaves/requests/${leaveId}/approve`, undefined, tokenApprover)
    expect(again.status).toBe(409)

    const rejectAfter = await req('PATCH', `/api/hris/leaves/requests/${leaveId}/reject`, undefined, tokenApprover)
    expect(rejectAfter.status).toBe(409)

    expect(await auditCount('leave.create')).toBeGreaterThanOrEqual(1)
    expect(await auditCount('leave.approve')).toBeGreaterThanOrEqual(1)
  }, 30000)

  it('leave: kuota ditegakkan saat approve', async () => {
    const first = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId: quotaTypeId, startDate: '2026-04-06', endDate: '2026-04-07', totalDays: 2, reason: 'Q1',
    }, tokenEmp2)
    expect(first.status).toBe(201)
    const ap1 = await req('PATCH', `/api/hris/leaves/requests/${first.json.leaveRequest.id}/approve`, undefined, tokenApprover)
    expect(ap1.status).toBe(200)

    const second = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId: quotaTypeId, startDate: '2026-05-04', endDate: '2026-05-05', totalDays: 2, reason: 'Q2',
    }, tokenEmp2)
    expect(second.status).toBe(201)
    const ap2 = await req('PATCH', `/api/hris/leaves/requests/${second.json.leaveRequest.id}/approve`, undefined, tokenApprover)
    expect(ap2.status).toBe(409)
  }, 30000)

  it('leave: soft-delete oleh pemilik menyembunyikan dari list', async () => {
    const created = await req('POST', '/api/hris/leaves/requests', {
      leaveTypeId, startDate: '2026-06-01', endDate: '2026-06-02', totalDays: 2, reason: 'Hapus',
    })
    expect(created.status).toBe(201)
    const delId = created.json.leaveRequest.id

    const del = await req('DELETE', `/api/hris/leaves/requests/${delId}`)
    expect(del.status).toBe(200)

    const list = await req('GET', '/api/hris/leaves/requests')
    expect((list.json.leaveRequests ?? []).some((r: any) => r.id === delId)).toBe(false)

    const delAgain = await req('DELETE', `/api/hris/leaves/requests/${delId}`)
    expect(delAgain.status).toBe(404)
  }, 30000)

  it('payroll: net direcompute server, unik per periode, transisi berpagar, audit atomik', async () => {
    const auditsBefore = await auditCount('payroll.create')
    const created = await req('POST', '/api/hris/payroll', {
      periodMonth: 3, periodYear: 2026,
      basicSalary: '5000000.00', totalAllowances: '500000.00', totalDeductions: '250000.00',
      netSalary: '1.00',
    })
    expect(created.status).toBe(201)
    expect(created.json.payroll.netSalary).toBe('5250000.00')
    expect(created.json.payroll.status).toBe('draft')
    payrollId = created.json.payroll.id

    const dup = await req('POST', '/api/hris/payroll', {
      periodMonth: 3, periodYear: 2026, basicSalary: '1000.00',
    })
    expect(dup.status).toBe(409)
    // Gagal (409) tidak menyisakan audit: bertambah tepat 1 dari create sukses.
    expect(await auditCount('payroll.create')).toBe(auditsBefore + 1)

    const neg = await req('PATCH', `/api/hris/payroll/${payrollId}`, { totalDeductions: '99999999.00' })
    expect(neg.status).toBe(400)

    const skipPay = await req('PATCH', `/api/hris/payroll/${payrollId}`, { status: 'paid' })
    expect(skipPay.status).toBe(409)

    const processed = await req('PATCH', `/api/hris/payroll/${payrollId}`, { status: 'processed' })
    expect(processed.status).toBe(200)
    expect(processed.json.payroll.approvedBy).toBe(userUId)

    const nominalAfter = await req('PATCH', `/api/hris/payroll/${payrollId}`, { basicSalary: '1.00' })
    expect(nominalAfter.status).toBe(409)

    const delProcessed = await req('DELETE', `/api/hris/payroll/${payrollId}`)
    expect(delProcessed.status).toBe(409)
  }, 30000)

  it('platform scope: GET kosong aman, mutasi 400 (bukan 500)', async () => {
    const list = await req('GET', '/api/hris/attendances', undefined, tokenU, tenantId, true)
    expect(list.status).toBe(200)
    expect(list.json.attendances ?? list.json.data ?? []).toHaveLength(0)

    const mut = await req('POST', '/api/hris/attendances/check-in', {}, tokenU, tenantId, true)
    expect(mut.status).toBe(400)
  }, 30000)

  it('approvals pending: tanpa kind po', async () => {
    const res = await req('GET', '/api/approvals/pending')
    expect(res.status).toBe(200)
    const kinds = (res.json.items ?? []).map((i: any) => i.kind)
    expect(kinds).not.toContain('po')
  }, 30000)
})
