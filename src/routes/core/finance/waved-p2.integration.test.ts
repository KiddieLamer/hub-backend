/**
 * Regression test integrasi P2-d (Gelombang D): Partner Contract ->
 * invoice (default sisa nilai, parsial, kelebihan ditolak, status
 * berpagar) dan konfigurasi vertikal tenant via PATCH current.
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

describe.skipIf(!hasDb)('P2-d wave D integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let adminId = ''
  let clientId = ''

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

  async function makeActiveContract(value: string, title: string): Promise<string> {
    const created = await req('POST', '/api/finance/partner-contracts', {
      clientId, title, contractValue: value,
    })
    expect(created.status).toBe(201)
    const id = created.json.contract.id
    expect((await req('PATCH', `/api/finance/partner-contracts/${id}/status`, { status: 'active' })).status).toBe(200)
    return id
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'WaveD P2', slug: `wavedp2-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `wavedp2-${stamp}@test.local`, passwordHash: 'x', fullName: 'WaveD P2',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Client P2D', type: 'corporate' }).returning()
    clientId = client.id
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

  it('generate invoice default = sisa nilai kontrak; billed naik; sisa habis ditolak', async () => {
    const contractId = await makeActiveContract('10000000.00', 'Kontrak Sisa')

    const gen = await req('POST', `/api/finance/partner-contracts/${contractId}/generate-invoice`, {
      issueDate: '2026-12-01', dueDate: '2026-12-31',
    })
    expect(gen.status).toBe(201)
    expect(gen.json.invoice.partnerContractId).toBe(contractId)
    expect(gen.json.invoice.grandTotal).toBe('10000000.00')
    expect(gen.json.invoice.status).toBe('draft')
    expect(gen.json.billedAmount).toBe('10000000.00')

    const again = await req('POST', `/api/finance/partner-contracts/${contractId}/generate-invoice`, {
      issueDate: '2026-12-02', dueDate: '2027-01-01',
    })
    expect(again.status).toBe(400)
  }, 30000)

  it('generate parsial: billed terakumulasi, kelebihan sisa ditolak, suspended 409', async () => {
    const contractId = await makeActiveContract('5000000.00', 'Kontrak Parsial')

    const part = await req('POST', `/api/finance/partner-contracts/${contractId}/generate-invoice`, {
      amount: '2000000.00', issueDate: '2026-12-01', dueDate: '2026-12-31',
    })
    expect(part.status).toBe(201)
    expect(part.json.billedAmount).toBe('2000000.00')

    const over = await req('POST', `/api/finance/partner-contracts/${contractId}/generate-invoice`, {
      amount: '4000000.00', issueDate: '2026-12-05', dueDate: '2027-01-04',
    })
    expect(over.status).toBe(400)

    expect((await req('PATCH', `/api/finance/partner-contracts/${contractId}/status`, { status: 'suspended' })).status).toBe(200)
    const suspendedGen = await req('POST', `/api/finance/partner-contracts/${contractId}/generate-invoice`, {
      amount: '1000000.00', issueDate: '2026-12-06', dueDate: '2027-01-05',
    })
    expect(suspendedGen.status).toBe(409)
  }, 30000)

  it('verticals: category tenant tervalidasi pada PATCH current', async () => {
    const bad = await req('PATCH', '/api/tenants/current', { category: 'foo' })
    expect(bad.status).toBe(400)

    const ok = await req('PATCH', '/api/tenants/current', { category: 'hotel' })
    expect(ok.status).toBe(200)
    expect(ok.json.tenant.category).toBe('hotel')

    const revert = await req('PATCH', '/api/tenants/current', { category: 'umum' })
    expect(revert.status).toBe(200)
    expect(revert.json.tenant.category).toBe('umum')
  }, 30000)
})
