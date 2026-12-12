/**
 * Regression test integrasi P0-c (Gelombang C): isolasi tenant + unique
 * komposit per tenant, soft-delete tasks/support, guard platform scope.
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

describe.skipIf(!hasDb)('P0-c wave C integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let tokenA = ''
  let tokenB = ''
  let userAId = ''
  let userBId = ''
  let cleanupUsers: string[] = []

  async function req(method: string, path: string, body?: unknown, token = tokenA, tenant = tenantId, platformScope = false) {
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

  let projectAId = ''
  let ticketId = ''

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
    const [ta] = await db.insert(schema.tenants).values({ name: 'WaveC A', slug: `wavec-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'WaveC B', slug: `wavec-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    async function makeUser(email: string): Promise<string> {
      const [u] = await db.insert(schema.users).values({
        email, passwordHash: 'x', fullName: email.split('@')[0], platformRole: 'hub-admin', status: 'active',
      }).returning()
      cleanupUsers.push(u.id)
      return u.id
    }
    userAId = await makeUser(`wavec-a-${stamp}@test.local`)
    userBId = await makeUser(`wavec-b-${stamp}@test.local`)
    await db.insert(schema.tenantMembers).values([
      { tenantId, userId: userAId, role: 'admin' },
      { tenantId: otherTenantId, userId: userBId, role: 'admin' },
    ])

    async function sign(uid: string): Promise<string> {
      return new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(uid)
        .setIssuedAt().setExpirationTime('1h')
        .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    }
    tokenA = await sign(userAId)
    tokenB = await sign(userBId)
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

  async function makeProject(token: string, tenant: string, code: string) {
    return req('POST', '/api/projects', {
      projectCode: code, name: `Proyek ${code}`,
      projectManagerId: token === tokenA ? userAId : userBId,
    }, token, tenant)
  }

  it('unique per tenant: projectCode & assetCode sama lintas tenant lolos, duplikat se-tenant 409', async () => {
    const pa = await makeProject(tokenA, tenantId, 'WAVEC-001')
    expect(pa.status).toBe(201)
    projectAId = pa.json.project.id

    const pb = await makeProject(tokenB, otherTenantId, 'WAVEC-001')
    expect(pb.status).toBe(201)

    const dup = await makeProject(tokenA, tenantId, 'WAVEC-001')
    expect(dup.status).toBe(409)

    const assetBody = { assetCode: 'WAVEC-A1', name: 'Unit Uji', category: 'Elektronik', location: 'Gudang A' }
    expect((await req('POST', '/api/assets', assetBody)).status).toBe(201)
    expect((await req('POST', '/api/assets', assetBody, tokenB, otherTenantId)).status).toBe(201)
    expect((await req('POST', '/api/assets', assetBody)).status).toBe(409)
  }, 30000)

  it('task terhapus-soft tak tampil di list/detail dan tak bisa di-PATCH', async () => {
    const { eq, and } = await import('drizzle-orm')
    const col = await db.query.kanbanColumns.findFirst({
      where: and(eq(schema.kanbanColumns.projectId, projectAId)),
      orderBy: (f: any, { asc }: any) => [asc(f.position)],
    })
    expect(col).toBeTruthy()

    const created = await req('POST', '/api/tasks', {
      projectId: projectAId, columnId: col.id, title: 'Task hapus uji',
    })
    expect(created.status).toBe(201)
    const taskId = created.json.task.id
    expect(created.json.task.tenantId).toBe(tenantId)

    expect((await req('DELETE', `/api/tasks/${taskId}`)).status).toBe(200)

    const list = await req('GET', `/api/tasks?projectId=${projectAId}`)
    expect((list.json.tasks ?? []).some((t: any) => t.id === taskId)).toBe(false)

    const detail = await req('GET', `/api/tasks/${taskId}`)
    expect(detail.status).toBe(404)

    const patched = await req('PATCH', `/api/tasks/${taskId}`, { title: 'Baru' })
    expect(patched.status).toBe(404)

    // Isolasi: tenant B tidak melihat task tenant A.
    const crossList = await req('GET', `/api/tasks?projectId=${projectAId}`, undefined, tokenB, otherTenantId)
    expect((crossList.json.tasks ?? []).some((t: any) => t.projectId === projectAId)).toBe(false)
  }, 30000)

  it('platform scope: mutasi tasks 400; support GET kosong aman dan mutasi 400', async () => {
    const { eq, and } = await import('drizzle-orm')
    const col = await db.query.kanbanColumns.findFirst({
      where: eq(schema.kanbanColumns.projectId, projectAId),
      orderBy: (f: any, { asc }: any) => [asc(f.position)],
    })
    const mut = await req('POST', '/api/tasks', {
      projectId: projectAId, columnId: col.id, title: 'Platform',
    }, tokenA, tenantId, true)
    expect(mut.status).toBe(400)

    const tickets = await req('GET', '/api/compliance/tickets', undefined, tokenA, tenantId, true)
    expect(tickets.status).toBe(200)
    expect(tickets.json.tickets ?? []).toHaveLength(0)

    const createPlatform = await req('POST', '/api/compliance/tickets', {
      ticketNumber: 'TKT-PLAT', category: 'bug', subject: 'X', description: 'Y',
    }, tokenA, tenantId, true)
    expect(createPlatform.status).toBe(400)
  }, 30000)

  it('support: nomor sama lintas tenant lolos, duplikat se-tenant 409, soft-delete tersembunyi', async () => {
    const body = { ticketNumber: 'TKT-001', category: 'bug', subject: 'Uji tiket', description: 'Deskripsi uji' }
    const a = await req('POST', '/api/compliance/tickets', body)
    expect(a.status).toBe(201)
    ticketId = a.json.ticket.id

    expect((await req('POST', '/api/compliance/tickets', body, tokenB, otherTenantId)).status).toBe(201)
    expect((await req('POST', '/api/compliance/tickets', body)).status).toBe(409)

    expect((await req('DELETE', `/api/compliance/tickets/${ticketId}`)).status).toBe(200)
    const list = await req('GET', '/api/compliance/tickets')
    expect((list.json.tickets ?? []).some((t: any) => t.id === ticketId)).toBe(false)
    const detail = await req('GET', `/api/compliance/tickets/${ticketId}`)
    expect(detail.status).toBe(404)
  }, 30000)
})
