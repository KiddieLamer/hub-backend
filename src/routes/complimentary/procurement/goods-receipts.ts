import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, inArray, count, isNull, sql } from 'drizzle-orm'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { db } from '../../../db'
import { goodsReceipts, goodsReceiptLines, purchaseOrders, poLines, purchaseRequests } from '../../../db/schema'
import { applyStockMovement, StockError } from '../../../lib/stock'
import { postJournalEntry, resolveAnalyticAccountId, JournalPostingError } from '../../../lib/journal'
import { lineAmountCents } from '../../../lib/money'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const goodsReceiptsRouter = new Hono<{ Variables: Variables }>()
goodsReceiptsRouter.use('*', authMiddleware)
goodsReceiptsRouter.use('*', tenantMiddleware)
goodsReceiptsRouter.use('*', platformScopeGuard('/api/procurement/goods-receipts', (c) => c.json(paginated('goodsReceipts', [], 0, parsePagination(c)))))
goodsReceiptsRouter.use('*', requireModuleAccess('procurement:read', 'procurement:write'))

const createGRSchema = z.object({
  grNumber: z.string().min(1).max(100).optional(),
  poId: z.string().uuid(),
  deliveryNoteNumber: z.string().max(100).optional(),
  status: z.enum(['completed', 'damaged_items', 'returned']).default('completed'),
  deliveryPhotoUrl: z.string().url().optional(),
  notes: z.string().optional(),
  locationId: z.string().uuid().nullable().optional(),
  items: z.array(z.object({
    poLineId: z.string().uuid(),
    quantityReceived: z.number().int().positive(),
  })).min(1).optional(),
})

const updateGRSchema = createGRSchema.omit({ items: true }).partial()

class GrError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

// List GRs
goodsReceiptsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { status } = c.req.query()

  const tenantPoIds = db.select({ id: purchaseOrders.id }).from(purchaseOrders).where(and(eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))
  const conditions: SQL[] = [inArray(goodsReceipts.poId, tenantPoIds)]

  if (status) conditions.push(eq(goodsReceipts.status, status))

  const pagination = parsePagination(c)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.goodsReceipts.findMany({
      where: and(...conditions),
      orderBy: (fields, { desc }) => [desc(fields.receivedDate)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(goodsReceipts).where(and(...conditions)),
  ])

  return c.json(paginated('goodsReceipts', data, Number(total), pagination))
})

// Get GR detail
goodsReceiptsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const tenantPoIds = db.select({ id: purchaseOrders.id }).from(purchaseOrders).where(and(eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))

  const gr = await db.query.goodsReceipts.findFirst({
    where: and(eq(goodsReceipts.id, id), inArray(goodsReceipts.poId, tenantPoIds)),
  })

  if (!gr) return c.json({ error: 'Goods receipt not found' }, 404)

  const lines = await db.query.goodsReceiptLines.findMany({ where: eq(goodsReceiptLines.grId, gr.id) })
  return c.json({ goodsReceipt: { ...gr, lines } })
})

