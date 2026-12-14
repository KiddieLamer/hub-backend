/**
 * Regression test Finance lanjutan: lock date, year-end closing,
 * journal audit, dan verifikasi hash chain (data inalterability).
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

describe.skipIf(!hasDb)('finance lock date + hash chain integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let token = ''
  let userId = ''
  let clientId = ''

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

  async function makeInvoice(issueDate: string) {
    const inv = await req('POST', '/api/finance/invoices', {
      clientId, issueDate, dueDate: '2027-01-01', taxRate: 0,
      items: [{ itemName: 'Jasa Tutup Buku', quantity: 1, unitPrice: 100000 }],
    })
    expect(inv.status).toBe(201)
    return inv.json.invoice.id as string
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Close Tenant', slug: `close-${stamp}` }).returning()
    tenantId = tenant.id

    const [user] = await db.insert(schema.users).values({
      email: `close-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin Close',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })
    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Close' }).returning()
    clientId = client.id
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

  it('hash chain utuh setelah posting invoice; journal audit memuat entri', async () => {
    const invId = await makeInvoice('2026-03-01')
    expect((await req('POST', `/api/finance/invoices/${invId}/status`, { status: 'sent' })).status).toBe(200)

    const verify = await req('GET', '/api/finance/reports/hash-chain/verify')
    expect(verify.status).toBe(200)
    expect(verify.json.ok).toBe(true)
    expect(verify.json.checked).toBeGreaterThanOrEqual(1)

    const audit = await req('GET', '/api/finance/reports/journal-audit?from=2026-03-01&to=2026-03-31')
    expect(audit.status).toBe(200)
    expect(audit.json.entries.some((e: any) => e.sourceType === 'invoice_issued' && e.createdByName === 'Admin Close')).toBe(true)
  }, 90000)

  it('lock date: posting sebelum/sama lock ditolak 400, sesudah lock lolos', async () => {
    const locked = await req('POST', '/api/finance/journal-entries/lock-date', { lockDate: '2026-06-30' })
    expect(locked.status).toBe(200)

    const beforeLock = await makeInvoice('2026-06-01')
    const rejected = await req('POST', `/api/finance/invoices/${beforeLock}/status`, { status: 'sent' })
    expect(rejected.status).toBe(400)

    const afterLock = await makeInvoice('2026-07-01')
    expect((await req('POST', `/api/finance/invoices/${afterLock}/status`, { status: 'sent' })).status).toBe(200)
  }, 90000)

  it('year-end close: mengunci 31 Des dan menolak penutupan ganda', async () => {
    const closed = await req('POST', '/api/finance/journal-entries/year-end-close', { year: 2026 })
    expect(closed.status).toBe(201)
    expect(closed.json.fiscalClosing.lockDate).toBe('2026-12-31')
    expect((await req('POST', '/api/finance/journal-entries/year-end-close', { year: 2026 })).status).toBe(409)

    const list = await req('GET', '/api/finance/journal-entries/fiscal-closings')
    expect(list.json.fiscalClosings).toHaveLength(1)
  }, 60000)

  it('tamper: mengubah memo jurnal lama terdeteksi verify pada nomor itu', async () => {
    const { eq } = await import('drizzle-orm')
    const [first] = await db.select().from(schema.journalEntries)
      .where(eq(schema.journalEntries.tenantId, tenantId))
      .orderBy(schema.journalEntries.journalNumber)
      .limit(1)
    expect(first).toBeTruthy()
    await db.update(schema.journalEntries).set({ memo: 'DIOBAH TAMPER' }).where(eq(schema.journalEntries.id, first.id))

    const verify = await req('GET', '/api/finance/reports/hash-chain/verify')
    expect(verify.json.ok).toBe(false)
    expect(verify.json.brokenAt).toBe(first.journalNumber)
  }, 60000)
})
