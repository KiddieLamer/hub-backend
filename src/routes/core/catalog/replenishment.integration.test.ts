/**
 * Regression test replenishment: item terlacak di bawah stok minimum
 * muncul sebagai saran dengan tersedia = stok - reservasi aktif dan
 * kuantitas saran menuju stok maksimum; tenant lain tidak melihatnya.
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

describe.skipIf(!hasDb)('replenishment suggestions integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Replenish Tenant', slug: `rep-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'Replenish Other', slug: `rep-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [admin] = await db.insert(schema.users).values({
      email: `rep-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin Rep',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    // Item di bawah minimum setelah reservasi: stok 5, reservasi 3, min 20, maks 100
    const low = await req('POST', '/api/catalog/items', {
      itemCode: 'REP-LOW', name: 'Semen Replenish', type: 'item', price: 68000, costPrice: 58000,
      unit: 'sak', isTrackInventory: true, stockQuantity: 5, minQty: 20, maxQty: 100,
    })
    expect(low.status).toBe(201)
    await db.insert(schema.stockReservations).values({
      tenantId, itemId: low.json.item.id, quantity: 3, status: 'active', createdBy: adminId,
    })

    // Item sehat (tersedia >= minimum) tidak boleh muncul
    const okItem = await req('POST', '/api/catalog/items', {
      itemCode: 'REP-OK', name: 'Besi Aman', type: 'item', price: 140000, costPrice: 120000,
      unit: 'btg', isTrackInventory: true, stockQuantity: 500, minQty: 20, maxQty: 100,
    })
    expect(okItem.status).toBe(201)

    // Item tanpa minimum tidak pernah disarankan
    const noMin = await req('POST', '/api/catalog/items', {
      itemCode: 'REP-NOMIN', name: 'Pasir Bebas', type: 'item', price: 200000, costPrice: 150000,
      unit: 'm3', isTrackInventory: true, stockQuantity: 0,
    })
    expect(noMin.status).toBe(201)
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

  it('saran hanya item kritis dengan hitungan tersedia dan kuantitas saran yang benar', async () => {
    const res = await req('GET', '/api/catalog/items/reorder-suggestions')
    expect(res.status).toBe(200)
    const rows = res.json.suggestions ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0].itemCode).toBe('REP-LOW')
    expect(rows[0].reservedQuantity).toBe(3)
    expect(rows[0].availableQuantity).toBe(2)
    expect(rows[0].suggestedQuantity).toBe(98)
  }, 30000)

  it('isolasi tenant: header tenant lain tidak melihat saran tenant ini', async () => {
    const res = await req('GET', '/api/catalog/items/reorder-suggestions', undefined, otherTenantId)
    expect(res.status).toBe(200)
    expect(res.json.suggestions ?? []).toHaveLength(0)
  }, 30000)
})
