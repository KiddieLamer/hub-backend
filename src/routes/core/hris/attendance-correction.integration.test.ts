/**
 * T-HR-3: koreksi manual absensi oleh privileged — flag manualEditedBy/At,
 * validasi check-out > check-in, audit transaksional attendance.correct.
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

describe.skipIf(!hasDb)('attendance correction T-HR-3', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let userId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'AttCorr', slug: `attcorr-${stamp}` }).returning()
    tenantId = tenant.id

    const [user] = await db.insert(schema.users).values({
      email: `attcorr-${stamp}@test.local`, passwordHash: 'x', fullName: 'Att Corr',
      platformRole: 'hub-admin', status: 'active',
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('check-in ≥ check-out ditolak; koreksi valid menandai flag + audit', async () => {
    const ci = await req('POST', '/api/hris/attendances/check-in', {})
    expect(ci.status).toBe(201)
    const attId = ci.json.attendance.id

    const bad = await req('PATCH', `/api/hris/attendances/${attId}`, {
      checkOutTime: '2020-01-01T00:00:00.000Z',
    })
    expect(bad.status).toBe(400)

    // Relatif terhadap waktu jalan: check-out harus setelah check-in "sekarang".
    const corrected = await req('PATCH', `/api/hris/attendances/${attId}`, {
      checkOutTime: new Date(Date.now() + 3600_000).toISOString(),
    })
    expect(corrected.status).toBe(200)
    expect(corrected.json.attendance.manualEditedBy).toBe(userId)
    expect(corrected.json.attendance.manualEditedAt).toBeTruthy()
    expect(corrected.json.attendance.checkOutTime).toBeTruthy()

    const { eq, and, count } = await import('drizzle-orm')
    const [audit] = await db.select({ value: count() }).from(schema.systemAuditLogs)
      .where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, 'attendance.correct')))
    expect(Number(audit.value)).toBeGreaterThanOrEqual(1)
  }, 30000)
})
