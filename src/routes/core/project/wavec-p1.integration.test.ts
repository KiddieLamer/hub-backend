/**
 * Regression test integrasi P1-c (Gelombang C): transisi status proyek,
 * gate Done sosial via PATCH, atomik create task, lifecycle aset,
 * workflow tiket support, dan ledger penjualan POS.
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

describe.skipIf(!hasDb)('P1-c wave C integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let adminId = ''
  let memberId = ''
  let outsiderId = ''
  let cleanupUsers: string[] = []
  let projectId = ''
  let backlogColId = ''
  let doneColId = ''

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

  beforeAll(async () => {
    const dbMod = await import('../../../db')
    const schemaMod = await import('../../../db/schema')
    const envMod = await import('../../../config/env')
    const appMod = await import('../../../app')
    const { SignJWT } = await import('jose')
    const { eq, and } = await import('drizzle-orm')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [ta] = await db.insert(schema.tenants).values({ name: 'WaveC P1 A', slug: `wavecp1-a-${stamp}` }).returning()
    const [tb] = await db.insert(schema.tenants).values({ name: 'WaveC P1 B', slug: `wavecp1-b-${stamp}` }).returning()
    tenantId = ta.id
    otherTenantId = tb.id

    async function makeUser(email: string): Promise<string> {
      const [u] = await db.insert(schema.users).values({
        email, passwordHash: 'x', fullName: email.split('@')[0], platformRole: 'hub-admin', status: 'active',
      }).returning()
      cleanupUsers.push(u.id)
      return u.id
    }
    adminId = await makeUser(`wavecp1-ad-${stamp}@test.local`)
    memberId = await makeUser(`wavecp1-m-${stamp}@test.local`)
    outsiderId = await makeUser(`wavecp1-out-${stamp}@test.local`)
    await db.insert(schema.tenantMembers).values([
      { tenantId, userId: adminId, role: 'admin' },
      { tenantId, userId: memberId, role: 'member' },
      { tenantId: otherTenantId, userId: outsiderId, role: 'member' },
    ])

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const proj = await req('POST', '/api/projects', {
      projectCode: 'WAVEC-P1-001', name: 'Proyek P1C', projectManagerId: adminId,
    })
    expect(proj.status).toBe(201)
    projectId = proj.json.project.id

    const cols = await db.select().from(schema.kanbanColumns)
      .where(eq(schema.kanbanColumns.projectId, projectId))
      .orderBy(schema.kanbanColumns.position)
    backlogColId = cols[0].id
    doneColId = cols[cols.length - 1].id
    expect(cols[cols.length - 1].name).toBe('Done')
    void and
    const ses = await req('POST', '/api/pos-sessions', { openingCash: '0.00' })
    expect(ses.status).toBe(201)
    expect((await req('POST', `/api/pos-sessions/${ses.json.session.id}/open`)).status).toBe(200)
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) {
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
        await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      }
      for (const uid of cleanupUsers) await db.delete(schema.users).where(eq(schema.users.id, uid)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('transisi status proyek berpagar', async () => {
    expect((await req('PATCH', `/api/projects/${projectId}`, { status: 'completed' })).status).toBe(409)
    expect((await req('PATCH', `/api/projects/${projectId}`, { status: 'active' })).status).toBe(200)
    expect((await req('PATCH', `/api/projects/${projectId}`, { status: 'planning' })).status).toBe(409)
    expect((await req('PATCH', `/api/projects/${projectId}`, { status: 'completed' })).status).toBe(200)
    expect((await req('PATCH', `/api/projects/${projectId}`, { status: 'active' })).status).toBe(409)
  }, 30000)

  it('gate Done sosial berlaku juga via PATCH; create task atomik untuk assignee asing', async () => {
    const created = await req('POST', '/api/tasks', {
      projectId, columnId: backlogColId, title: 'Konten sosmed', taskType: 'social_media',
    })
    expect(created.status).toBe(201)
    const taskId = created.json.task.id

    const blocked = await req('PATCH', `/api/tasks/${taskId}`, { columnId: doneColId })
    expect(blocked.status).toBe(400)

    const allowed = await req('PATCH', `/api/tasks/${taskId}`, {
      columnId: doneColId,
      channels: ['tiktok'],
      channelLinks: { tiktok: 'https://www.tiktok.com/@hub/video/1' },
    })
    expect(allowed.status).toBe(200)

    const before = await req('GET', `/api/tasks?projectId=${projectId}`)
    const countBefore = (before.json.tasks ?? []).length
    const badAssignee = await req('POST', '/api/tasks', {
      projectId, columnId: backlogColId, title: 'Task assignee asing', assignedTo: outsiderId,
    })
    expect(badAssignee.status).toBe(404)
    const after = await req('GET', `/api/tasks?projectId=${projectId}`)
    expect((after.json.tasks ?? []).length).toBe(countBefore)
  }, 30000)

  it('assets: handover/maintenance/return berpagar status dan membership', async () => {
    const created = await req('POST', '/api/assets', {
      assetCode: 'WAVEC-P1-A1', name: 'Laptop Uji', category: 'IT', location: 'Kantor',
    })
    expect(created.status).toBe(201)
    const assetId = created.json.asset.id

    expect((await req('POST', `/api/assets/${assetId}/handover`, { newUserId: outsiderId })).status).toBe(404)
    expect((await req('POST', `/api/assets/${assetId}/handover`, { newUserId: memberId })).status).toBe(200)

    const maint = await req('POST', `/api/assets/${assetId}/maintenance`, {
      maintenanceDate: '2026-12-01', cost: 150000, description: 'Servis berkala',
    })
    expect(maint.status).toBe(201)

    expect((await req('POST', `/api/assets/${assetId}/handover`, { newUserId: memberId })).status).toBe(409)

    const returned = await req('POST', `/api/assets/${assetId}/return`)
    expect(returned.status).toBe(200)
    expect(returned.json.asset.status).toBe('available')
  }, 30000)

  it('support: transisi berpagar, reopen mengosongkan resolvedAt, assign tervalidasi', async () => {
    const created = await req('POST', '/api/compliance/tickets', {
      ticketNumber: 'TKT-P1-001', category: 'bug', subject: 'Uji alur', description: 'Detail',
    })
    expect(created.status).toBe(201)
    const ticketId = created.json.ticket.id

    const resolved = await req('POST', `/api/compliance/tickets/${ticketId}/status`, { status: 'resolved' })
    expect(resolved.status).toBe(200)
    expect(resolved.json.ticket.resolvedAt).toBeTruthy()

    const reopened = await req('POST', `/api/compliance/tickets/${ticketId}/status`, { status: 'in_progress' })
    expect(reopened.status).toBe(200)
    expect(reopened.json.ticket.resolvedAt).toBeNull()

    expect((await req('POST', `/api/compliance/tickets/${ticketId}/status`, { status: 'closed' })).status).toBe(200)
    expect((await req('POST', `/api/compliance/tickets/${ticketId}/status`, { status: 'open' })).status).toBe(409)

    const created2 = await req('POST', '/api/compliance/tickets', {
      ticketNumber: 'TKT-P1-002', category: 'complaint', subject: 'Uji assign', description: 'Detail',
    })
    const t2 = created2.json.ticket.id
    expect((await req('POST', `/api/compliance/tickets/${t2}/assign`, { userId: outsiderId })).status).toBe(404)
    expect((await req('POST', `/api/compliance/tickets/${t2}/assign`, { userId: memberId })).status).toBe(200)
  }, 30000)

  it('POS: ledger penjualan dengan snapshot harga dan stok berkurang', async () => {
    const item = await req('POST', '/api/catalog/items', {
      itemCode: 'WAVEC-P1-POS', name: 'Barang POS P1C', type: 'item', price: 15000, costPrice: 10000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 5,
    })
    expect(item.status).toBe(201)
    const itemId = item.json.item.id

    const sale = await req('POST', '/api/pos-sales', {
      items: [{ catalogItemId: itemId, quantity: 2 }],
      paymentMethod: 'cash',
    })
    expect(sale.status).toBe(201)
    expect(sale.json.posSale.saleNumber).toMatch(/^POS-/)
    expect(sale.json.posSale.total).toBe('30000.00')

    const detail = await req('GET', `/api/pos-sales/${sale.json.posSale.id}`)
    expect(detail.status).toBe(200)
    expect(detail.json.lines).toHaveLength(1)
    expect(detail.json.lines[0].unitPrice).toBe('15000.00')
    expect(detail.json.lines[0].unitCost).toBe('10000.00')
    expect(detail.json.lines[0].stockMovementId).toBeTruthy()

    const list = await req('GET', '/api/pos-sales?limit=5')
    expect((list.json.posSales ?? []).some((s: any) => s.id === sale.json.posSale.id)).toBe(true)

    const after = await req('GET', `/api/catalog/items/${itemId}`)
    expect(Number(after.json.item.stockQuantity)).toBe(3)
  }, 30000)
})
