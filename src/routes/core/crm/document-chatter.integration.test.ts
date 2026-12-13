/**
 * Regression test integrasi Document Chatter (padanan Odoo Discuss):
 * pesan sistem created + tracking transisi status otomatis dari
 * lifecycle quotation existing, posting message/note user, followers
 * toggle, activities create+complete, dan isolasi tenant.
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

describe.skipIf(!hasDb)('Document chatter (quotation)', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let quotationId = ''

  async function req(method: string, path: string, body?: unknown, t = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': t }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  const base = () => `/api/crm/document-messages/quotation/${quotationId}`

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
    const [ta] = await db.insert(schema.tenants).values({ name: 'Chatter A', slug: `chatter-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'Chatter B', slug: `chatter-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    const [admin] = await db.insert(schema.users).values({
      email: `chatter-${stamp}@test.local`, passwordHash: 'x', fullName: 'Chatter Admin',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client Chatter', type: 'corporate' }).returning()
    const q = await req('POST', '/api/quotations', {
      clientId: client.id, title: 'SO Chatter Uji', issueDate: '2026-12-13', validUntil: '2027-01-13',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'Jasa Chatter', quantity: '1', unitPrice: '50000.00' }],
    })
    expect(q.status).toBe(201)
    quotationId = q.json.quotation.id
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      if (adminId) await db.delete(schema.users).where(eq(schema.users.id, adminId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('pesan sistem created tercatat otomatis saat quotation dibuat', async () => {
    const res = await req('GET', `${base()}/messages`)
    expect(res.status).toBe(200)
    const system = (res.json.messages ?? []).filter((m: any) => m.kind === 'system')
    expect(system.length).toBeGreaterThanOrEqual(1)
    expect(system.some((m: any) => m.body === 'Quotation created')).toBe(true)
    expect(system[0].authorName).toBe('Chatter Admin')
  }, 30000)

  it('transisi status menghasilkan pesan tracking Status lama -> baru', async () => {
    expect((await req('POST', `/api/quotations/${quotationId}/status`, { status: 'pending_approval' })).status).toBe(200)
    // Approver gate boleh menolak (403) atau meloloskan hub-admin — keduanya
    // sah; pesan tracking hanya wajib ada dari transisi pertama yang berhasil.
    await req('POST', `/api/quotations/${quotationId}/status`, { status: 'sent' })

    const res = await req('GET', `${base()}/messages`)
    const tracking = (res.json.messages ?? []).filter((m: any) => m.tracking?.field === 'Status')
    expect(tracking.length).toBeGreaterThanOrEqual(1)
    expect(tracking[0].tracking.old).toBe('Quotation')
  }, 30000)

  it('user dapat memposting message dan note; search menyaring isi', async () => {
    const msg = await req('POST', `${base()}/messages`, { kind: 'message', body: 'Halo customer, quotation kami kirim.' })
    expect(msg.status).toBe(201)
    expect(msg.json.message.kind).toBe('message')

    const note = await req('POST', `${base()}/messages`, { kind: 'note', body: 'Catatan internal: follow up besok.' })
    expect(note.status).toBe(201)
    expect(note.json.message.kind).toBe('note')

    const searched = await req('GET', `${base()}/messages?search=follow%20up`)
    expect(searched.json.messages).toHaveLength(1)
    expect(searched.json.messages[0].body).toContain('follow up')
  }, 30000)

  it('followers toggle mengikuti/menghapus diri sendiri', async () => {
    const follow = await req('POST', `${base()}/follow`, { following: true })
    expect(follow.status).toBe(200)
    expect(follow.json.following).toBe(true)
    expect(follow.json.followerCount).toBeGreaterThanOrEqual(1)

    const state = await req('GET', `${base()}/followers`)
    expect(state.json.following).toBe(true)

    const unfollow = await req('POST', `${base()}/follow`, { following: false })
    expect(unfollow.json.following).toBe(false)
    const after = await req('GET', `${base()}/followers`)
    expect(after.json.following).toBe(false)
  }, 30000)

  it('activities dapat dibuat, diselesaikan, dan penyelesaian tercatat sebagai pesan sistem', async () => {
    const created = await req('POST', `${base()}/activities`, { summary: 'Telepon customer', dueDate: '2026-12-20' })
    expect(created.status).toBe(201)
    const activityId = created.json.activity.id
    expect(created.json.activity.doneAt).toBeNull()

    const done = await req('POST', `${base()}/activities/${activityId}/complete`)
    expect(done.status).toBe(200)
    expect(done.json.activity.doneAt).toBeTruthy()

    const again = await req('POST', `${base()}/activities/${activityId}/complete`)
    expect(again.status).toBe(200)

    const msgs = await req('GET', `${base()}/messages`)
    expect((msgs.json.messages ?? []).some((m: any) => m.body.includes('Activity completed: Telepon customer'))).toBe(true)
  }, 30000)

  it('daftar aktivitas lintas dokumen memuat nomor quotation dan menyaring yang selesai', async () => {
    const all = await req('GET', '/api/crm/document-messages/activities?recordType=quotation&onlyOpen=false')
    expect(all.status).toBe(200)
    const mine = (all.json.activities ?? []).find((a: any) => a.summary === 'Telepon customer')
    expect(mine).toBeTruthy()
    expect(mine.quotationNumber).toBeTruthy()
    expect(mine.doneAt).toBeTruthy()

    const openOnly = await req('GET', '/api/crm/document-messages/activities?recordType=quotation')
    expect((openOnly.json.activities ?? []).some((a: any) => a.summary === 'Telepon customer')).toBe(false)
  }, 30000)

  it('isolasi tenant: record tenant lain 404 dan tipe tak didukung 400', async () => {
    expect((await req('GET', `${base()}/messages`, undefined, otherTenantId)).status).toBe(404)
    expect((await req('GET', `/api/crm/document-messages/invoice/${quotationId}/messages`)).status).toBe(400)
  }, 30000)
})
