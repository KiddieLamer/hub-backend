import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, ilike, count, isNull, inArray } from 'drizzle-orm'
import { db } from '../../../db'
import { purchaseOrders, vendors, purchaseRequests, poLines, catalogItems } from '../../../db/schema'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { toCents, fromCents, lineAmountCents, sumCents } from '../../../lib/money'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccessExcept, hasModulePermission } from '../../../middleware/rbac'
import { checkApprover } from '../../../lib/approvals'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const purchaseOrdersRouter = new Hono<{ Variables: Variables }>()
purchaseOrdersRouter.use('*', authMiddleware)
purchaseOrdersRouter.use('*', tenantMiddleware)
purchaseOrdersRouter.use('*', platformScopeGuard('/api/procurement/purchase-orders', (c) => c.json({ purchaseOrders: [], total: 0 })))
purchaseOrdersRouter.use('*', requireModuleAccessExcept('procurement:read', 'procurement:write', [{ method: 'PATCH' }]))

const createPOSchema = z.object({
  poNumber: z.string().min(1).max(100).optional(),
  prId: z.string().uuid().optional(),
  vendorId: z.string().uuid(),
  subtotal: z.number().min(0).default(0),
  taxAmount: z.number().min(0).default(0),
  discountAmount: z.number().min(0).default(0),
  grandTotal: z.number().min(0).optional(),
  paymentTerms: z.string().max(100).optional(),
  status: z.enum(['draft', 'sent_to_vendor', 'partially_received', 'fully_received', 'cancelled']).default('draft'),
  expectedDeliveryDate: z.string().optional(),
  items: z.array(z.object({
    catalogItemId: z.string().uuid(),
    quantityOrdered: z.number().int().positive(),
    unitCost: z.number().min(0),
  })).min(1).optional(),
})

const updatePOSchema = createPOSchema.omit({ items: true }).partial()

// List POs
purchaseOrdersRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status } = c.req.query()

  const conditions: SQL[] = [eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)]

  if (search) conditions.push(ilike(purchaseOrders.poNumber, `%${search}%`))
  if (status) conditions.push(eq(purchaseOrders.status, status))

  const data = await db.query.purchaseOrders.findMany({
    where: and(...conditions),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
  })

  return c.json({ purchaseOrders: data, total: data.length })
})

// PO stats
purchaseOrdersRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')

  const allPOs = await db.query.purchaseOrders.findMany({
    where: and(eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)),
    columns: { status: true },
  })

  const stats = {
    total: allPOs.length,
    draft: allPOs.filter((p) => p.status === 'draft').length,
    sentToVendor: allPOs.filter((p) => p.status === 'sent_to_vendor').length,
    partiallyReceived: allPOs.filter((p) => p.status === 'partially_received').length,
    fullyReceived: allPOs.filter((p) => p.status === 'fully_received').length,
    cancelled: allPOs.filter((p) => p.status === 'cancelled').length,
  }

  return c.json({ stats })
})

// Get PO detail
purchaseOrdersRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const po = await db.query.purchaseOrders.findFirst({
    where: and(eq(purchaseOrders.id, id), eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)),
  })

  if (!po) return c.json({ error: 'Purchase order not found' }, 404)

  const items = await db.query.poLines.findMany({ where: eq(poLines.poId, po.id) })
  return c.json({ purchaseOrder: { ...po, items } })
})

// Create PO (always starts as draft — send requires approval chain).
purchaseOrdersRouter.post('/', validate(createPOSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createPOSchema>(c, 'json')!

  // Vendor (dan PR bila dikirim) wajib milik tenant yang sama dan belum terhapus.
  const vendor = await db.query.vendors.findFirst({
    where: and(eq(vendors.id, body.vendorId), eq(vendors.tenantId, tenant.tenantId), isNull(vendors.deletedAt)),
    columns: { id: true },
  })
  if (!vendor) return c.json({ error: 'Vendor not found in this tenant' }, 400)

  if (body.prId) {
    const pr = await db.query.purchaseRequests.findFirst({
      where: and(eq(purchaseRequests.id, body.prId), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)),
      columns: { id: true },
    })
    if (!pr) return c.json({ error: 'Purchase request not found in this tenant' }, 400)
  }

  // Bila items dikirim, catalog item wajib milik tenant yang sama.
  if (body.items?.length) {
    const catalogIds = [...new Set(body.items.map((i) => i.catalogItemId))]
    const owned = await db
      .select({ id: catalogItems.id })
      .from(catalogItems)
      .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.tenantId, tenant.tenantId)))
    if (owned.length !== catalogIds.length) {
      return c.json({ error: 'Catalog item not found in this tenant' }, 400)
    }
  }

  try {
    const po = await db.transaction(async (tx) => {
      const poNumber = body.poNumber ?? await nextDocumentNumber(tx, tenant.tenantId, 'purchase_order')
      const taxCentsValue = toCents(String(body.taxAmount ?? 0))
      const discountCents = toCents(String(body.discountAmount ?? 0))

      let subtotalCents: bigint
      let grandCents: bigint
      let lineCents: bigint[] = []
      if (body.items?.length) {
        // Total server dari lines (cents): subtotal Σ line, grand = subtotal + pajak − diskon.
        lineCents = body.items.map((item) => lineAmountCents(String(item.quantityOrdered), String(item.unitCost)))
        subtotalCents = sumCents(lineCents)
        grandCents = subtotalCents + taxCentsValue - discountCents
      } else {
        subtotalCents = toCents(String(body.subtotal))
        grandCents = body.grandTotal !== undefined ? toCents(String(body.grandTotal)) : subtotalCents + taxCentsValue - discountCents
      }

      const [row] = await tx.insert(purchaseOrders).values({
        tenantId: tenant.tenantId,
        poNumber,
        prId: body.prId ?? null,
        vendorId: body.vendorId,
        issuedBy: authUser.id,
        status: 'draft',
        subtotal: fromCents(subtotalCents),
        taxAmount: fromCents(taxCentsValue),
        discountAmount: fromCents(discountCents),
        grandTotal: fromCents(grandCents),
        paymentTerms: body.paymentTerms ?? null,
        expectedDeliveryDate: body.expectedDeliveryDate ?? null,
      }).returning()

      if (body.items?.length) {
        await tx.insert(poLines).values(
          body.items.map((item, i) => ({
            tenantId: tenant.tenantId,
            poId: row.id,
            catalogItemId: item.catalogItemId,
            quantityOrdered: item.quantityOrdered,
            quantityReceived: 0,
            unitCost: fromCents(lineAmountCents('1', String(item.unitCost))),
            totalCost: fromCents(lineCents[i]),
          })),
        )
      }
      return row
    })
    return c.json({ purchaseOrder: po }, 201)
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'PO number already exists in this tenant' }, 409)
    }
    throw err
  }
})

