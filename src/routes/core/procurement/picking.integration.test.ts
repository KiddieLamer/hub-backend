/**
 * Regression test integrasi Stock Picking V1 (T-PICK-1..3): state computed
 * dari moves, check availability memakai reservasi existing, validate
 * parsial + backorder, transfer internal antar lokasi, isolasi tenant.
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

describe.skipIf(!hasDb)('Stock picking V1 integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let userId = ''
  let itemId = ''
  let locA = ''
  let locB = ''
  let pickingId = ''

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

  async function stockOf(): Promise<number> {
    const r = await req('GET', `/api/catalog/items/${itemId}`)
    return Number(r.json.item.stockQuantity)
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
    const [ta] = await db.insert(schema.tenants).values({ name: 'Picking A', slug: `pick-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'Picking B', slug: `pick-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    const [user] = await db.insert(schema.users).values({
      email: `pick-${stamp}@test.local`, passwordHash: 'x', fullName: 'Kasir Picking',
      platformRole: 'hub-admin', status: 'active',
    }).returning()
    userId = user.id

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'PICK-ITEM-1', name: 'Barang Picking', type: 'item', price: 5000, costPrice: 3000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 10,
    })
    expect(item.status).toBe(201)
    itemId = item.json.item.id

    const locResA = await req('POST', '/api/catalog/locations', { name: 'Gudang A', address: 'Jl. Picking A 1' })
    expect(locResA.status).toBe(201)
    locA = locResA.json.location.id
    const locResB = await req('POST', '/api/catalog/locations', { name: 'Gudang B', address: 'Jl. Picking B 2' })
    expect(locResB.status).toBe(201)
    locB = locResB.json.location.id

    const alloc = await req('POST', '/api/stock-movements/adjust', { itemId, quantity: 10, type: 'in', locationId: locA })
    expect(alloc.status).toBe(200)
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('delivery: create → state confirmed; availability mereservasi; validate parsial + backorder', async () => {
    const created = await req('POST', '/api/stock-pickings', {
      type: 'delivery',
      lines: [{ catalogItemId: itemId, quantity: 3, sourceLocationId: locA }],
    })
    expect(created.status).toBe(201)
    pickingId = created.json.picking.id
    expect(created.json.picking.state).toBe('confirmed')
    const moveId = created.json.picking.moves[0].id

    const avail = await req('POST', `/api/stock-pickings/${pickingId}/check-availability`)
    expect(avail.status).toBe(200)
    expect(avail.json.picking.state).toBe('assigned')
    expect(avail.json.picking.moves[0].quantityReserved).toBe(3)

    // Parsial tanpa konfirmasi backorder → 400, tidak ada yang terposting.
    const partialNoBo = await req('POST', `/api/stock-pickings/${pickingId}/validate`, {
      lines: [{ moveId, quantityDone: 2 }],
    })
    expect(partialNoBo.status).toBe(400)
    expect(await stockOf()).toBe(20)

    const validated = await req('POST', `/api/stock-pickings/${pickingId}/validate`, {
      lines: [{ moveId, quantityDone: 2 }],
      createBackorder: true,
    })
    expect(validated.status).toBe(200)
    expect(validated.json.picking.state).toBe('done')
    expect(validated.json.backorder).toBeTruthy()
    expect(await stockOf()).toBe(18)

    const bo = await req('GET', `/api/stock-pickings/${validated.json.backorder.id}`)
    expect(bo.json.picking.moves[0].quantityDemand).toBe(1)
    expect(bo.json.picking.backorderOfId).toBe(pickingId)

    // Validate kedua atas picking yang sama → 409.
    expect((await req('POST', `/api/stock-pickings/${pickingId}/validate`, {
      lines: [{ moveId, quantityDone: 1 }],
      createBackorder: true,
    })).status).toBe(409)
  }, 30000)

  it('transfer internal memindahkan saldo antar lokasi saat validate', async () => {
    const created = await req('POST', '/api/stock-pickings', {
      type: 'internal',
      lines: [{ catalogItemId: itemId, quantity: 4, sourceLocationId: locA, destinationLocationId: locB }],
    })
    expect(created.status).toBe(201)
    const id = created.json.picking.id
    const moveId = created.json.picking.moves[0].id

    expect((await req('POST', `/api/stock-pickings/${id}/check-availability`)).status).toBe(200)
    const validated = await req('POST', `/api/stock-pickings/${id}/validate`, {
      lines: [{ moveId, quantityDone: 4 }],
    })
    expect(validated.status).toBe(200)
    expect(validated.json.picking.state).toBe('done')

    const locs = await req('GET', `/api/catalog/items/${itemId}/stock-locations`)
    const balB = (locs.json.balances ?? []).find((b: any) => b.locationId === locB)
    expect(balB?.quantity).toBe(4)
    expect(await stockOf()).toBe(18)
  }, 30000)

  it('isolasi: picking tenant lain 404 dan item asing ditolak saat create', async () => {
    const cross = await req('GET', `/api/stock-pickings/${pickingId}`, undefined, otherTenantId)
    expect(cross.status).toBe(404)

    const bad = await req('POST', '/api/stock-pickings', {
      type: 'delivery',
      lines: [{ catalogItemId: '00000000-0000-0000-0000-000000000000', quantity: 1 }],
    })
    expect(bad.status).toBe(404)
  }, 30000)
})
