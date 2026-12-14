import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, ilike, count, isNull, inArray, sql } from 'drizzle-orm'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { lineAmountCents, fromCents, toCents, sumCents } from '../../../lib/money'
import { recordAudit } from '../../../lib/audit'
import { db } from '../../../db'
import { purchaseRequests, purchaseRequestItems, purchaseOrders, poLines, vendors, catalogItems } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccessExcept } from '../../../middleware/rbac'
import { requireApprover } from '../../../lib/approvals'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const purchaseRequestsRouter = new Hono<{ Variables: Variables }>()
purchaseRequestsRouter.use('*', authMiddleware)
purchaseRequestsRouter.use('*', tenantMiddleware)
purchaseRequestsRouter.use('*', platformScopeGuard('/api/procurement/purchase-requests', (c) => c.json({ purchaseRequests: [], total: 0 })))
purchaseRequestsRouter.use('*', requireModuleAccessExcept('procurement:read', 'procurement:write', [{ suffix: '/approve' }]))

const createPRSchema = z.object({
  prNumber: z.string().min(1).max(100).optional(),
  department: z.string().min(1).max(100),
  title: z.string().min(1).max(255),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
  estimatedTotalCost: z.number().min(0).default(0),
  items: z.array(z.object({
    catalogItemId: z.string().uuid().nullable().optional(),
    itemName: z.string().min(1).max(255),
    category: z.string().max(100).optional(),
    quantity: z.number().int().min(1),
    unitOfMeasure: z.string().max(50).default('pcs'),
    estimatedUnitPrice: z.number().min(0).optional(),
    notesSpecification: z.string().optional(),
  })).min(1),
})

const updatePRSchema = createPRSchema.partial()

const approveSchema = z.object({
  approved: z.boolean(),
  rejectionReason: z.string().optional(),
})

// List PRs
purchaseRequestsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status, priority } = c.req.query()

  const conditions: SQL[] = [eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)]

  if (search) conditions.push(ilike(purchaseRequests.title, `%${search}%`))
  if (status) conditions.push(eq(purchaseRequests.status, status))
  if (priority) conditions.push(eq(purchaseRequests.priority, priority))

  const data = await db.query.purchaseRequests.findMany({
    where: and(...conditions),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
  })

  return c.json({ purchaseRequests: data, total: data.length })
})

// PR stats
purchaseRequestsRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')

  const allPRs = await db.query.purchaseRequests.findMany({
    where: and(eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)),
    columns: { status: true },
  })

  const stats = {
    total: allPRs.length,
    draft: allPRs.filter((p) => p.status === 'draft').length,
    submitted: allPRs.filter((p) => p.status === 'submitted').length,
    approved: allPRs.filter((p) => p.status === 'approved').length,
    rejected: allPRs.filter((p) => p.status === 'rejected').length,
    poCreated: allPRs.filter((p) => p.status === 'po_created').length,
    completed: allPRs.filter((p) => p.status === 'completed').length,
  }

  return c.json({ stats })
})

// Get PR detail
purchaseRequestsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const pr = await db.query.purchaseRequests.findFirst({
    where: and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)),
  })

  if (!pr) return c.json({ error: 'Purchase request not found' }, 404)

  const items = await db.query.purchaseRequestItems.findMany({
    where: eq(purchaseRequestItems.prId, id),
  })

  return c.json({ purchaseRequest: { ...pr, items } })
})

// Create PR — estimasi dihitung server dari items (cents), nomor dari sequence bila kosong.
purchaseRequestsRouter.post('/', validate(createPRSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createPRSchema>(c, 'json')!

  if (body.items.some((i) => i.catalogItemId)) {
    const ids = [...new Set(body.items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
    const owned = await db.select({ id: catalogItems.id }).from(catalogItems)
      .where(and(inArray(catalogItems.id, ids), eq(catalogItems.tenantId, tenant.tenantId)))
    if (owned.length !== ids.length) return c.json({ error: 'Catalog item not found in this tenant' }, 400)
  }

  const estimatedCents = sumCents(body.items.map((i) => lineAmountCents(String(i.quantity), String(i.estimatedUnitPrice ?? 0))))

  try {
    const pr = await db.transaction(async (tx) => {
      const prNumber = body.prNumber ?? await nextDocumentNumber(tx, tenant.tenantId, 'purchase_request')
      const [row] = await tx.insert(purchaseRequests).values({
        tenantId: tenant.tenantId,
        prNumber,
        department: body.department,
        title: body.title,
        priority: body.priority,
        requesterId: authUser.id,
        estimatedTotalCost: fromCents(estimatedCents),
      }).returning()

      await tx.insert(purchaseRequestItems).values(
        body.items.map((item) => ({
          prId: row.id,
          catalogItemId: item.catalogItemId ?? null,
          itemName: item.itemName,
          category: item.category ?? null,
          quantity: item.quantity,
          unitOfMeasure: item.unitOfMeasure,
          estimatedUnitPrice: item.estimatedUnitPrice != null ? String(item.estimatedUnitPrice) : null,
          notesSpecification: item.notesSpecification ?? null,
        })),
      )
      return row
    })
    return c.json({ purchaseRequest: pr }, 201)
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'PR number already exists in this tenant' }, 409)
    }
    throw err
  }
})

