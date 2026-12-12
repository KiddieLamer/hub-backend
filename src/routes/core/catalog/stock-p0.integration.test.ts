/**
 * Regression test integrasi P0-catalog: kebenaran stok terkunci, isolasi
 * tenant, dan read path aman. Membutuhkan DATABASE_URL (dimuat dari .env
 * lokal bila process.env belum ada); bila tidak ada, suite di-skip.
 * Data scratch dibuat di tenant sendiri dan dibersihkan di afterAll.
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

describe.skipIf(!hasDb)('P0-catalog stock integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let otherTenantId: string
  let userId: string
  let itemId = ''
  let projectId = ''
  const poIds: string[] = []

  async function req(method: string, path: string, body?: unknown, tenant = tenantId, platformScope = false) {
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

  async function stockOf(id: string): Promise<number> {
    const { eq } = await import('drizzle-orm')
    const row = await db.query.catalogItems.findFirst({ where: eq(schema.catalogItems.id, id), columns: { stockQuantity: true } })
    return row.stockQuantity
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P0 Catalog Test', slug: `p0cat-${stamp}` }).returning()
    const [other] = await db.insert(schema.tenants).values({ name: 'P0 Catalog Other', slug: `p0cat-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = other.id

    const [user] = await db
      .insert(schema.users)
      .values({ email: `p0cat-${stamp}@test.local`, passwordHash: 'x', fullName: 'P0 Catalog Tester', platformRole: 'hub-admin', status: 'active' })
      .returning()
    userId = user.id

    const [project] = await db
      .insert(schema.projects)
      .values({ tenantId, projectCode: `PRJ-P0CAT-${stamp}`, name: 'Proyek Uji P0 Catalog', projectManagerId: userId, createdBy: userId })
      .returning()
    projectId = project.id

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
  }, 30000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.stockMovements).where(eq(schema.stockMovements.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.stockCountLines).where(eq(schema.stockCountLines.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.stockCounts).where(eq(schema.stockCounts.tenantId, tenantId)).catch(() => {})
        for (const poId of poIds) {
          await db.delete(schema.poItems).where(eq(schema.poItems.poId, poId)).catch(() => {})
          await db.delete(schema.pos).where(eq(schema.pos.id, poId)).catch(() => {})
        }
        await db.delete(schema.catalogItems).where(eq(schema.catalogItems.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.catalogItems).where(eq(schema.catalogItems.tenantId, otherTenantId)).catch(() => {})
        await db.delete(schema.vendors).where(eq(schema.vendors.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.suppliers).where(eq(schema.suppliers.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.projects).where(eq(schema.projects.tenantId, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('itemCode unik per tenant: sama lintas tenant boleh, duplikat se-tenant 409', async () => {
    const payload = { itemCode: 'SKU-P0CAT-1', name: 'Item Uji', type: 'item', price: 1000, costPrice: 800, unit: 'pcs', isTrackInventory: true, stockQuantity: 10 }
    const a = await req('POST', '/api/catalog/items', payload)
    expect(a.status).toBe(201)
    itemId = a.json.item.id

    const b = await req('POST', '/api/catalog/items', payload, otherTenantId)
    expect(b.status).toBe(201)

    const dup = await req('POST', '/api/catalog/items', payload)
    expect(dup.status).toBe(409)
  }, 30000)

  it('PATCH item menolak perubahan stockQuantity, nilai sama diabaikan', async () => {
    const bad = await req('PATCH', `/api/catalog/items/${itemId}`, { stockQuantity: 99 })
    expect(bad.status).toBe(400)

    const same = await req('PATCH', `/api/catalog/items/${itemId}`, { stockQuantity: 10, name: 'Item Uji 2' })
    expect(same.status).toBe(200)
    expect(await stockOf(itemId)).toBe(10)
  }, 30000)

  it('adjustment & items stock: movement bertanda lewat service terkunci', async () => {
    const out = await req('POST', '/api/stock-movements/adjust', { itemId, quantity: 4, type: 'out' })
    expect(out.status).toBe(200)
    expect(await stockOf(itemId)).toBe(6)

    const moves = await req('GET', `/api/stock-movements?catalogItemId=${itemId}`)
    const last = (moves.json.movements ?? []).find((m: any) => m.movementType === 'adjustment_opname')
    expect(last.quantity).toBe(-4)

    const sub = await req('POST', `/api/catalog/items/${itemId}/stock`, { quantity: 7, action: 'subtract' })
    expect(sub.status).toBe(400)
    expect(await stockOf(itemId)).toBe(6)

    const add = await req('POST', `/api/catalog/items/${itemId}/stock`, { quantity: 2, action: 'add' })
    expect(add.status).toBe(200)
    expect(await stockOf(itemId)).toBe(8)
  }, 30000)

  it('adjust konkuren: tepat satu yang berhasil, stok tidak negatif', async () => {
    const [r1, r2] = await Promise.all([
      req('POST', '/api/stock-movements/adjust', { itemId, quantity: 6, type: 'out' }),
      req('POST', '/api/stock-movements/adjust', { itemId, quantity: 6, type: 'out' }),
    ])
    expect([r1.status, r2.status].sort()).toEqual([200, 400])
    expect(await stockOf(itemId)).toBe(2)
  }, 30000)

  it('opname absolut: approve menetapkan stok ke fisik terhitung meski ada mutasi antara', async () => {
    const created = await req('POST', '/api/catalog/stock-counts', { itemIds: [itemId] })
    expect(created.status).toBe(201)
    const countId = created.json.count.id
    const lineId = created.json.count.lines[0].id

    // Mutasi di antara draft dan approve: +5 → stok 7 (snapshot draft = 2)
    const interim = await req('POST', '/api/stock-movements/adjust', { itemId, quantity: 5, type: 'in' })
    expect(interim.status).toBe(200)
    expect(await stockOf(itemId)).toBe(7)

    const patched = await req('PATCH', `/api/catalog/stock-counts/${countId}`, { lines: [{ id: lineId, physicalQty: 11 }] })
    expect(patched.status).toBe(200)

    const approved = await req('POST', `/api/catalog/stock-counts/${countId}/approve`)
    expect(approved.status).toBe(200)
    // Absolut: akhir = fisik (11), bukan 7 + variance lama (11-2)=16.
    expect(await stockOf(itemId)).toBe(11)
  }, 30000)

  it('project-use: proyek tenant lain ditolak, movement keluar tercatat', async () => {
    const bogus = await req('POST', '/api/stock-movements/project-use', { itemId, projectId: '00000000-0000-0000-0000-000000000000', quantity: 1 })
    expect(bogus.status).toBe(400)

    const ok = await req('POST', '/api/stock-movements/project-use', { itemId, projectId, quantity: 3 })
    expect(ok.status).toBe(200)
    expect(await stockOf(itemId)).toBe(8)
  }, 30000)

  it('soft-delete vendor: hilang dari list dan tidak bisa dipakai PO baru', async () => {
    const v = await req('POST', '/api/procurement/vendors', { companyName: 'Vendor Uji P0' })
    expect(v.status).toBe(201)
    const vendorId = v.json.vendor.id

    const del = await req('DELETE', `/api/procurement/vendors/${vendorId}`)
    expect(del.status).toBe(200)

    const list = await req('GET', '/api/procurement/vendors')
    expect((list.json.vendors ?? []).some((x: any) => x.id === vendorId)).toBe(false)

    const po = await req('POST', '/api/procurement/purchase-orders', {
      poNumber: 'PO-UJI-DEL',
      vendorId,
      subtotal: 1000,
      grandTotal: 1000,
    })
    expect(po.status).toBe(400)
  }, 30000)

  it('platform scope: list kosong aman dan mutasi catalog ditolak 400 (bukan 500)', async () => {
    const list = await req('GET', '/api/catalog/items', undefined, tenantId, true)
    expect(list.status).toBe(200)
    expect(list.json.items).toHaveLength(0)

    const mut = await req('POST', '/api/catalog/items', { itemCode: 'SKU-PLAT', name: 'X', type: 'item', price: 1 }, tenantId, true)
    expect(mut.status).toBe(400)
  }, 30000)

  it('core PO receive: guard status & over-receive, stok naik transaksional', async () => {
    const sup = await req('POST', '/api/suppliers', { supplierCode: 'SUP-UJI-1', companyName: 'Supplier Uji' })
    expect(sup.status).toBe(201)

    const poRes = await req('POST', '/api/pos', {
      poNumber: 'PO-CORE-UJI-1',
      supplierId: sup.json.supplier.id,
      orderDate: '2026-12-12',
      items: [{ catalogItemId: itemId, quantityOrdered: 10, unitCost: 1000 }],
    })
    expect(poRes.status).toBe(201)
    const poId = poRes.json.purchaseOrder.id
    poIds.push(poId)

    const detail = await req('GET', `/api/pos/${poId}`)
    const poItemId = detail.json.purchaseOrder.items[0].id

    const early = await req('POST', `/api/pos/${poId}/receive`, { items: [{ poItemId, quantityReceived: 1 }] })
    expect(early.status).toBe(409)

    const appr = await req('POST', `/api/pos/${poId}/status`, { status: 'approved' })
    expect(appr.status).toBe(200)
    const ordered = await req('POST', `/api/pos/${poId}/status`, { status: 'ordered' })
    expect(ordered.status).toBe(200)

    const over = await req('POST', `/api/pos/${poId}/receive`, { items: [{ poItemId, quantityReceived: 11 }] })
    expect(over.status).toBe(400)
    expect(await stockOf(itemId)).toBe(8)

    const before = await stockOf(itemId)
    const recv = await req('POST', `/api/pos/${poId}/receive`, { items: [{ poItemId, quantityReceived: 10 }] })
    expect(recv.status).toBe(200)
    expect(recv.json.status).toBe('received')
    expect(await stockOf(itemId)).toBe(before + 10)
  }, 30000)
})
