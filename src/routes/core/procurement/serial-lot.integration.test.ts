/**
 * Regression test Serial/Lot tracking: receipt lote/serial saat
 * validate, konsumsi FIFO saat delivery, serial spesifik wajib ada,
 * dan isolasi tenant pada endpoint lots.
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

describe.skipIf(!hasDb)('serial lot tracking integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let lotItemId = ''
  let serialItemId = ''

  async function req(method: string, path: string, body?: unknown, tid = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tid }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  async function pickingFlow(type: string, lines: any[]) {
    const created = await req('POST', '/api/stock-pickings', { type, lines })
    expect(created.status).toBe(201)
    const picking = created.json.picking
    if (type !== 'receipt') {
      const checked = await req('POST', `/api/stock-pickings/${picking.id}/check-availability`)
      expect(checked.status).toBe(200)
    }
    const done = await req('POST', `/api/stock-pickings/${picking.id}/validate`, {
      lines: picking.moves.map((mv: any) => ({ moveId: mv.id, quantityDone: mv.quantityDemand })),
      createBackorder: false,
    })
    return { picking, done }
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Lot Tenant', slug: `lot-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'Lot Other', slug: `lot-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [admin] = await db.insert(schema.users).values({
      email: `lot-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin Lot',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const lotItem = await req('POST', '/api/catalog/items', {
      itemCode: 'LOT-SEMEN', name: 'Semen Lot Uji', type: 'item', price: 68000, costPrice: 58000,
      unit: 'sak', isTrackInventory: true, stockQuantity: 0,
    })
    expect(lotItem.status).toBe(201)
    lotItemId = lotItem.json.item.id

    const serialItem = await req('POST', '/api/catalog/items', {
      itemCode: 'SER-LAPTOP', name: 'Laptop Site', type: 'item', price: 12000000, costPrice: 10000000,
      unit: 'unit', isTrackInventory: true, trackSerial: true, stockQuantity: 0,
    })
    expect(serialItem.status).toBe(201)
    serialItemId = serialItem.json.item.id
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (otherTenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      if (adminId) await db.delete(schema.users).where(eq(schema.users.id, adminId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('lot FIFO: dua receipt batch, delivery 120 menghabiskan batch A lalu 20 dari B', async () => {
    const r1 = await pickingFlow('receipt', [{ catalogItemId: lotItemId, quantity: 100, lotCode: 'BATCH-A' }])
    expect(r1.done.status).toBe(200)
    const r2 = await pickingFlow('receipt', [{ catalogItemId: lotItemId, quantity: 50, lotCode: 'BATCH-B' }])
    expect(r2.done.status).toBe(200)

    const lots1 = await req('GET', `/api/catalog/items/${lotItemId}/lots`)
    expect(lots1.status).toBe(200)
    expect(lots1.json.totalQuantity).toBe(150)

    const del = await pickingFlow('delivery', [{ catalogItemId: lotItemId, quantity: 120 }])
    expect(del.done.status).toBe(200)
    const allocs = del.done.json.picking?.moves?.[0]?.lotAllocations ?? []
    expect(allocs).toHaveLength(2)
    expect(allocs[0]).toMatchObject({ lotCode: 'BATCH-A', quantity: 100 })
    expect(allocs[1]).toMatchObject({ lotCode: 'BATCH-B', quantity: 20 })

    const lots2 = await req('GET', `/api/catalog/items/${lotItemId}/lots`)
    const byCode = new Map(lots2.json.lots.map((l: any) => [l.lotCode, l.quantity]))
    expect(byCode.get('BATCH-A')).toBe(0)
    expect(byCode.get('BATCH-B')).toBe(30)
  }, 90000)

  it('serial: receipt 2 unit, delivery SN-001 spesifik, serial asing ditolak 400', async () => {
    const receipt = await pickingFlow('receipt', [{
      catalogItemId: serialItemId, quantity: 2, serialNumbers: ['SN-001', 'SN-002'],
    }])
    expect(receipt.done.status).toBe(200)

    const badCreate = await req('POST', '/api/stock-pickings', {
      type: 'delivery', lines: [{ catalogItemId: serialItemId, quantity: 1 }],
    })
    expect(badCreate.status).toBe(400)

    const del = await pickingFlow('delivery', [{
      catalogItemId: serialItemId, quantity: 1, serialNumbers: ['SN-001'],
    }])
    expect(del.done.status).toBe(200)
    const allocs = del.done.json.picking?.moves?.[0]?.lotAllocations ?? []
    expect(allocs).toHaveLength(1)
    expect(allocs[0].lotCode).toBe('SN-001')

    const lots = await req('GET', `/api/catalog/items/${serialItemId}/lots`)
    const remaining = lots.json.lots.filter((l: any) => l.quantity > 0).map((l: any) => l.serialNumber)
    expect(remaining).toEqual(['SN-002'])
  }, 90000)

  it('isolasi tenant: lots item tenant lain tidak terlihat (404)', async () => {
    const res = await req('GET', `/api/catalog/items/${lotItemId}/lots`, undefined, otherTenantId)
    expect(res.status).toBe(404)
  }, 30000)
})