// Update PR — hanya draft yang boleh diubah (setelah submitted items terkunci).
purchaseRequestsRouter.patch('/:id', validate(updatePRSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updatePRSchema>(c, 'json')!

  const existing = await db.query.purchaseRequests.findFirst({
    where: and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)),
    columns: { id: true, status: true, estimatedTotalCost: true },
  })
  if (!existing) return c.json({ error: 'Purchase request not found' }, 404)
  if (existing.status !== 'draft') {
    return c.json({ error: 'PR yang sudah diajukan tidak dapat diubah' }, 409)
  }

  const { items, prNumber: _prNumberIgnored, ...headerBody } = body
  const estimatedCents = items
    ? sumCents(items.map((i) => lineAmountCents(String(i.quantity), String(i.estimatedUnitPrice ?? 0))))
    : null

  if (body.items?.some((i) => i.catalogItemId)) {
    const ids = [...new Set(body.items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
    const owned = await db.select({ id: catalogItems.id }).from(catalogItems)
      .where(and(inArray(catalogItems.id, ids), eq(catalogItems.tenantId, tenant.tenantId)))
    if (owned.length !== ids.length) return c.json({ error: 'Catalog item not found in this tenant' }, 400)
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(purchaseRequests)
        .set({
          ...headerBody,
          estimatedTotalCost: estimatedCents !== null ? fromCents(estimatedCents) : undefined,
          updatedAt: new Date(),
        })
        .where(and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)))
        .returning()
      if (!row) throw new Error('Purchase request not found')

      if (items) {
        await tx.delete(purchaseRequestItems).where(eq(purchaseRequestItems.prId, id))
        if (items.length > 0) {
          await tx.insert(purchaseRequestItems).values(
            items.map((item) => ({
              prId: id,
              catalogItemId: item.catalogItemId ?? null,
              itemName: item.itemName,
              category: item.category ?? null,
              quantity: item.quantity,
              unitOfMeasure: item.unitOfMeasure,
              estimatedUnitPrice: item.estimatedUnitPrice != null ? String(item.estimatedUnitPrice) : null,
              notesSpecification: item.notesSpecification ?? null,
            })),
          )
        }
      }
      return row
    })
    return c.json({ purchaseRequest: updated })
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'PR number already exists in this tenant' }, 409)
    }
    throw err
  }
})

// Submit draft → submitted (enters RACI approval queue).
purchaseRequestsRouter.post('/:id/submit', async (c) => {
  const tenant = c.get('tenant') as { tenantId: string; tenantRole?: string }
  const authUser = c.get('user') as { id: string; platformRole?: string | null }
  const { id } = c.req.param()

  const existing = await db.query.purchaseRequests.findFirst({
    where: and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)),
    columns: { id: true, status: true, requesterId: true },
  })
  if (!existing) return c.json({ error: 'Purchase request not found' }, 404)
  if (existing.status !== 'draft') return c.json({ error: 'PR is not in draft status' }, 400)

  const canSubmit =
    authUser.platformRole === 'hub-admin' ||
    tenant.tenantRole === 'owner' ||
    tenant.tenantRole === 'admin' ||
    existing.requesterId === authUser.id
  if (!canSubmit) return c.json({ error: 'Hanya pengaju yang dapat mengajukan' }, 403)

  const [updated] = await db
    .update(purchaseRequests)
    .set({ status: 'submitted', updatedAt: new Date() })
    .where(and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId)))
    .returning()

  return c.json({ purchaseRequest: updated })
})

// Approve/Reject PR — RACI: parent chain; amount ≥ threshold escalates to owner.
purchaseRequestsRouter.post(
  '/:id/approve',
  validate(approveSchema, 'json'),
  requireApprover(async (c) => {
    const tenant = c.get('tenant') as { tenantId: string }
    const { id } = c.req.param()
    const pr = await db.query.purchaseRequests.findFirst({
      where: and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)),
      columns: { requesterId: true, estimatedTotalCost: true },
    })
    return pr ? { requesterUserId: pr.requesterId, amount: pr.estimatedTotalCost } : null
  }),
  async (c) => {
    const tenant = c.get('tenant')
    const authUser = c.get('user')
    const { id } = c.req.param()
    const body = getValidated<typeof approveSchema>(c, 'json')!

    const pr = await db.query.purchaseRequests.findFirst({
      where: and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)),
    })

    if (!pr) return c.json({ error: 'Purchase request not found' }, 404)
    if (pr.status !== 'submitted') return c.json({ error: 'PR is not in submitted status' }, 400)

    const newStatus = body.approved ? 'approved' : 'rejected'
    const [updated] = await db
      .update(purchaseRequests)
      .set({
        status: newStatus,
        approvedBy: body.approved ? authUser.id : null,
        approvalDate: body.approved ? new Date() : null,
        rejectionReason: body.approved ? null : body.rejectionReason,
        updatedAt: new Date(),
      })
      .where(and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId)))
      .returning()

    return c.json({ purchaseRequest: updated })
  },
)

