/**
 * Regression test approve PR: route POST /:id/approve wajib memasang
 * validate(approveSchema) — sebelumnya body selalu undefined dan
 * handler crash 500 di body.approved. Approve hub-admin atas PR
 * submitted harus 200 -> approved; approve ulang ditolak.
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

describe.skipIf(!hasDb)('PR approve integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let token = ''
  let adminId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'PR Approve Tenant', slug: `pra-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `pra-${stamp}@test.local`, passwordHash: 'x', fullName: 'Approver PR',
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
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (adminId) await db.delete(schema.users).where(eq(schema.users.id, adminId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('approve PR submitted -> 200 approved; approve ulang -> 400; body kosong -> 400 validasi bukan 500', async () => {
    const stamp = Date.now().toString(36)
    const [pr] = await db.insert(schema.purchaseRequests).values({
      tenantId, prNumber: `PR-TEST-${stamp}`, requesterId: adminId,
      department: 'Proyek', title: 'PR uji approve', status: 'submitted',
      estimatedTotalCost: '1000000.00',
    }).returning()

    const approved = await req('POST', `/api/procurement/purchase-requests/${pr.id}/approve`, { approved: true })
    expect(approved.status).toBe(200)
    expect(approved.json.purchaseRequest.status).toBe('approved')
    expect(approved.json.purchaseRequest.approvedBy).toBe(adminId)

    const again = await req('POST', `/api/procurement/purchase-requests/${pr.id}/approve`, { approved: true })
    expect(again.status).toBe(400)

    const [pr2] = await db.insert(schema.purchaseRequests).values({
      tenantId, prNumber: `PR-TEST2-${stamp}`, requesterId: adminId,
      department: 'Proyek', title: 'PR uji tolak', status: 'submitted',
      estimatedTotalCost: '500000.00',
    }).returning()
    const rejected = await req('POST', `/api/procurement/purchase-requests/${pr2.id}/approve`, { approved: false, rejectionReason: 'Di luar anggaran' })
    expect(rejected.status).toBe(200)
    expect(rejected.json.purchaseRequest.status).toBe('rejected')

    const badBody = await req('POST', `/api/procurement/purchase-requests/${pr2.id}/approve`, {})
    expect(badBody.status).toBe(400)
  }, 60000)
})