// Create GR
goodsReceiptsRouter.post('/', validate(createGRSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createGRSchema>(c, 'json')!

  const validPo = await db.query.purchaseOrders.findFirst({
    where: and(eq(purchaseOrders.id, body.poId), eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)),
  })
  if (!validPo) return c.json({ error: 'Purchase order not found' }, 404)

  try {
    const gr = await db.transaction(async (tx) => {
      // Kunci baris PO: receiving terserialisasi per PO (guard kumulatif di bawah).
      const lockedRows = await tx.execute(sql`
        select id, status, pr_id from purchase_orders
        where id = ${body.poId} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const lockedPo = (lockedRows as unknown as Array<Record<string, unknown>>)[0] as { id: string; status: string; pr_id: string | null } | undefined
      if (!lockedPo) throw new GrError(404, 'Purchase order not found')
      if (body.items?.length && !['sent_to_vendor', 'partially_received'].includes(lockedPo.status)) {
        throw new GrError(409, `PO tidak dapat diterima pada status ${lockedPo.status}`)
      }

      const grNumber = body.grNumber ?? await nextDocumentNumber(tx, tenant.tenantId, 'goods_receipt')
      const [row] = await tx.insert(goodsReceipts).values({
        tenantId: tenant.tenantId,
        grNumber,
        poId: body.poId,
        deliveryNoteNumber: body.deliveryNoteNumber ?? null,
        status: body.status,
        deliveryPhotoUrl: body.deliveryPhotoUrl ?? null,
        notes: body.notes ?? null,
        receivedBy: authUser.id,
      }).returning()

      const createdLines: Array<typeof goodsReceiptLines.$inferSelect> = []
      let journalTotalCents = 0n
      if (body.items?.length) {
        const postStock = body.status !== 'returned'
        for (const item of body.items) {
          const [poLine] = await tx
            .select()
            .from(poLines)
            .where(and(eq(poLines.id, item.poLineId), eq(poLines.poId, body.poId)))
            .limit(1)
          if (!poLine) throw new GrError(404, 'PO item not found on this purchase order')

          if (postStock) {
            const newReceived = poLine.quantityReceived + item.quantityReceived
            if (newReceived > poLine.quantityOrdered) {
              throw new GrError(400, 'Quantity received exceeds quantity ordered')
            }
            await tx
              .update(poLines)
              .set({ quantityReceived: newReceived })
              .where(and(eq(poLines.id, poLine.id), eq(poLines.poId, body.poId)))
            journalTotalCents += lineAmountCents(String(item.quantityReceived), poLine.unitCost)
            await applyStockMovement(tx, tenant.tenantId, {
              itemId: poLine.catalogItemId,
              delta: item.quantityReceived,
              locationId: body.locationId ?? null,
              movementType: 'in_purchase',
              performedBy: authUser.id,
              referencePoId: body.poId,
              notes: `GR ${grNumber}`,
            })
          }

          const [lineRow] = await tx.insert(goodsReceiptLines).values({
            tenantId: tenant.tenantId,
            grId: row.id,
            poLineId: poLine.id,
            catalogItemId: poLine.catalogItemId,
            quantityReceived: item.quantityReceived,
          }).returning()
          createdLines.push(lineRow)
        }

        if (postStock) {
          // Jurnal pembelian (P2-catalog): Dr Persediaan / Cr Hutang sebesar nilai
          // penerimaan sesi ini — dalam transaksi yang sama dengan posting stok.
          if (journalTotalCents > 0n) {
            const now = new Date()
            const entryDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
            // Dimensi analitik tunggal (P1-reporting): dari departemen PR asal PO.
            let analyticAccountId: string | null = null
            if (lockedPo.pr_id) {
              const [pr] = await tx
                .select({ department: purchaseRequests.department })
                .from(purchaseRequests)
                .where(and(eq(purchaseRequests.id, lockedPo.pr_id), eq(purchaseRequests.tenantId, tenant.tenantId)))
                .limit(1)
              analyticAccountId = await resolveAnalyticAccountId(tx, tenant.tenantId, pr?.department)
            }
            await postJournalEntry(tx, tenant.tenantId, authUser.id, {
              entryDate,
              sourceType: 'purchase_receipt',
              sourceId: row.id,
              sourceNumber: grNumber,
              lines: [
                { accountType: 'inventory', debitCents: journalTotalCents, analyticAccountId, description: `GR ${grNumber}` },
                { accountType: 'payable', creditCents: journalTotalCents, analyticAccountId, description: `GR ${grNumber}` },
              ],
            })
          }

          const allLines = await tx.select().from(poLines).where(eq(poLines.poId, body.poId))
          const allReceived = allLines.every((l) => l.quantityReceived >= l.quantityOrdered)
          const someReceived = allLines.some((l) => l.quantityReceived > 0)
          const nextStatus = allReceived ? 'fully_received' : someReceived ? 'partially_received' : lockedPo.status
          await tx
            .update(purchaseOrders)
            .set({ status: nextStatus, updatedAt: new Date() })
            .where(and(eq(purchaseOrders.id, body.poId), eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))
        }
      }

      return { ...row, lines: createdLines }
    })
    return c.json({ goodsReceipt: gr }, 201)
  } catch (err) {
    if (err instanceof GrError) return c.json({ error: err.message }, err.status)
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'GR number already exists in this tenant' }, 409)
    }
    throw err
  }
})

// Update GR
goodsReceiptsRouter.patch('/:id', validate(updateGRSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updateGRSchema>(c, 'json')!

  if (body.poId) {
    const validPo = await db.query.purchaseOrders.findFirst({
      where: and(eq(purchaseOrders.id, body.poId), eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)),
      columns: { id: true },
    })
    if (!validPo) return c.json({ error: 'Purchase order not found in this tenant' }, 400)
  }

  const tenantPoIds = db.select({ id: purchaseOrders.id }).from(purchaseOrders).where(and(eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))

  const [updated] = await db
    .update(goodsReceipts)
    .set({ ...body, updatedAt: new Date() })
    .where(and(eq(goodsReceipts.id, id), inArray(goodsReceipts.poId, tenantPoIds)))
    .returning()

  if (!updated) return c.json({ error: 'Goods receipt not found' }, 404)

  return c.json({ goodsReceipt: updated })
})

// Delete GR
goodsReceiptsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const tenantPoIds = db.select({ id: purchaseOrders.id }).from(purchaseOrders).where(and(eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))

  const [deleted] = await db
    .delete(goodsReceipts)
    .where(and(eq(goodsReceipts.id, id), inArray(goodsReceipts.poId, tenantPoIds)))
    .returning()

  if (!deleted) return c.json({ error: 'Goods receipt not found' }, 404)

  return c.json({ message: 'Goods receipt deleted' })
})

export default goodsReceiptsRouter