const convertToPOHandles = {
  vendorId: z.string().uuid(),
  taxAmount: z.number().min(0).default(0),
  discountAmount: z.number().min(0).default(0),
  paymentTerms: z.string().max(100).optional(),
  expectedDeliveryDate: z.string().optional(),
}
const convertToPOSchema = z.object(convertToPOHandles)

// Konversi PR approved → PO draft dalam satu transaksi terkunci.
// Anti-double-convert: conditional update status + convertedPoId IS NULL.
purchaseRequestsRouter.post('/:id/convert-to-po', validate(convertToPOSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof convertToPOSchema>(c, 'json')!

  const vendor = await db.query.vendors.findFirst({
    where: and(eq(vendors.id, body.vendorId), eq(vendors.tenantId, tenant.tenantId), isNull(vendors.deletedAt)),
    columns: { id: true },
  })
  if (!vendor) return c.json({ error: 'Vendor not found in this tenant' }, 400)

  try {
    const po = await db.transaction(async (tx) => {
      const lockedRows = await tx.execute(sql`
        select id, status, converted_po_id from purchase_requests
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const pr = (lockedRows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; status: string; converted_po_id: string | null }
        | undefined
      if (!pr) throw new ConvertError(404, 'Purchase request not found')
      if (pr.converted_po_id) throw new ConvertError(409, 'Purchase request already converted to PO')
      if (pr.status !== 'approved') throw new ConvertError(400, 'Purchase request must be approved first')

      const items = await tx.select().from(purchaseRequestItems).where(eq(purchaseRequestItems.prId, id))
      if (items.length === 0) throw new ConvertError(400, 'Purchase request has no items')
      const unlinked = items.filter((i) => !i.catalogItemId)
      if (unlinked.length > 0) {
        throw new ConvertError(400, `Item PR belum tertaut katalog: ${unlinked.map((i) => i.itemName).join(', ')}`)
      }

      const catalogIds = [...new Set(items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
      const owned = await tx
        .select({ id: catalogItems.id })
        .from(catalogItems)
        .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.tenantId, tenant.tenantId)))
      if (owned.length !== catalogIds.length) {
        throw new ConvertError(400, 'Catalog item not found in this tenant')
      }

      const lineCents = items.map((item) => lineAmountCents(String(item.quantity), String(item.estimatedUnitPrice ?? '0')))
      const subtotalCents = sumCents(lineCents)
      const taxCentsValue = toCents(String(body.taxAmount ?? 0))
      const discountCents = toCents(String(body.discountAmount ?? 0))
      const grandCents = subtotalCents + taxCentsValue - discountCents
      if (grandCents < 0n) throw new ConvertError(400, 'Total PO negatif setelah diskon')

      const poNumber = await nextDocumentNumber(tx, tenant.tenantId, 'purchase_order')
      const [row] = await tx.insert(purchaseOrders).values({
        tenantId: tenant.tenantId,
        poNumber,
        prId: id,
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

      const lines = await tx.insert(poLines).values(
        items.map((item, i) => ({
          tenantId: tenant.tenantId,
          poId: row.id,
          catalogItemId: item.catalogItemId as string,
          quantityOrdered: item.quantity,
          quantityReceived: 0,
          unitCost: item.estimatedUnitPrice ?? '0.00',
          totalCost: fromCents(lineCents[i]),
        })),
      ).returning()

      const claimed = await tx
        .update(purchaseRequests)
        .set({ status: 'po_created', convertedPoId: row.id, updatedAt: new Date() })
        .where(and(
          eq(purchaseRequests.id, id),
          eq(purchaseRequests.tenantId, tenant.tenantId),
          isNull(purchaseRequests.deletedAt),
          eq(purchaseRequests.status, 'approved'),
          isNull(purchaseRequests.convertedPoId),
        ))
        .returning({ id: purchaseRequests.id })
      if (claimed.length === 0) throw new ConvertError(409, 'Purchase request already converted to PO')

      return { ...row, items: lines }
    })

    await recordAudit(c, tenant.tenantId, {
      action: 'purchase_request.convert_to_po',
      module: 'procurement',
      recordId: id,
      newValues: { poId: po.id, poNumber: po.poNumber },
    })
    return c.json({ purchaseOrder: po }, 201)
  } catch (err) {
    if (err instanceof ConvertError) return c.json({ error: err.message }, err.status)
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'PO number already exists in this tenant' }, 409)
    }
    throw err
  }
})

class ConvertError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

// Delete PR (soft delete)
purchaseRequestsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const [deleted] = await db
    .update(purchaseRequests)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(purchaseRequests.id, id), eq(purchaseRequests.tenantId, tenant.tenantId), isNull(purchaseRequests.deletedAt)))
    .returning()

  if (!deleted) return c.json({ error: 'Purchase request not found' }, 404)

  return c.json({ message: 'Purchase request deleted' })
})

export default purchaseRequestsRouter
