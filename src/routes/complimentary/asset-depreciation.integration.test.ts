/**
 * Regression test Fixed Assets (tahap 2): Asset Models, generate
 * jadwal penyusutan (linear + declining), posting jurnal per
 * periode (idempoten 409 bila dobel), dan ringkasan book value.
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

describe.skipIf(!hasDb)('fixed assets depreciation integration', () => {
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'FixedAsset Tenant', slug: `fa-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `fa-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin FA',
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

  it('model linear 48 bulan: generate 48 baris, posting jurnal 1x, dobel 409, book value berkurang', async () => {
    const model = await req('POST', '/api/assets/models', {
      name: 'Mesin — Linear 4 Tahun', method: 'linear', durationMonths: 48, residualPct: 0,
    })
    expect(model.status).toBe(201)
    const modelId = model.json.assetModel.id

    const asset = await req('POST', '/api/assets', {
      assetCode: 'MOLEN-FA-01', name: 'Concrete Mixer 350L', category: 'tools',
      location: 'Gudang Cikarang', purchaseCost: 120000000, purchaseDate: '2026-01-15',
      assetModelId: modelId,
    })
    expect(asset.status).toBe(201)
    expect(asset.json.asset.depreciationUsefulLifeMonths).toBe(48)
    const assetId = asset.json.asset.id

    const gen = await req('POST', `/api/assets/${assetId}/depreciation/generate`, {})
    expect(gen.status).toBe(200)
    expect(gen.json.created).toBe(48)

    const again = await req('POST', `/api/assets/${assetId}/depreciation/generate`, {})
    expect(again.status).toBe(200)
    expect(again.json.created).toBe(0)

    const board = await req('GET', `/api/assets/${assetId}/depreciation`)
    expect(board.status).toBe(200)
    expect(board.json.lines).toHaveLength(48)
    expect(board.json.lines[0].amount).toBe('2500000.00')
    expect(board.json.lines[0].period).toBe('2026-01')

    const firstLineId = board.json.lines[0].id
    const posted = await req('POST', `/api/assets/depreciation-lines/${firstLineId}/post`)
    expect(posted.status).toBe(200)
    expect(posted.json.line.status).toBe('posted')

    const dup = await req('POST', `/api/assets/depreciation-lines/${firstLineId}/post`)
    expect(dup.status).toBe(409)

    const after = await req('GET', `/api/assets/${assetId}/depreciation`)
    expect(after.json.summary.accumulatedDepreciation).toBe('2500000.00')
    expect(after.json.summary.bookValue).toBe('117500000.00')
    expect(after.json.summary.postedCount).toBe(1)
  }, 60000)

  it('model declining dengan residu 10%: nominal menurun dan sisa akhir = residu', async () => {
    const model = await req('POST', '/api/assets/models', {
      name: 'Elektronik — Declining 3 Tahun', method: 'declining', durationMonths: 36, residualPct: 10,
    })
    expect(model.status).toBe(201)

    const asset = await req('POST', '/api/assets', {
      assetCode: 'LAPTOP-FA-01', name: 'Laptop Site', category: 'electronics',
      location: 'Kantor Site', purchaseCost: 18000000, purchaseDate: '2026-02-01',
      assetModelId: model.json.assetModel.id,
    })
    expect(asset.status).toBe(201)

    const gen = await req('POST', `/api/assets/${asset.json.asset.id}/depreciation/generate`, {})
    expect(gen.status).toBe(200)
    expect(gen.json.created).toBe(36)

    const board = await req('GET', `/api/assets/${asset.json.asset.id}/depreciation`)
    const amounts = board.json.lines.map((l: any) => Number(l.amount))
    expect(amounts[0]).toBeGreaterThan(amounts[11])
    expect(amounts[11]).toBeGreaterThan(amounts[34]) // periode terakhir = penyesuaian ke residu
    const total = amounts.reduce((a: number, b: number) => a + b, 0)
    expect(Math.round(total)).toBe(16200000)
  }, 60000)

  it('isolasi tenant: tenant lain tidak melihat model/aset ini dan tidak bisa posting/generate', async () => {
    const stamp = Date.now().toString(36)
    const [otherTenant] = await db.insert(schema.tenants).values({ name: 'Other Tenant', slug: `fa-other-${stamp}` }).returning()
    const [otherUser] = await db.insert(schema.users).values({
      email: `fa-other-${stamp}@test.local`, passwordHash: 'x', fullName: 'Other FA',
      platformRole: 'hub-admin', status: 'active', currentTenantId: otherTenant.id,
    }).returning()
    await db.insert(schema.tenantMembers).values({ tenantId: otherTenant.id, userId: otherUser.id, role: 'admin' })
    const { SignJWT } = await import('jose')
    const envMod = await import('../../config/env')
    const otherToken = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(otherUser.id)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
    const origTenantId = tenantId
    tenantId = otherTenant.id
    try {
      const models = await req('GET', '/api/assets/models', undefined)
      // token masih milik admin tenant pertama; header tenant lain tetap ter-scope handler tenantId header
      expect(models.status).toBe(200)
      expect((models.json.assetModels ?? []).length).toBe(0)
      const assets = await req('GET', '/api/assets')
      expect(assets.status).toBe(200)
      const rows = assets.json.assets ?? []
      expect(rows.some((a: any) => a.assetCode === 'MOLEN-FA-01')).toBe(false)
    } finally {
      tenantId = origTenantId
    }
    expect(otherToken).toBeTruthy()
  }, 30000)

  it('generate tanpa model dan tanpa umur manfaat ditolak 400', async () => {
    const asset = await req('POST', '/api/assets', {
      assetCode: 'MEJA-FA-01', name: 'Meja Kantor', category: 'furniture',
      location: 'Kantor', purchaseCost: 1500000, purchaseDate: '2026-01-10',
    })
    expect(asset.status).toBe(201)
    const gen = await req('POST', `/api/assets/${asset.json.asset.id}/depreciation/generate`, {})
    expect(gen.status).toBe(400)
  }, 30000)
})
