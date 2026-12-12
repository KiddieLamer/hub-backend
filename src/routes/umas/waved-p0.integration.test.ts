/**
 * Regression test integrasi P0-d (Gelombang D): soft-delete members/roles/
 * positions, unique nama per tenant, guard platform scope UMAS, dan audit
 * transaksional member.remove. Membutuhkan DATABASE_URL + JWT_SECRET.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

(() => {
  const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim())
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
})()

const hasDb = Boolean(process.env.DATABASE_URL && process.env.JWT_SECRET)

describe.skipIf(!hasDb)('P0-d wave D integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let tokenAdmin = ''
  let tokenMember = ''
  let adminId = ''
  let memberId = ''
  let cleanupUsers: string[] = []

  async function req(method: string, path: string, body?: unknown, token = tokenAdmin, tenant = tenantId, platformScope = false) {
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

  beforeAll(async () => {
    const dbMod = await import('../../db')
    const schemaMod = await import('../../db/schema')
    const envMod = await import('../../config/env')
    const appMod = await import('../../app')
    const { SignJWT } = await import('jose')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [ta] = await db.insert(schema.tenants).values({ name: 'WaveD A', slug: `waved-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'WaveD B', slug: `waved-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    async function makeUser(email: string): Promise<string> {
      const [u] = await db.insert(schema.users).values({
        email, passwordHash: 'x', fullName: email.split('@')[0], platformRole: 'hub-admin', status: 'active',
      }).returning()
      cleanupUsers.push(u.id)
      return u.id
    }
    adminId = await makeUser(`waved-ad-${stamp}@test.local`)
    memberId = await makeUser(`waved-m-${stamp}@test.local`)
    await db.insert(schema.tenantMembers).values([
      { tenantId, userId: adminId, role: 'admin' },
      { tenantId, userId: memberId, role: 'member' },
    ])
    const { eq } = await import('drizzle-orm')
    await db.update(schema.users).set({ currentTenantId: tenantId }).where(eq(schema.users.id, adminId))

    async function sign(uid: string): Promise<string> {
      return new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(uid)
        .setIssuedAt().setExpirationTime('1h')
        .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    }
    tokenAdmin = await sign(adminId)
    tokenMember = await sign(memberId)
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

  it('member: soft-delete menghilangkan dari list dan /me, audit tercatat', async () => {
    const { eq, and, count } = await import('drizzle-orm')
    const row = await db.query.tenantMembers.findFirst({
      where: and(eq(schema.tenantMembers.tenantId, tenantId), eq(schema.tenantMembers.userId, memberId)),
    })
    expect(row).toBeTruthy()

    expect((await req('DELETE', `/api/members/${row.id}`)).status).toBe(200)

    const list = await req('GET', '/api/members')
    expect((list.json.members ?? []).some((m: any) => m.id === row.id)).toBe(false)

    const me = await req('GET', '/api/members/me', undefined, tokenMember)
    expect(me.status).toBe(404)

    const [audit] = await db.select({ value: count() }).from(schema.systemAuditLogs)
      .where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, 'member.remove')))
    expect(Number(audit.value)).toBeGreaterThanOrEqual(1)

    // user_roles tenant itu ikut dicabut dalam transaksi yang sama.
    const roles = await db.select().from(schema.userRoles)
      .where(and(eq(schema.userRoles.userId, memberId), eq(schema.userRoles.tenantId, tenantId)))
    expect(roles).toHaveLength(0)
  }, 30000)

  it('role: soft-delete + nama bisa dipakai ulang, duplikat aktif 409', async () => {
    const created = await req('POST', '/api/roles', { name: 'Editor Uji' })
    expect(created.status).toBe(201)
    const roleId = created.json.role.id

    expect((await req('POST', '/api/roles', { name: 'Editor Uji' })).status).toBe(409)
    expect((await req('DELETE', `/api/roles/${roleId}`)).status).toBe(200)

    const list = await req('GET', '/api/roles')
    expect((list.json.roles ?? []).some((r: any) => r.id === roleId)).toBe(false)

    const recreated = await req('POST', '/api/roles', { name: 'Editor Uji' })
    expect(recreated.status).toBe(201)
  }, 30000)

  it('position: soft-delete lalu nama bisa dibuat ulang', async () => {
    const created = await req('POST', '/api/positions', { name: 'Koordinator Uji' })
    expect(created.status).toBe(201)
    const posId = created.json.position.id

    expect((await req('DELETE', `/api/positions/${posId}`)).status).toBe(200)
    const list = await req('GET', '/api/positions')
    expect((list.json.positions ?? []).some((p: any) => p.id === posId)).toBe(false)

    expect((await req('POST', '/api/positions', { name: 'Koordinator Uji' })).status).toBe(201)
  }, 30000)

  it('platform scope: GET kosong aman, mutasi 400', async () => {
    const members = await req('GET', '/api/members', undefined, tokenAdmin, tenantId, true)
    expect(members.status).toBe(200)
    expect(members.json.members ?? []).toHaveLength(0)

    const roles = await req('GET', '/api/roles', undefined, tokenAdmin, tenantId, true)
    expect(roles.status).toBe(200)
    expect(roles.json.roles ?? []).toHaveLength(0)

    const createRole = await req('POST', '/api/roles', { name: 'Platform' }, tokenAdmin, tenantId, true)
    expect(createRole.status).toBe(400)

    const positions = await req('GET', '/api/positions', undefined, tokenAdmin, tenantId, true)
    expect(positions.status).toBe(200)
  }, 30000)
})
