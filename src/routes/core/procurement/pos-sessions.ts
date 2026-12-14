import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { posSessions, posConfigs, posSales, posCashMovements, posTables, posStores, posPricelists, posPricelistItems, posGiftcards, financeTaxCodes, tenants, catalogItems, posTableBookings, users, tenantMembers } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { postJournalEntry, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { fromCents, toCents } from '../../../lib/money'
import { recordAuditTx } from '../../../lib/audit'
import { hashPassword, comparePassword } from '../../../lib/password'

type Variables = AuthVariables & TenantVariables

// POS Session (V1, keputusan Q1–Q4 di docs/odoo-adoption/05-open-questions.md):
// jurnal per sale dipertahankan; sesi hanya menandai periode kasir dan
// closing mencatat selisih kas ke akun 9101 dengan flag review manajer.
export const posSessionsRouter = new Hono<{ Variables: Variables }>()
posSessionsRouter.use('*', authMiddleware)
posSessionsRouter.use('*', tenantMiddleware)
posSessionsRouter.use('*', platformScopeGuard('/api/pos-sessions', (c) => c.json({ sessions: [], total: 0 })))
posSessionsRouter.use('*', requireModuleAccess('procurement:read', 'procurement:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class SessionError extends Error {
  status: 404 | 409
  constructor(status: 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

type LockedSession = {
  id: string; sessionNumber: string; state: string; openingCash: string
}

async function lockSession(tx: Tx, tenantId: string, id: string): Promise<LockedSession | null> {
  const rows = await tx.execute(sql`
    select id, session_number, state, opening_cash from pos_sessions
    where id = ${id} and tenant_id = ${tenantId}
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return {
    id: String(r.id), sessionNumber: String(r.session_number),
    state: String(r.state), openingCash: String(r.opening_cash),
  }
}

async function cashSalesTotalCents(tx: Tx, tenantId: string, sessionId: string): Promise<bigint> {
  // Porsi tunai per penjualan: baris pembayaran tunai (split payment),
  // fallback header payment_method untuk penjualan lama tanpa baris.
  const rows = await tx.execute(sql`
    select coalesce(sum(coalesce(
        (select sum(pay.amount) from pos_sale_payments pay where pay.pos_sale_id = s.id and pay.method = 'cash'),
        case when s.payment_method = 'cash' and not exists (select 1 from pos_sale_payments pay where pay.pos_sale_id = s.id) then s.total else 0 end
      )), 0) as total
    from pos_sales s
    where s.tenant_id = ${tenantId} and s.session_id = ${sessionId} and s.status = 'posted'
  `)
  return toCents(String((rows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
}

async function cashMovementsNetCents(tx: Tx, tenantId: string, sessionId: string): Promise<bigint> {
  const rows = await tx.execute(sql`
    select coalesce(sum(case when direction = 'in' then amount else -amount end), 0) as net
    from pos_cash_movements
    where tenant_id = ${tenantId} and session_id = ${sessionId}
  `)
  return toCents(String((rows as unknown as Array<Record<string, unknown>>)[0]?.net ?? '0.00'))
}

async function ensurePosConfig(tx: Tx, tenantId: string) {
  const [existing] = await tx.select().from(posConfigs).where(eq(posConfigs.tenantId, tenantId)).limit(1)
  if (existing) return existing
  const [row] = await tx.insert(posConfigs).values({ tenantId }).returning()
  return row
}

/** Tarif efektif: override config → tax code default penjualan tenant → 11%. */
async function resolveEffectiveTaxRate(tx: Tx, tenantId: string, cfg: { taxRate: string | null }): Promise<string> {
  if (cfg.taxRate !== null && cfg.taxRate !== undefined) return String(cfg.taxRate)
  const [tenant] = await tx.select({ defaultSaleTaxId: tenants.defaultSaleTaxId }).from(tenants)
    .where(eq(tenants.id, tenantId)).limit(1)
  if (tenant?.defaultSaleTaxId) {
    const [code] = await tx.select({ rate: financeTaxCodes.rate }).from(financeTaxCodes)
      .where(and(eq(financeTaxCodes.id, tenant.defaultSaleTaxId), eq(financeTaxCodes.tenantId, tenantId)))
      .limit(1)
    if (code) return String(code.rate)
  }
  return '11.00'
}

const moneyString = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Nominal harus desimal skala-2')

const createSessionSchema = z.object({
  openingCash: moneyString.default('0.00'),
})

posSessionsRouter.post('/', validate(createSessionSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createSessionSchema>(c, 'json')!

  try {
    const session = await db.transaction(async (tx) => {
      await tx.insert(posConfigs).values({ tenantId: tenant.tenantId })
        .onConflictDoNothing({ target: [posConfigs.tenantId] })
      const [cfgRow] = await tx.select({ storeId: posConfigs.storeId }).from(posConfigs)
        .where(eq(posConfigs.tenantId, tenant.tenantId)).limit(1)
      const sessionNumber = await nextDocumentNumber(tx, tenant.tenantId, 'pos_session', new Date())
      const [row] = await tx.insert(posSessions).values({
        tenantId: tenant.tenantId,
        sessionNumber,
        openedBy: authUser.id,
        state: 'opening_control',
        openingCash: body.openingCash,
        storeId: cfgRow?.storeId ?? null,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_session.create', module: 'pos', recordId: row.id,
        newValues: { sessionNumber, openingCash: body.openingCash },
      }, auditMeta(c))
      return row
    })
    return c.json({ session }, 201)
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Sudah ada sesi POS aktif untuk tenant ini' }, 409)
    }
    throw e
  }
})

posSessionsRouter.post('/:id/open', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockSession(tx, tenant.tenantId, id)
      if (!row) throw new SessionError(404, 'POS session not found')
      if (row.state !== 'opening_control') {
        throw new SessionError(409, `Sesi berstatus ${row.state} tidak dapat dibuka`)
      }
      const [out] = await tx.update(posSessions)
        .set({ state: 'opened', openedAt: new Date(), updatedAt: new Date() })
        .where(eq(posSessions.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_session.open', module: 'pos', recordId: id,
        newValues: { sessionNumber: row.sessionNumber, openingCash: row.openingCash },
      }, auditMeta(c))
      return out
    })
    return c.json({ session: updated })
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

posSessionsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '20', 10) || 20, 1), 100)
  const rows = await db.select().from(posSessions)
    .where(eq(posSessions.tenantId, tenant.tenantId))
    .orderBy(desc(posSessions.createdAt))
    .limit(limit)
  return c.json({ sessions: rows, total: rows.length })
})

// ── Toko (multi-store): register POS menempel ke toko ──
const posStoreSchema = z.object({
  name: z.string().min(1).max(255),
  address: z.string().max(500).nullable().optional(),
})

posSessionsRouter.get('/stores', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(posStores)
    .where(and(eq(posStores.tenantId, tenant.tenantId), eq(posStores.isActive, true)))
    .orderBy(posStores.name)
  return c.json({ stores: rows, total: rows.length })
})

posSessionsRouter.post('/stores', validate(posStoreSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof posStoreSchema>(c, 'json')!
  const saved = await db.transaction(async (tx) => {
    const [row] = await tx.insert(posStores).values({
      tenantId: tenant.tenantId,
      name: body.name.trim(),
      address: body.address ?? null,
    }).returning()
    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'pos_store.create', module: 'procurement', recordId: row.id,
      newValues: { name: row.name, address: row.address },
    }, auditMeta(c))
    return row
  })
  return c.json({ store: saved }, 201)
})

posSessionsRouter.patch('/stores/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; address?: string | null; isActive?: boolean }
  const [existing] = await db.select().from(posStores)
    .where(and(eq(posStores.id, id), eq(posStores.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Store not found' }, 404)
  const [updated] = await db.update(posStores).set({
    ...(body.name !== undefined ? { name: String(body.name).slice(0, 255) } : {}),
    ...(body.address !== undefined ? { address: body.address ? String(body.address).slice(0, 500) : null } : {}),
    ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
    updatedAt: new Date(),
  }).where(eq(posStores.id, id)).returning()
  return c.json({ store: updated })
})

posSessionsRouter.delete('/stores/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [existing] = await db.select().from(posStores)
    .where(and(eq(posStores.id, id), eq(posStores.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Store not found' }, 404)
  await db.update(posStores).set({ isActive: false, updatedAt: new Date() }).where(eq(posStores.id, id))
  return c.json({ message: 'Store deactivated' })
})

// ── Pricelist kasir (harga khusus per pelanggan/segmen) ──
const posPricelistSchema = z.object({
  name: z.string().min(1).max(255),
  isDefault: z.boolean().optional(),
})

async function clearDefaultPricelist(tx: Tx, tenantId: string, exceptId?: string) {
  await tx.update(posPricelists).set({ isDefault: false, updatedAt: new Date() })
    .where(and(eq(posPricelists.tenantId, tenantId), eq(posPricelists.isDefault, true), exceptId ? sql`${posPricelists.id} <> ${exceptId}` : sql`true`))
}

posSessionsRouter.get('/pricelists', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(posPricelists)
    .where(and(eq(posPricelists.tenantId, tenant.tenantId), eq(posPricelists.isActive, true)))
    .orderBy(posPricelists.name)
  return c.json({ pricelists: rows, total: rows.length })
})

posSessionsRouter.post('/pricelists', validate(posPricelistSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof posPricelistSchema>(c, 'json')!
  const saved = await db.transaction(async (tx) => {
    if (body.isDefault) await clearDefaultPricelist(tx, tenant.tenantId)
    const [row] = await tx.insert(posPricelists).values({
      tenantId: tenant.tenantId, name: body.name.trim(), isDefault: Boolean(body.isDefault),
    }).returning()
    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'pos_pricelist.create', module: 'procurement', recordId: row.id,
      newValues: { name: row.name, isDefault: row.isDefault },
    }, auditMeta(c))
    return row
  })
  return c.json({ pricelist: saved }, 201)
})

posSessionsRouter.patch('/pricelists/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; isDefault?: boolean; isActive?: boolean }
  const updated = await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(posPricelists)
      .where(and(eq(posPricelists.id, id), eq(posPricelists.tenantId, tenant.tenantId))).limit(1)
    if (!existing) throw new SessionError(404, 'Pricelist not found')
    if (body.isDefault) await clearDefaultPricelist(tx, tenant.tenantId, id)
    const [row] = await tx.update(posPricelists).set({
      ...(body.name !== undefined ? { name: String(body.name).slice(0, 255) } : {}),
      ...(body.isDefault !== undefined ? { isDefault: Boolean(body.isDefault) } : {}),
      ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
      updatedAt: new Date(),
    }).where(eq(posPricelists.id, id)).returning()
    return row
  }).catch((e) => { if (e instanceof SessionError) return e; throw e })
  if (updated instanceof SessionError) return c.json({ error: (updated as Error).message }, (updated as SessionError).status)
  return c.json({ pricelist: updated })
})

posSessionsRouter.delete('/pricelists/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [existing] = await db.select().from(posPricelists)
    .where(and(eq(posPricelists.id, id), eq(posPricelists.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Pricelist not found' }, 404)
  await db.update(posPricelists).set({ isActive: false, isDefault: false, updatedAt: new Date() }).where(eq(posPricelists.id, id))
  return c.json({ message: 'Pricelist deactivated' })
})

posSessionsRouter.get('/pricelists/:id/items', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [pl] = await db.select().from(posPricelists)
    .where(and(eq(posPricelists.id, id), eq(posPricelists.tenantId, tenant.tenantId))).limit(1)
  if (!pl) return c.json({ error: 'Pricelist not found' }, 404)
  const rows = await db.select({
    id: posPricelistItems.id, catalogItemId: posPricelistItems.catalogItemId, price: posPricelistItems.price,
    itemName: catalogItems.name, itemCode: catalogItems.itemCode,
  }).from(posPricelistItems)
    .innerJoin(catalogItems, eq(catalogItems.id, posPricelistItems.catalogItemId))
    .where(and(eq(posPricelistItems.pricelistId, id), eq(posPricelistItems.tenantId, tenant.tenantId)))
  return c.json({ pricelist: pl, items: rows, total: rows.length })
})

const pricelistItemsSchema = z.object({
  items: z.array(z.object({
    catalogItemId: z.string().uuid(),
    price: z.string().regex(/^\d+(\.\d{1,2})?$/),
  })).max(1000),
})

posSessionsRouter.put('/pricelists/:id/items', validate(pricelistItemsSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof pricelistItemsSchema>(c, 'json')!
  try {
    const saved = await db.transaction(async (tx) => {
      const [pl] = await tx.select().from(posPricelists)
        .where(and(eq(posPricelists.id, id), eq(posPricelists.tenantId, tenant.tenantId))).limit(1)
      if (!pl) throw new SessionError(404, 'Pricelist not found')
      const itemIds = [...new Set(body.items.map((i) => i.catalogItemId))]
      if (itemIds.length > 0) {
        const owned = await tx.select({ id: catalogItems.id }).from(catalogItems)
          .where(and(sql`${catalogItems.id} in ${itemIds}`, eq(catalogItems.tenantId, tenant.tenantId)))
        if (owned.length !== itemIds.length) throw new SessionError(404, 'Catalog item not found in this tenant')
      }
      await tx.delete(posPricelistItems).where(eq(posPricelistItems.pricelistId, id))
      if (body.items.length > 0) {
        await tx.insert(posPricelistItems).values(body.items.map((i) => ({
          tenantId: tenant.tenantId, pricelistId: id, catalogItemId: i.catalogItemId, price: i.price,
        })))
      }
      return pl
    })
    return c.json({ pricelist: saved })
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// ── Kartu hadiah (gift card) ──
const posGiftcardSchema = z.object({
  code: z.string().min(1).max(50).optional(),
  balance: z.string().regex(/^\d+(\.\d{1,2})?$/),
})

posSessionsRouter.get('/giftcards', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(posGiftcards)
    .where(and(eq(posGiftcards.tenantId, tenant.tenantId), eq(posGiftcards.isActive, true)))
    .orderBy(desc(posGiftcards.createdAt))
  return c.json({ giftcards: rows, total: rows.length })
})

posSessionsRouter.post('/giftcards', validate(posGiftcardSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof posGiftcardSchema>(c, 'json')!
  const { randomUUID } = await import('node:crypto')
  const code = body.code?.trim() || `GC-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`
  try {
    const saved = await db.transaction(async (tx) => {
      const [row] = await tx.insert(posGiftcards).values({
        tenantId: tenant.tenantId, code, balance: body.balance,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_giftcard.create', module: 'procurement', recordId: row.id,
        newValues: { code: row.code, balance: row.balance },
      }, auditMeta(c))
      return row
    })
    return c.json({ giftcard: saved }, 201)
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') return c.json({ error: 'Kode kartu hadiah sudah dipakai' }, 409)
    throw e
  }
})

posSessionsRouter.patch('/giftcards/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = (await c.req.json().catch(() => ({}))) as { balance?: string; isActive?: boolean }
  const [existing] = await db.select().from(posGiftcards)
    .where(and(eq(posGiftcards.id, id), eq(posGiftcards.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Giftcard not found' }, 404)
  const [updated] = await db.update(posGiftcards).set({
    ...(body.balance !== undefined ? { balance: String(body.balance) } : {}),
    ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
    updatedAt: new Date(),
  }).where(eq(posGiftcards.id, id)).returning()
  return c.json({ giftcard: updated })
})

// ── Booking meja (reservasi sederhana) ──
const posBookingSchema = z.object({
  tableId: z.string().uuid(),
  name: z.string().min(1).max(255),
  phone: z.string().max(50).optional(),
  startsAt: z.string().min(10).max(40),
  guests: z.number().int().min(0).max(100).default(0),
})

posSessionsRouter.get('/bookings', async (c) => {
  const tenant = c.get('tenant')
  const tableId = c.req.query('tableId')
  const rows = await db.select({
    id: posTableBookings.id, tableId: posTableBookings.tableId, tableName: posTables.name,
    name: posTableBookings.name, phone: posTableBookings.phone, startsAt: posTableBookings.startsAt,
    guests: posTableBookings.guests, status: posTableBookings.status,
  }).from(posTableBookings)
    .leftJoin(posTables, eq(posTables.id, posTableBookings.tableId))
    .where(and(eq(posTableBookings.tenantId, tenant.tenantId), sql`${posTableBookings.status} <> 'cancelled'`, tableId ? eq(posTableBookings.tableId, tableId) : sql`true`))
    .orderBy(posTableBookings.startsAt)
  return c.json({ bookings: rows, total: rows.length })
})

posSessionsRouter.post('/bookings', validate(posBookingSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof posBookingSchema>(c, 'json')!
  try {
    const saved = await db.transaction(async (tx) => {
      const cfg = await ensurePosConfig(tx, tenant.tenantId)
      if (!cfg.enableFloorPlan) throw new SessionError(409, 'Floor plan tidak aktif di pengaturan POS')
      const [table] = await tx.select().from(posTables)
        .where(and(eq(posTables.id, body.tableId), eq(posTables.tenantId, tenant.tenantId), eq(posTables.isActive, true))).limit(1)
      if (!table) throw new SessionError(404, 'Meja tidak ditemukan di tenant ini')
      const [row] = await tx.insert(posTableBookings).values({
        tenantId: tenant.tenantId, tableId: body.tableId, name: body.name.trim(),
        phone: body.phone ?? null, startsAt: new Date(body.startsAt), guests: body.guests,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_booking.create', module: 'procurement', recordId: row.id,
        newValues: { tableId: row.tableId, name: row.name, startsAt: row.startsAt },
      }, auditMeta(c))
      return row
    })
    return c.json({ booking: saved }, 201)
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

posSessionsRouter.patch('/bookings/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = (await c.req.json().catch(() => ({}))) as { status?: string }
  const allowed = ['booked', 'checked_in', 'no_show', 'done', 'cancelled']
  if (body.status && !allowed.includes(body.status)) return c.json({ error: 'Status booking tidak valid' }, 400)
  const [existing] = await db.select().from(posTableBookings)
    .where(and(eq(posTableBookings.id, id), eq(posTableBookings.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Booking not found' }, 404)
  const [updated] = await db.update(posTableBookings).set({
    ...(body.status !== undefined ? { status: body.status } : {}),
    updatedAt: new Date(),
  }).where(eq(posTableBookings.id, id)).returning()
  return c.json({ booking: updated })
})

// ── Kasir bergantian (multi-employee): daftar kasir, PIN, verifikasi ──
posSessionsRouter.get('/cashiers', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const rows = await db.select({
    userId: users.id, fullName: users.fullName, email: users.email, avatarUrl: users.avatarUrl,
    hasPin: sql<boolean>`${users.posPinHash} is not null`,
  }).from(tenantMembers)
    .innerJoin(users, eq(users.id, tenantMembers.userId))
    .where(eq(tenantMembers.tenantId, tenant.tenantId))
    .orderBy(users.fullName)
  // User login (platform admin) selalu bisa jadi kasir dirinya sendiri
  // walau bukan anggota tenant.
  if (!rows.some((r) => r.userId === authUser.id)) {
    const [meRow] = await db.select({
      userId: users.id, fullName: users.fullName, email: users.email, avatarUrl: users.avatarUrl,
      hasPin: sql<boolean>`${users.posPinHash} is not null`,
    }).from(users).where(eq(users.id, authUser.id)).limit(1)
    if (meRow) rows.unshift(meRow)
  }
  return c.json({ cashiers: rows, total: rows.length })
})

const setPinSchema = z.object({ pin: z.string().regex(/^\d{4,8}$/) })
posSessionsRouter.post('/cashier-set-pin', validate(setPinSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const body = getValidated<typeof setPinSchema>(c, 'json')!
  const hash = await hashPassword(body.pin)
  await db.update(users).set({ posPinHash: hash, updatedAt: new Date() }).where(eq(users.id, authUser.id))
  return c.json({ message: 'PIN kasir disimpan' })
})

const verifyPinSchema = z.object({ userId: z.string().uuid(), pin: z.string().regex(/^\d{4,8}$/) })
posSessionsRouter.post('/cashier-verify', validate(verifyPinSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof verifyPinSchema>(c, 'json')!
  const authUser = c.get('user')
  if (body.userId !== authUser.id) {
    const [member] = await db.select().from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, body.userId))).limit(1)
    if (!member) return c.json({ error: 'Karyawan bukan anggota tenant ini' }, 404)
  }
  const [user] = await db.select({ posPinHash: users.posPinHash, fullName: users.fullName }).from(users)
    .where(eq(users.id, body.userId)).limit(1)
  if (!user?.posPinHash) return c.json({ verified: true, requiresPin: false })
  const ok = await comparePassword(body.pin, user.posPinHash)
  if (!ok) return c.json({ error: 'PIN salah' }, 401)
  return c.json({ verified: true, requiresPin: true, fullName: user.fullName })
})

// ── Pengaturan POS per-tenant (PPN opsional, jenis usaha, floor plan) ──
const posConfigSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  globalDiscountEnabled: z.boolean().optional(),
  loyaltyEnabled: z.boolean().optional(),
  loyaltyEarnAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  loyaltyPointValue: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
  enableTips: z.boolean().optional(),
  enablePreparation: z.boolean().optional(),
  selfOrderEnabled: z.boolean().optional(),
  enableShipLater: z.boolean().optional(),
  receiptHeader: z.string().max(500).optional(),
  receiptFooter: z.string().max(500).optional(),
  taxEnabled: z.boolean().optional(),
  taxRate: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/).nullable().optional(),
  businessType: z.enum(['retail', 'restaurant']).optional(),
  enableFloorPlan: z.boolean().optional(),
})

posSessionsRouter.get('/config', async (c) => {
  const tenant = c.get('tenant')
  const cfg = await db.transaction(async (tx) => ensurePosConfig(tx, tenant.tenantId))
  const effectiveTaxRate = await db.transaction(async (tx) => resolveEffectiveTaxRate(tx, tenant.tenantId, cfg))
  return c.json({ config: { ...cfg, effectiveTaxRate } })
})

posSessionsRouter.patch('/config', validate(posConfigSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof posConfigSchema>(c, 'json')!
  try {
    const updated = await db.transaction(async (tx) => {
      const cfg = await ensurePosConfig(tx, tenant.tenantId)
      if (body.storeId) {
        const [store] = await tx.select().from(posStores)
          .where(and(eq(posStores.id, body.storeId), eq(posStores.tenantId, tenant.tenantId), eq(posStores.isActive, true)))
          .limit(1)
        if (!store) throw new SessionError(404, 'Store not found in this tenant')
      }
      const nextBusinessType = body.businessType ?? cfg.businessType
      const [out] = await tx.update(posConfigs).set({
        ...(body.storeId !== undefined ? { storeId: body.storeId } : {}),
        ...(body.taxEnabled !== undefined ? { taxEnabled: body.taxEnabled } : {}),
        ...(body.globalDiscountEnabled !== undefined ? { globalDiscountEnabled: body.globalDiscountEnabled } : {}),
        ...(body.loyaltyEnabled !== undefined ? { loyaltyEnabled: body.loyaltyEnabled } : {}),
        ...(body.loyaltyEarnAmount !== undefined ? { loyaltyEarnAmount: body.loyaltyEarnAmount } : {}),
        ...(body.loyaltyPointValue !== undefined ? { loyaltyPointValue: body.loyaltyPointValue } : {}),
        ...(body.enableTips !== undefined ? { enableTips: body.enableTips } : {}),
        ...(body.enablePreparation !== undefined ? { enablePreparation: body.enablePreparation } : {}),
        ...(body.selfOrderEnabled !== undefined ? { selfOrderEnabled: body.selfOrderEnabled } : {}),
        ...(body.enableShipLater !== undefined ? { enableShipLater: body.enableShipLater } : {}),
        ...(body.receiptHeader !== undefined ? { receiptHeader: body.receiptHeader } : {}),
        ...(body.receiptFooter !== undefined ? { receiptFooter: body.receiptFooter } : {}),
        ...(body.taxRate !== undefined ? { taxRate: body.taxRate } : {}),
        ...(body.businessType !== undefined ? { businessType: body.businessType } : {}),
        // Floor plan hanya untuk resto; retail selalu mematikannya.
        enableFloorPlan: nextBusinessType === 'restaurant' && (body.enableFloorPlan ?? cfg.enableFloorPlan),
        updatedAt: new Date(),
      }).where(eq(posConfigs.tenantId, tenant.tenantId)).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_config.update', module: 'procurement', recordId: out.id,
        oldValues: { taxEnabled: cfg.taxEnabled, taxRate: cfg.taxRate, businessType: cfg.businessType, enableFloorPlan: cfg.enableFloorPlan },
        newValues: { taxEnabled: out.taxEnabled, taxRate: out.taxRate, businessType: out.businessType, enableFloorPlan: out.enableFloorPlan },
      }, auditMeta(c))
      const effectiveTaxRate = await resolveEffectiveTaxRate(tx, tenant.tenantId, out)
      return { ...out, effectiveTaxRate }
    })
    return c.json({ config: updated })
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// ── Meja resto (floor plan) ──
const posTableSchema = z.object({
  name: z.string().min(1).max(100),
  seats: z.number().int().min(0).max(100).default(0),
  sortOrder: z.number().int().min(0).max(10000).optional(),
})

posSessionsRouter.get('/tables', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(posTables)
    .where(and(eq(posTables.tenantId, tenant.tenantId), eq(posTables.isActive, true)))
    .orderBy(posTables.sortOrder, posTables.name)
  return c.json({ tables: rows, total: rows.length })
})

posSessionsRouter.post('/tables', validate(posTableSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof posTableSchema>(c, 'json')!
  try {
    const saved = await db.transaction(async (tx) => {
      await ensurePosConfig(tx, tenant.tenantId)
      const [row] = await tx.insert(posTables).values({
        tenantId: tenant.tenantId,
        name: body.name.trim(),
        seats: body.seats,
        sortOrder: body.sortOrder ?? 0,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_table.create', module: 'procurement', recordId: row.id,
        newValues: { name: row.name, seats: row.seats },
      }, auditMeta(c))
      return row
    })
    return c.json({ table: saved }, 201)
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

posSessionsRouter.patch('/tables/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; seats?: number; sortOrder?: number; isActive?: boolean }
  const [existing] = await db.select().from(posTables)
    .where(and(eq(posTables.id, id), eq(posTables.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Table not found' }, 404)
  const [updated] = await db.update(posTables).set({
    ...(body.name !== undefined ? { name: String(body.name).slice(0, 100) } : {}),
    ...(body.seats !== undefined ? { seats: Math.max(0, Math.floor(Number(body.seats) || 0)) } : {}),
    ...(body.sortOrder !== undefined ? { sortOrder: Math.max(0, Math.floor(Number(body.sortOrder) || 0)) } : {}),
    ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
    updatedAt: new Date(),
  }).where(eq(posTables.id, id)).returning()
  return c.json({ table: updated })
})

posSessionsRouter.delete('/tables/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [existing] = await db.select().from(posTables)
    .where(and(eq(posTables.id, id), eq(posTables.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Table not found' }, 404)
  await db.update(posTables).set({ isActive: false, updatedAt: new Date() }).where(eq(posTables.id, id))
  return c.json({ message: 'Table deactivated' })
})


posSessionsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [session] = await db.select().from(posSessions)
    .where(and(eq(posSessions.id, id), eq(posSessions.tenantId, tenant.tenantId)))
    .limit(1)
  if (!session) return c.json({ error: 'POS session not found' }, 404)

  const agg = await db.execute(sql`
    select count(*)::int as sale_count,
           coalesce(sum(s.total), 0) as total_all,
           coalesce(sum(coalesce(
        (select sum(pay.amount) from pos_sale_payments pay where pay.pos_sale_id = s.id and pay.method = 'cash'),
        case when s.payment_method = 'cash' and not exists (select 1 from pos_sale_payments pay where pay.pos_sale_id = s.id) then s.total else 0 end
      )), 0) as total_cash
    from pos_sales s
    where s.tenant_id = ${tenant.tenantId} and s.session_id = ${id} and s.status = 'posted'
  `)
  const row = (agg as unknown as Array<Record<string, unknown>>)[0] ?? {}
  return c.json({
    session,
    sales: {
      count: Number(row.sale_count ?? 0),
      total: String(row.total_all ?? '0.00'),
      totalCash: String(row.total_cash ?? '0.00'),
    },
  })
})

posSessionsRouter.get('/:id/closing-preview', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [session] = await db.select().from(posSessions)
    .where(and(eq(posSessions.id, id), eq(posSessions.tenantId, tenant.tenantId)))
    .limit(1)
  if (!session) return c.json({ error: 'POS session not found' }, 404)

  const totals = await db.execute(sql`
    select coalesce(sum(s.total), 0) as total_all,
           coalesce(sum(coalesce(
        (select sum(pay.amount) from pos_sale_payments pay where pay.pos_sale_id = s.id and pay.method = 'cash'),
        case when s.payment_method = 'cash' and not exists (select 1 from pos_sale_payments pay where pay.pos_sale_id = s.id) then s.total else 0 end
      )), 0) as total_cash,
           count(*)::int as sale_count
    from pos_sales s
    where s.tenant_id = ${tenant.tenantId} and s.session_id = ${id} and s.status = 'posted'
  `)
  const t = (totals as unknown as Array<Record<string, unknown>>)[0] ?? {}
  const byMethod = await db.execute(sql`
    select method as payment_method, count(*) filter (where amount > 0)::int as count, coalesce(sum(amount), 0) as total from (
      select p.method as method, p.amount as amount
      from pos_sale_payments p
      join pos_sales s on s.id = p.pos_sale_id
      where s.tenant_id = ${tenant.tenantId} and s.session_id = ${id} and s.status = 'posted'
      union all
      select s.payment_method, s.total
      from pos_sales s
      where s.tenant_id = ${tenant.tenantId} and s.session_id = ${id} and s.status = 'posted'
        and not exists (select 1 from pos_sale_payments p where p.pos_sale_id = s.id)
    ) x
    group by method
    order by method
  `)
  const moves = await db.execute(sql`
    select s.sale_number, coalesce(
        (select sum(pay.amount) from pos_sale_payments pay where pay.pos_sale_id = s.id and pay.method = 'cash'),
        case when s.payment_method = 'cash' and not exists (select 1 from pos_sale_payments pay where pay.pos_sale_id = s.id) then s.total else 0 end
      ) as amount
    from pos_sales s
    where s.tenant_id = ${tenant.tenantId} and s.session_id = ${id} and s.status = 'posted'
    order by s.sold_at, s.sale_number
    limit 100
  `)
  const netMovementsCents = await cashMovementsNetCents(db as unknown as Tx, tenant.tenantId, id)
  const cashMovementRows = await db.select().from(posCashMovements)
    .where(and(eq(posCashMovements.tenantId, tenant.tenantId), eq(posCashMovements.sessionId, id)))
    .orderBy(desc(posCashMovements.createdAt))
    .limit(50)
  const expectedCents = toCents(String(session.openingCash)) + toCents(String(t.total_cash ?? '0.00')) + netMovementsCents

  return c.json({
    session,
    ordersDetails: { count: Number(t.sale_count ?? 0), amount: String(t.total_all ?? '0.00') },
    defaultCashDetails: {
      opening: String(session.openingCash),
      paymentAmount: String(t.total_cash ?? '0.00'),
      cashInOutNet: fromCents(netMovementsCents),
      cashMovements: cashMovementRows.map((m) => ({
        id: m.id, direction: m.direction, amount: String(m.amount), reason: m.reason,
        createdAt: m.createdAt,
      })),
      expectedCash: fromCents(expectedCents),
      moves: (moves as unknown as Array<Record<string, unknown>>)
        .filter((m) => String(m.amount) !== '0.00' && Number(m.amount) > 0)
        .map((m) => ({
          saleNumber: String(m.sale_number), amount: String(m.amount),
        })),
    },
    nonCashPaymentMethods: (byMethod as unknown as Array<Record<string, unknown>>)
      .filter((m) => String(m.payment_method) !== 'cash')
      .map((m) => ({ name: String(m.payment_method), count: Number(m.count), amount: String(m.total) })),
  })
})

posSessionsRouter.post('/:id/request-closing', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockSession(tx, tenant.tenantId, id)
      if (!row) throw new SessionError(404, 'POS session not found')
      if (row.state !== 'opened') {
        throw new SessionError(409, `Sesi berstatus ${row.state} tidak dapat meminta closing`)
      }
      const [out] = await tx.update(posSessions)
        .set({ state: 'closing_control', updatedAt: new Date() })
        .where(eq(posSessions.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_session.request_closing', module: 'pos', recordId: id,
        newValues: { sessionNumber: row.sessionNumber },
      }, auditMeta(c))
      return out
    })
    return c.json({ session: updated })
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

posSessionsRouter.post('/:id/cancel-closing', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockSession(tx, tenant.tenantId, id)
      if (!row) throw new SessionError(404, 'POS session not found')
      if (row.state !== 'closing_control') {
        throw new SessionError(409, `Sesi berstatus ${row.state} tidak sedang closing`)
      }
      const [out] = await tx.update(posSessions)
        .set({ state: 'opened', updatedAt: new Date() })
        .where(eq(posSessions.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_session.cancel_closing', module: 'pos', recordId: id,
        newValues: { sessionNumber: row.sessionNumber },
      }, auditMeta(c))
      return out
    })
    return c.json({ session: updated })
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const closingSchema = z.object({ countedCash: moneyString })

posSessionsRouter.post('/:id/closing', validate(closingSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof closingSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockSession(tx, tenant.tenantId, id)
      if (!row) throw new SessionError(404, 'POS session not found')
      if (row.state !== 'closing_control') {
        throw new SessionError(409, `Sesi berstatus ${row.state} tidak dapat ditutup (minta closing dulu)`)
      }

      const expectedCents = toCents(row.openingCash)
        + await cashSalesTotalCents(tx, tenant.tenantId, id)
        + await cashMovementsNetCents(tx, tenant.tenantId, id)
      const countedCents = toCents(body.countedCash)
      const differenceCents = countedCents - expectedCents

      if (differenceCents !== 0n) {
        await ensureDefaultAccounts(tx, tenant.tenantId)
        const accRows = await tx.execute(sql`
          select id from accounts
          where tenant_id = ${tenant.tenantId} and code = '9101' and is_active = true
          limit 1
        `)
        const differenceAccountId = (accRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
        if (!differenceAccountId) {
          throw new JournalPostingError(400, 'Akun Selisih Kas POS (9101) tidak ditemukan/aktif')
        }
        const absDiff = differenceCents > 0n ? differenceCents : -differenceCents
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
          sourceType: 'pos_session_closing',
          sourceId: id,
          sourceNumber: row.sessionNumber,
          memo: `Selisih kas closing ${row.sessionNumber}`,
          lines: differenceCents > 0n
            ? [
                { accountType: 'cash' as const, debitCents: absDiff, description: `Kas lebih ${row.sessionNumber}` },
                { accountId: differenceAccountId, creditCents: absDiff, description: `Selisih kas ${row.sessionNumber}` },
              ]
            : [
                { accountId: differenceAccountId, debitCents: absDiff, description: `Selisih kas ${row.sessionNumber}` },
                { accountType: 'cash' as const, creditCents: absDiff, description: `Kas kurang ${row.sessionNumber}` },
              ],
        })
      }

      const [out] = await tx.update(posSessions)
        .set({
          state: 'closed',
          expectedCash: fromCents(expectedCents),
          countedCash: body.countedCash,
          difference: fromCents(differenceCents),
          managerFlagged: differenceCents !== 0n,
          closedAt: new Date(),
          closedBy: authUser.id,
          updatedAt: new Date(),
        })
        .where(eq(posSessions.id, id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_session.close', module: 'pos', recordId: id,
        newValues: {
          sessionNumber: row.sessionNumber,
          expectedCash: fromCents(expectedCents),
          countedCash: body.countedCash,
          difference: fromCents(differenceCents),
          managerFlagged: differenceCents !== 0n,
        },
      }, auditMeta(c))
      return out
    })
    return c.json({ session: updated })
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    if (e instanceof JournalPostingError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

export default posSessionsRouter

const cashMovementSchema = z.object({
  direction: z.enum(['in', 'out']),
  amount: moneyString,
  reason: z.string().min(1).max(255),
})

/**
 * Cash In/Out (ala Odoo): mutasi kas laci di luar penjualan. Masuk:
 * Dr Kas / Cr Selisih Kas 9101; keluar sebaliknya. Nominal neto
 * mengubah ekspektasi kas saat closing.
 */
posSessionsRouter.post('/:id/cash-movements', validate(cashMovementSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof cashMovementSchema>(c, 'json')!
  try {
    const movement = await db.transaction(async (tx) => {
      const row = await lockSession(tx, tenant.tenantId, id)
      if (!row) throw new SessionError(404, 'POS session not found')
      if (row.state !== 'opened') {
        throw new SessionError(409, `Sesi berstatus ${row.state} tidak dapat menerima Cash In/Out`)
      }
      const amountCents = toCents(body.amount)
      if (amountCents <= 0n) throw new JournalPostingError(400, 'Nominal Cash In/Out harus lebih besar dari 0')

      const [saved] = await tx.insert(posCashMovements).values({
        tenantId: tenant.tenantId,
        sessionId: id,
        direction: body.direction,
        amount: fromCents(amountCents),
        reason: body.reason.trim(),
        createdBy: authUser.id,
      }).returning()

      await ensureDefaultAccounts(tx, tenant.tenantId)
      const accRows = await tx.execute(sql`
        select id from accounts
        where tenant_id = ${tenant.tenantId} and code = '9101' and is_active = true
        limit 1
      `)
      const differenceAccountId = (accRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
      if (!differenceAccountId) {
        throw new JournalPostingError(400, 'Akun Selisih Kas POS (9101) tidak ditemukan/aktif')
      }
      const label = body.direction === 'in' ? 'Cash In' : 'Cash Out'
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date()),
        sourceType: 'pos_cash_movement',
        sourceId: saved.id,
        sourceNumber: row.sessionNumber,
        memo: `${label} ${row.sessionNumber} — ${body.reason.trim()}`,
        lines: body.direction === 'in'
          ? [
              { accountType: 'cash' as const, debitCents: amountCents, description: `${label} ${row.sessionNumber}` },
              { accountId: differenceAccountId, creditCents: amountCents, description: body.reason.trim() },
            ]
          : [
              { accountId: differenceAccountId, debitCents: amountCents, description: body.reason.trim() },
              { accountType: 'cash' as const, creditCents: amountCents, description: `${label} ${row.sessionNumber}` },
            ],
      })

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'pos_session.cash_movement', module: 'procurement', recordId: saved.id,
        oldValues: { sessionId: id },
        newValues: { direction: body.direction, amount: body.amount, reason: body.reason.trim() },
      }, auditMeta(c))
      return saved
    })
    return c.json({ movement }, 201)
  } catch (e) {
    if (e instanceof SessionError) return c.json({ error: e.message }, e.status)
    if (e instanceof JournalPostingError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

posSessionsRouter.get('/:id/cash-movements', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [session] = await db.select().from(posSessions)
    .where(and(eq(posSessions.id, id), eq(posSessions.tenantId, tenant.tenantId)))
    .limit(1)
  if (!session) return c.json({ error: 'POS session not found' }, 404)
  const rows = await db.select().from(posCashMovements)
    .where(and(eq(posCashMovements.tenantId, tenant.tenantId), eq(posCashMovements.sessionId, id)))
    .orderBy(desc(posCashMovements.createdAt))
    .limit(50)
  return c.json({ cashMovements: rows, total: rows.length })
})
