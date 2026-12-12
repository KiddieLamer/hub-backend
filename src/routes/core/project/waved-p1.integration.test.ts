/**
 * Regression test integrasi P1-d (Gelombang D): backend Social (posting
 * per task+channel dengan transisi terkunci) dan fondasi Partner
 * Contract (create, transisi status, billedAmount turunan server).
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

describe.skipIf(!hasDb)('P1-d wave D integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let projectId = ''
  let taskId = ''
  let clientId = ''
  let cleanupUsers: string[] = []

  async function req(method: string, path: string, body?: unknown, t = tenantId, tok = token) {
    const headers: Record<string, string> = { Authorization: `Bearer ${tok}`, 'X-Tenant-ID': t }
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
    const { eq } = await import('drizzle-orm')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [ta] = await db.insert(schema.tenants).values({ name: 'WaveD P1 A', slug: `wavedp1-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'WaveD P1 B', slug: `wavedp1-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    const [admin] = await db.insert(schema.users).values({
      email: `wavedp1-${stamp}@test.local`, passwordHash: 'x', fullName: 'WaveD P1',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    cleanupUsers.push(adminId)
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Kontrak', type: 'corporate' }).returning()
    clientId = client.id

    const proj = await req('POST', '/api/projects', {
      projectCode: 'WAVED-P1-001', name: 'Proyek Sosmed', projectManagerId: adminId,
    })
    expect(proj.status).toBe(201)
    projectId = proj.json.project.id

    const cols = await db.select().from(schema.kanbanColumns)
      .where(eq(schema.kanbanColumns.projectId, projectId))
      .orderBy(schema.kanbanColumns.position)
    const task = await req('POST', '/api/tasks', {
      projectId, columnId: cols[0].id, title: 'Konten IG', taskType: 'social_media', channels: ['instagram'],
    })
    expect(task.status).toBe(201)
    taskId = task.json.task.id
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

  it('social post: channel di luar task ditolak, draft→published terkunci, list per task', async () => {
    const wrong = await req('POST', '/api/social/posts', {
      taskId, channel: 'tiktok', caption: 'Salah channel',
    })
    expect(wrong.status).toBe(400)

    const created = await req('POST', '/api/social/posts', {
      taskId, channel: 'instagram', caption: 'Reel promo', externalUrl: 'https://www.instagram.com/reel/abc/',
    })
    expect(created.status).toBe(201)
    const postId = created.json.post.id
    expect(created.json.post.projectId).toBe(projectId)
    expect(created.json.post.status).toBe('draft')

    const published = await req('PATCH', `/api/social/posts/${postId}/status`, { status: 'published' })
    expect(published.status).toBe(200)
    expect(published.json.post.publishedAt).toBeTruthy()

    const again = await req('PATCH', `/api/social/posts/${postId}/status`, { status: 'published' })
    expect(again.status).toBe(409)

    const list = await req('GET', `/api/social/posts?taskId=${taskId}`)
    expect((list.json.posts ?? []).some((p: any) => p.id === postId)).toBe(true)

    // Isolasi: tenant lain tidak melihat posting ini.
    const cross = await req('GET', `/api/social/posts?taskId=${taskId}`, undefined, otherTenantId)
    expect((cross.json.posts ?? []).some((p: any) => p.id === postId)).toBe(false)
  }, 30000)

  it('partner contract: create dari client se-tenant, transisi berpagar, billedAmount server', async () => {
    const created = await req('POST', '/api/finance/partner-contracts', {
      clientId, title: 'Kontrak Tahunan', contractValue: '12000000.00', billedAmount: '999.00',
    })
    expect(created.status).toBe(201)
    expect(created.json.contract.contractNumber).toMatch(/^CTR-/)
    expect(created.json.contract.billedAmount).toBe('0.00')
    const contractId = created.json.contract.id

    expect((await req('PATCH', `/api/finance/partner-contracts/${contractId}/status`, { status: 'terminated' })).status).toBe(409)
    expect((await req('PATCH', `/api/finance/partner-contracts/${contractId}/status`, { status: 'active' })).status).toBe(200)

    // Client tenant lain tidak bisa dipakai kontrak tenant ini.
    const { eq } = await import('drizzle-orm')
    const [otherClient] = await db.insert(schema.clients)
      .values({ tenantId: otherTenantId, name: 'Client Asing', type: 'corporate' }).returning()
    const cross = await req('POST', '/api/finance/partner-contracts', {
      clientId: otherClient.id, title: 'Kontrak Asing', contractValue: '1000.00',
    })
    expect(cross.status).toBe(404)
  }, 30000)
})
