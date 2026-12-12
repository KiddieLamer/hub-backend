/**
 * Regression test integrasi T-CRM-2 (pipeline leads): stage bawaan C2
 * ter-seed per tenant, probabilitas diturunkan server dari stage,
 * stage won/lost terkunci, lost wajib alasan, konversi berantai
 * lead -> client -> quotation tanpa mengubah skema quotations,
 * isolasi tenant.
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

describe.skipIf(!hasDb)('CRM leads pipeline T-CRM-2', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let otherClientId = ''
  let stages: any[] = []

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

  const stageByName = (name: string) => stages.find((s) => s.name === name)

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
    const [ta] = await db.insert(schema.tenants).values({ name: 'Leads A', slug: `leads-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'Leads B', slug: `leads-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    const [admin] = await db.insert(schema.users).values({
      email: `leads-${stamp}@test.local`, passwordHash: 'x', fullName: 'Sales Lead',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [otherClient] = await db.insert(schema.clients).values({ tenantId: otherTenantId, name: 'Client Tenant B', type: 'corporate' }).returning()
    otherClientId = otherClient.id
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

  it('stage bawaan C2 ter-seed persis sekali per tenant', async () => {
    const res = await req('GET', '/api/crm/leads/stages')
    expect(res.status).toBe(200)
    stages = res.json.stages
    expect(stages.map((s: any) => [s.name, s.probability])).toEqual([
      ['new', 10], ['qualified', 30], ['proposal', 60], ['negotiation', 80], ['won', 100], ['lost', 0],
    ])
    expect(stageByName('won')?.isWon).toBe(true)
    expect(stageByName('lost')?.isLost).toBe(true)

    const again = await req('GET', '/api/crm/leads/stages')
    expect(again.json.stages).toHaveLength(6)
  }, 30000)

  it('probabilitas diturunkan server dari stage; override eksplisit dihormati tanpa ganti stage', async () => {
    const created = await req('POST', '/api/crm/leads', {
      title: 'Lead Probabilitas', expectedRevenue: '25000000.00',
    })
    expect(created.status).toBe(201)
    expect(created.json.lead.stageName).toBe('new')
    expect(created.json.lead.probability).toBe(10)
    expect(created.json.lead.ownerId).toBe(adminId)
    const id = created.json.lead.id

    const moved = await req('PATCH', `/api/crm/leads/${id}`, { stageId: stageByName('proposal').id })
    expect(moved.status).toBe(200)
    expect(moved.json.lead.probability).toBe(60)

    const overridden = await req('PATCH', `/api/crm/leads/${id}`, { probability: 55 })
    expect(overridden.status).toBe(200)
    expect(overridden.json.lead.probability).toBe(55)
    expect(overridden.json.lead.stageName).toBe('proposal')
  }, 30000)

  it('lost wajib alasan dan stage terminal terkunci 409', async () => {
    const created = await req('POST', '/api/crm/leads', { title: 'Lead Akan Lost' })
    const id = created.json.lead.id

    const noReason = await req('PATCH', `/api/crm/leads/${id}`, { stageId: stageByName('lost').id })
    expect(noReason.status).toBe(400)

    const lost = await req('PATCH', `/api/crm/leads/${id}`, {
      stageId: stageByName('lost').id, lostReason: 'Harga tidak cocok',
    })
    expect(lost.status).toBe(200)
    expect(lost.json.lead.probability).toBe(0)
    expect(lost.json.lead.lostReason).toBe('Harga tidak cocok')

    const editTerminal = await req('PATCH', `/api/crm/leads/${id}`, { title: 'Diubah' })
    expect(editTerminal.status).toBe(409)
  }, 30000)

  it('rantai konversi: quotation tanpa client 400; client lalu opportunity lalu quotation; dobel 409', async () => {
    const created = await req('POST', '/api/crm/leads', { title: 'PT Calon Pelanggan' })
    const id = created.json.lead.id

    expect((await req('POST', `/api/crm/leads/${id}/convert-to-quotation`)).status).toBe(400)

    const toClient = await req('POST', `/api/crm/leads/${id}/convert-to-client`, {})
    expect(toClient.status).toBe(201)
    expect(toClient.json.client.name).toBe('PT Calon Pelanggan')
    expect(toClient.json.lead.clientId).toBe(toClient.json.client.id)
    expect((await req('POST', `/api/crm/leads/${id}/convert-to-client`, {})).status).toBe(409)

    const toOpp = await req('POST', `/api/crm/leads/${id}/convert-to-opportunity`)
    expect(toOpp.status).toBe(200)
    expect(toOpp.json.lead.type).toBe('opportunity')
    expect((await req('POST', `/api/crm/leads/${id}/convert-to-opportunity`)).status).toBe(409)

    const toQuo = await req('POST', `/api/crm/leads/${id}/convert-to-quotation`)
    expect(toQuo.status).toBe(201)
    expect(toQuo.json.quotation.status).toBe('draft')
    expect(toQuo.json.quotation.clientId).toBe(toClient.json.client.id)
    expect(toQuo.json.quotation.quotationNumber).toMatch(/^QUO-\d{4}-\d{2}-\d{3}$/)
    expect((await req('POST', `/api/crm/leads/${id}/convert-to-quotation`)).status).toBe(409)
  }, 30000)

  it('isolasi tenant: lead tenant lain 404 dan clientId asing ditolak', async () => {
    const mine = await req('POST', '/api/crm/leads', { title: 'Lead Rahasia' })
    const id = mine.json.lead.id
    expect((await req('GET', `/api/crm/leads/${id}`, undefined, otherTenantId)).status).toBe(404)

    const badClient = await req('POST', '/api/crm/leads', { title: 'Client Asing', clientId: otherClientId })
    expect(badClient.status).toBe(404)
  }, 30000)
})
