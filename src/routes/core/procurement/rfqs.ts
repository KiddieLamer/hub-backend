import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, isNull, inArray, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { purchaseRfqs, rfqLines, vendors, purchaseRequests, purchaseOrders, poLines, catalogItems, users } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { recordAuditTx } from '../../../lib/audit'
import { toCents, fromCents } from '../../../lib/money'

type Variables = AuthVariables & TenantVariables

// RFQ pengadaan: tahap penawaran vendor antara PR approved dan PO.
// Seluruh endpoint khusus akses purchase (`procurement:write`) —
// pengguna read-only umum tidak dapat melihat/mengakses RFQ.
export const rfqsRouter = new Hono<{ Variables: Variables }>()
rfqsRouter.use('*', authMiddleware)
rfqsRouter.use('*', tenantMiddleware)
rfqsRouter.use('*', platformScopeGuard('/api/procurement/rfqs', (c) => c.json({ rfqs: [], total: 0 })))
// RFQ khusus Purchase: GET pun wajib write (read = write permission).
rfqsRouter.use('*', requireModuleAccess('procurement:write', 'procurement:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

class RfqError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function todayYmd(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

type Bucket = 'to_send' | 'waiting' | 'late' | null

function bucketOf(rfq: { status: string; deadline: string | null }): Bucket {
  if (rfq.status === 'draft') return 'to_send'
  if (rfq.status === 'sent') {
    return rfq.deadline && rfq.deadline < todayYmd() ? 'late' : 'waiting'
  }
  return null
}

async function serializeMany(tx: Tx, tenantId: string, rows: Array<typeof purchaseRfqs.$inferSelect>) {
  if (rows.length === 0) return []
  const vendorIds = [...new Set(rows.map((r) => r.vendorId))]
  const buyerIds = [...new Set(rows.map((r) => r.buyerId))]
  const vendorRows = await tx.select({ id: vendors.id, companyName: vendors.companyName }).from(vendors)
    .where(and(inArray(vendors.id, vendorIds), eq(vendors.tenantId, tenantId)))
  const buyerRows = await tx.select({ id: users.id, fullName: users.fullName, email: users.email }).from(users)
    .where(inArray(users.id, buyerIds))
  const vendorName = new Map(vendorRows.map((v) => [v.id, v.companyName]))
  const buyerName = new Map(buyerRows.map((u) => [u.id, u.fullName ?? u.email ?? u.id]))

  const lineRows = await tx.select({
    rfqId: rfqLines.rfqId,
    totalCost: rfqLines.totalCost,
  }).from(rfqLines).where(and(eq(rfqLines.tenantId, tenantId), inArray(rfqLines.rfqId, rows.map((r) => r.id))))

  const agg = new Map<string, { count: number; totalCents: bigint }>()
  for (const l of lineRows) {
    const cur = agg.get(l.rfqId) ?? { count: 0, totalCents: 0n }
    cur.count += 1
    cur.totalCents += toCents(l.totalCost)
    agg.set(l.rfqId, cur)
  }

  return rows.map((r) => ({
    ...r,
    vendorName: vendorName.get(r.vendorId) ?? null,
    buyerName: buyerName.get(r.buyerId) ?? null,
    lineCount: agg.get(r.id)?.count ?? 0,
    totalAmount: fromCents(agg.get(r.id)?.totalCents ?? 0n),
    bucket: bucketOf(r),
  }))
}

async function lockRfq(tx: Tx, tenantId: string, id: string) {
  const rows = await tx.execute(sql`
    select * from purchase_rfqs
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const raw = (rows as unknown as Array<Record<string, unknown>>)[0]
  if (!raw) return null
  const [row] = await tx.select().from(purchaseRfqs)
    .where(and(eq(purchaseRfqs.id, id), eq(purchaseRfqs.tenantId, tenantId)))
    .limit(1)
  return row ?? null
}

rfqsRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')

  const stats = await db.transaction(async (tx) => {
    const rfqs = await tx.select().from(purchaseRfqs)
      .where(and(eq(purchaseRfqs.tenantId, tenant.tenantId), isNull(purchaseRfqs.deletedAt)))
    const pos = await tx.select({
      grandTotal: purchaseOrders.grandTotal,
      status: purchaseOrders.status,
      createdAt: purchaseOrders.createdAt,
    }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))

    const countBucket = (list: typeof rfqs) => ({
      toSend: list.filter((r) => bucketOf(r) === 'to_send').length,
      waiting: list.filter((r) => bucketOf(r) === 'waiting').length,
      late: list.filter((r) => bucketOf(r) === 'late').length,
    })

    const activePos = pos.filter((p) => p.status !== 'cancelled')
    const avgOrderValue = activePos.length > 0
      ? activePos.reduce((acc, p) => acc + toCents(p.grandTotal), 0n) / BigInt(activePos.length)
      : 0n

    const sevenDaysAgo = new Date(Date.now() - 7 * 86400000)
    const purchasedLast7Days = activePos
      .filter((p) => new Date(p.createdAt) >= sevenDaysAgo)
      .reduce((acc, p) => acc + toCents(p.grandTotal), 0n)

    const converted = rfqs.filter((r) => r.status === 'converted' && r.sentAt && r.convertedAt)
    const leadTimeDays = converted.length > 0
      ? Math.round(converted.reduce((acc, r) => acc + (new Date(r.convertedAt!).getTime() - new Date(r.sentAt!).getTime()) / 86400000, 0) / converted.length)
      : 0

    const sentLast7Days = rfqs.filter((r) => r.sentAt && new Date(r.sentAt) >= sevenDaysAgo).length

    return {
      all: countBucket(rfqs),
      mine: countBucket(rfqs.filter((r) => r.buyerId === authUser.id)),
      avgOrderValue: fromCents(avgOrderValue),
      purchasedLast7Days: fromCents(purchasedLast7Days),
      leadTimeDays,
      rfqsSentLast7Days: sentLast7Days,
    }
  })

  return c.json({ stats })
})

rfqsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const bucket = c.req.query('bucket')
  const status = c.req.query('status')
  const search = (c.req.query('search') ?? '').trim().toLowerCase()

  const rows = await db.transaction(async (tx) => {
    const conditions = [eq(purchaseRfqs.tenantId, tenant.tenantId), isNull(purchaseRfqs.deletedAt)]
    if (status) conditions.push(eq(purchaseRfqs.status, status))
    const found = await tx.select().from(purchaseRfqs)
      .where(and(...conditions))
      .orderBy(desc(purchaseRfqs.createdAt))
      .limit(200)
    const serialized = await serializeMany(tx, tenant.tenantId, found)
    return serialized.filter((r) => {
      if (bucket && r.bucket !== bucket) return false
      if (search && !(r.rfqNumber.toLowerCase().includes(search) || (r.vendorName ?? '').toLowerCase().includes(search) || (r.sourceDocument ?? '').toLowerCase().includes(search))) return false
      return true
    })
  })

  return c.json({ rfqs: rows, total: rows.length })
})

const moneyString = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Nominal harus desimal skala-2 bertanda')

const createRfqSchema = z.object({
  vendorId: z.string().uuid(),
  purchaseRequestId: z.string().uuid().nullable().optional(),
  sourceDocument: z.string().max(100).optional(),
  deadline: z.string().optional(),
  lines: z.array(z.object({
    catalogItemId: z.string().uuid().nullable().optional(),
    itemName: z.string().trim().min(1).max(255),
    quantity: z.number().int().positive(),
    unitPrice: moneyString,
  })).min(1),
})

rfqsRouter.post('/', validate(createRfqSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createRfqSchema>(c, 'json')!

  try {
    const created = await db.transaction(async (tx) => {
      const [vendor] = await tx.select({ id: vendors.id }).from(vendors)
        .where(and(eq(vendors.id, body.vendorId), eq(vendors.tenantId, tenant.tenantId), isNull(vendors.deletedAt)))
        .limit(1)
      if (!vendor) throw new RfqError(404, 'Vendor not found in this tenant')

      let sourceDocument = body.sourceDocument ?? null
      if (body.purchaseRequestId) {
        const [pr] = await tx.select({ id: purchaseRequests.id, prNumber: purchaseRequests.prNumber }).from(purchaseRequests)
          .where(and(eq(purchaseRequests.id, body.purchaseRequestId), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)))
          .limit(1)
        if (!pr) throw new RfqError(404, 'Purchase request not found in this tenant')
        sourceDocument = sourceDocument || pr.prNumber
      }

      const catalogIds = [...new Set(body.lines.map((l) => l.catalogItemId).filter(Boolean) as string[])]
      if (catalogIds.length > 0) {
        const owned = await tx.select({ id: catalogItems.id }).from(catalogItems)
          .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.tenantId, tenant.tenantId)))
        if (owned.length !== catalogIds.length) throw new RfqError(404, 'Catalog item not found in this tenant')
      }

      const rfqNumber = await nextDocumentNumber(tx, tenant.tenantId, 'rfq', new Date())
      const [rfq] = await tx.insert(purchaseRfqs).values({
        tenantId: tenant.tenantId,
        rfqNumber,
        vendorId: body.vendorId,
        buyerId: authUser.id,
        purchaseRequestId: body.purchaseRequestId ?? null,
        sourceDocument,
        deadline: body.deadline ?? null,
        status: 'draft',
        createdBy: authUser.id,
      }).returning()

      await tx.insert(rfqLines).values(body.lines.map((l) => {
        const totalCents = BigInt(l.quantity) * toCents(l.unitPrice)
        return {
          tenantId: tenant.tenantId,
          rfqId: rfq.id,
          catalogItemId: l.catalogItemId ?? null,
          itemName: l.itemName,
          quantity: l.quantity,
          unitPrice: fromCents(toCents(l.unitPrice)),
          totalCost: fromCents(totalCents),
        }
      }))

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'rfq.create', module: 'procurement', recordId: rfq.id,
        newValues: { rfqNumber, vendorId: body.vendorId, lines: body.lines.length, sourceDocument },
      }, auditMeta(c))
      return rfq
    })

    const serialized = await db.transaction(async (tx) => {
      const rows = await serializeMany(tx, tenant.tenantId, [created])
      return rows[0] ?? created
    })
    return c.json({ rfq: serialized }, 201)
  } catch (e) {
    if (e instanceof RfqError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

rfqsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const detail = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(purchaseRfqs)
      .where(and(eq(purchaseRfqs.id, id), eq(purchaseRfqs.tenantId, tenant.tenantId), isNull(purchaseRfqs.deletedAt)))
      .limit(1)
    if (!row) return null
    const lines = await tx.select().from(rfqLines)
      .where(and(eq(rfqLines.rfqId, id), eq(rfqLines.tenantId, tenant.tenantId)))
      .orderBy(rfqLines.createdAt)
    const [serialized] = await serializeMany(tx, tenant.tenantId, [row])
    return { ...serialized, lines }
  })
  if (!detail) return c.json({ error: 'RFQ not found' }, 404)
  return c.json({ rfq: detail })
})

rfqsRouter.post('/:id/send', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const rfq = await lockRfq(tx, tenant.tenantId, id)
      if (!rfq) throw new RfqError(404, 'RFQ not found')
      if (rfq.status !== 'draft') throw new RfqError(409, `RFQ berstatus ${rfq.status} tidak dapat dikirim`)
      const [row] = await tx.update(purchaseRfqs)
        .set({ status: 'sent', sentAt: new Date(), updatedAt: new Date() })
        .where(eq(purchaseRfqs.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'rfq.send', module: 'procurement', recordId: id,
        oldValues: { status: rfq.status }, newValues: { status: 'sent', rfqNumber: rfq.rfqNumber },
      }, auditMeta(c))
      return row
    })
    return c.json({ rfq: updated })
  } catch (e) {
    if (e instanceof RfqError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

rfqsRouter.post('/:id/cancel', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const rfq = await lockRfq(tx, tenant.tenantId, id)
      if (!rfq) throw new RfqError(404, 'RFQ not found')
      if (rfq.status !== 'draft' && rfq.status !== 'sent') {
        throw new RfqError(409, `RFQ berstatus ${rfq.status} tidak dapat dibatalkan`)
      }
      const [row] = await tx.update(purchaseRfqs)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(eq(purchaseRfqs.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'rfq.cancel', module: 'procurement', recordId: id,
        oldValues: { status: rfq.status }, newValues: { status: 'cancelled' },
      }, auditMeta(c))
      return row
    })
    return c.json({ rfq: updated })
  } catch (e) {
    if (e instanceof RfqError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

rfqsRouter.post('/:id/convert-to-po', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const result = await db.transaction(async (tx) => {
      const rfq = await lockRfq(tx, tenant.tenantId, id)
      if (!rfq) throw new RfqError(404, 'RFQ not found')
      if (rfq.status !== 'sent') throw new RfqError(409, `RFQ berstatus ${rfq.status} tidak dapat dikonversi ke PO`)
      if (rfq.convertedPoId) throw new RfqError(409, 'RFQ sudah terkonversi ke PO')

      const lines = await tx.select().from(rfqLines)
        .where(and(eq(rfqLines.rfqId, id), eq(rfqLines.tenantId, tenant.tenantId)))
      if (lines.length === 0) throw new RfqError(400, 'RFQ tidak memiliki baris')
      const missingCatalog = lines.filter((l) => !l.catalogItemId)
      if (missingCatalog.length > 0) {
        throw new RfqError(400, `${missingCatalog.length} baris RFQ belum terikat katalog sehingga tidak dapat dikonversi ke PO`)
      }

      const subtotalCents = lines.reduce((acc, l) => acc + toCents(l.totalCost), 0n)
      const poNumber = await nextDocumentNumber(tx, tenant.tenantId, 'purchase_order', new Date())
      const [po] = await tx.insert(purchaseOrders).values({
        tenantId: tenant.tenantId,
        poNumber,
        prId: rfq.purchaseRequestId,
        vendorId: rfq.vendorId,
        issuedBy: authUser.id,
        subtotal: fromCents(subtotalCents),
        taxAmount: '0.00',
        discountAmount: '0.00',
        grandTotal: fromCents(subtotalCents),
        status: 'draft',
      }).returning()

      await tx.insert(poLines).values(lines.map((l) => ({
        tenantId: tenant.tenantId,
        poId: po.id,
        catalogItemId: l.catalogItemId as string,
        quantityOrdered: l.quantity,
        unitCost: l.unitPrice,
        totalCost: l.totalCost,
      })))

      const [updatedRfq] = await tx.update(purchaseRfqs)
        .set({ status: 'converted', convertedAt: new Date(), convertedPoId: po.id, updatedAt: new Date() })
        .where(eq(purchaseRfqs.id, id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'rfq.convert_po', module: 'procurement', recordId: id,
        oldValues: { status: rfq.status },
        newValues: { status: 'converted', poId: po.id, poNumber },
      }, auditMeta(c))

      return { rfq: updatedRfq, purchaseOrder: po }
    })
    return c.json(result, 201)
  } catch (e) {
    if (e instanceof RfqError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

export default rfqsRouter
