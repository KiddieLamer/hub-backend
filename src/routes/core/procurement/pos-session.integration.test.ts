/**
 * Regression test integrasi POS Session V1 (keputusan Q1–Q4): gerbang sesi
 * pada checkout, satu sesi aktif per tenant, preview closing, closing
 * transaksional dengan jurnal selisih ke 9101 + flag manajer.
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

describe.skipIf(!hasDb)('POS session V1 integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let token = ''
  let userId = ''
  let itemId = ''
  let sessionId = ''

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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'POS Session', slug: `possess-${stamp}` }).returning()
    tenantId = tenant.id

    const [user] = await db.insert(schema.users).values({
      email: `possess-${stamp}@test.local`, passwordHash: 'x', fullName: 'Kasir Sesi',
      platformRole: 'hub-admin', status: 'active',
    }).returning()
    userId = user.id

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'POSSES-ITEM', name: 'Barang Sesi', type: 'item', price: 15000, costPrice: 10000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 10,
    })
    expect(item.status).toBe(201)
    itemId = item.json.item.id
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('checkout tanpa sesi opened ditolak 409; sesi kedua saat aktif ditolak 409', async () => {
    const noSession = await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 1 }] })
    expect(noSession.status).toBe(409)

    const created = await req('POST', '/api/pos-sessions', { openingCash: '100000.00' })
    expect(created.status).toBe(201)
    expect(created.json.session.state).toBe('opening_control')
    sessionId = created.json.session.id

    const second = await req('POST', '/api/pos-sessions', { openingCash: '0.00' })
    expect(second.status).toBe(409)

    // Masih opening_control — checkout tetap ditolak.
    expect((await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 1 }] })).status).toBe(409)

    expect((await req('POST', `/api/pos-sessions/${sessionId}/open`)).status).toBe(200)
  }, 30000)

  it('preview closing menghitung ekspektasi kas dari penjualan sesi', async () => {
    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 2 }],
      paymentMethod: 'cash',
    })
    expect(sale.status).toBe(201)

    const transfer = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 1 }],
      paymentMethod: 'transfer',
    })
    expect(transfer.status).toBe(201)

    const detail = await req('GET', `/api/pos-sales/${sale.json.posSale.id}`)
    expect(detail.json.posSale.sessionId).toBe(sessionId)

    const preview = await req('GET', `/api/pos-sessions/${sessionId}/closing-preview`)
    expect(preview.status).toBe(200)
    expect(preview.json.ordersDetails).toMatchObject({ count: 2, amount: '45000.00' })
    expect(preview.json.defaultCashDetails.expectedCash).toBe('130000.00')
    expect(preview.json.nonCashPaymentMethods).toEqual([
      { name: 'transfer', count: 1, amount: '15000.00' },
    ])
  }, 30000)

  it('closing: cancel mengembalikan opened; closing final menjurnal selisih + flag manajer', async () => {
    expect((await req('POST', `/api/pos-sessions/${sessionId}/request-closing`)).status).toBe(200)
    expect((await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 1 }] })).status).toBe(409)

    expect((await req('POST', `/api/pos-sessions/${sessionId}/cancel-closing`)).status).toBe(200)
    expect((await req('POST', '/api/pos-sales', { items: [{ catalogItemId: itemId, quantity: 1 }] })).status).toBe(201)

    expect((await req('POST', `/api/pos-sessions/${sessionId}/request-closing`)).status).toBe(200)
    // Kas terhitung lebih 5000 dari ekspektasi (100000 + tunai 30000+15000).
    const closed = await req('POST', `/api/pos-sessions/${sessionId}/closing`, { countedCash: '150000.00' })
    expect(closed.status).toBe(200)
    expect(closed.json.session.state).toBe('closed')
    expect(closed.json.session.expectedCash).toBe('145000.00')
    expect(closed.json.session.difference).toBe('5000.00')
    expect(closed.json.session.managerFlagged).toBe(true)

    const { eq } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries)
      .where(eq(schema.journalEntries.sourceId, sessionId))
    expect(entry.sourceType).toBe('pos_session_closing')
    const lines = await db.select().from(schema.journalLines).where(eq(schema.journalLines.journalEntryId, entry.id))
    const accounts = await db.select().from(schema.accounts).where(eq(schema.accounts.tenantId, tenantId))
    const codeOf = new Map(accounts.map((a: any) => [a.id, a.code]))
    const byCode = new Map(lines.map((l: any) => [codeOf.get(l.accountId), l]))
    expect(byCode.get('1001')?.debit).toBe('5000.00')
    expect(byCode.get('9101')?.credit).toBe('5000.00')

    expect((await req('POST', `/api/pos-sessions/${sessionId}/closing`, { countedCash: '145000.00' })).status).toBe(409)
  }, 30000)
})