// Update PO — approval to sent_to_vendor follows RACI (parent + amount threshold).
purchaseOrdersRouter.patch('/:id', validate(updatePOSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updatePOSchema>(c, 'json')!

  const existing = await db.query.purchaseOrders.findFirst({
    where: and(eq(purchaseOrders.id, id), eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)),
    columns: { id: true, status: true, issuedBy: true, grandTotal: true, taxAmount: true, discountAmount: true },
  })
  if (!existing) return c.json({ error: 'Purchase order not found' }, 404)

  // Bila PO punya lines, header diturunkan dari lines (subtotal Σ line total;
  // pajak/diskon dari body bila dikirim, selain itu nilai tersimpan).
  const existingLines = await db.query.poLines.findMany({ where: eq(poLines.poId, id) })
  const derived = existingLines.length > 0
    ? (() => {
        const sub = sumCents(existingLines.map((l) => toCents(l.totalCost)))
        const tax = body.taxAmount !== undefined ? toCents(String(body.taxAmount)) : toCents(existing.taxAmount)
        const disc = body.discountAmount !== undefined ? toCents(String(body.discountAmount)) : toCents(existing.discountAmount)
        return { subtotal: fromCents(sub), taxAmount: fromCents(tax), discountAmount: fromCents(disc), grandTotal: fromCents(sub + tax - disc) }
      })()
    : null

  // Status received adalah turunan penerimaan (lines/GR), bukan set manual.
  if (body.status === 'partially_received' || body.status === 'fully_received') {
    return c.json({ error: 'Status received hanya dapat berubah lewat penerimaan barang' }, 400)
  }

  const sending = body.status === 'sent_to_vendor' && existing.status === 'draft'
  if (sending) {
    const result = await checkApprover(
      c,
      tenant.tenantId,
      { requesterUserId: existing.issuedBy, amount: body.grandTotal ?? existing.grandTotal },
      {},
    )
    if (!result.allowed) {
      return c.json(
        {
          error: 'Hanya atasan langsung atau owner yang dapat menyetujui PO',
          approvers: result.chain,
        },
        403,
      )
    }
  } else if (!hasModulePermission(c, 'procurement:write')) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  const [updated] = await db
    .update(purchaseOrders)
    .set({
      ...body,
      subtotal: derived ? derived.subtotal : body.subtotal !== undefined ? fromCents(toCents(String(body.subtotal))) : undefined,
      taxAmount: derived ? derived.taxAmount : body.taxAmount !== undefined ? fromCents(toCents(String(body.taxAmount))) : undefined,
      discountAmount: derived ? derived.discountAmount : body.discountAmount !== undefined ? fromCents(toCents(String(body.discountAmount))) : undefined,
      grandTotal: derived ? derived.grandTotal : body.grandTotal !== undefined ? fromCents(toCents(String(body.grandTotal))) : undefined,
      updatedAt: new Date(),
    })
    .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))
    .returning()

  if (!updated) return c.json({ error: 'Purchase order not found' }, 404)

  return c.json({ purchaseOrder: updated })
})

// Delete PO (soft delete)
purchaseOrdersRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const [deleted] = await db
    .update(purchaseOrders)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.tenantId, tenant.tenantId), isNull(purchaseOrders.deletedAt)))
    .returning()

  if (!deleted) return c.json({ error: 'Purchase order not found' }, 404)

  return c.json({ message: 'Purchase order deleted' })
})

export default purchaseOrdersRouter
