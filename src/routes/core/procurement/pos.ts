import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, ilike, count, inArray } from 'drizzle-orm'
import { db } from '../../../db'
import { pos, poItems, catalogItems } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccessExcept, hasModulePermission } from '../../../middleware/rbac'
import { checkApprover } from '../../../lib/approvals'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'
import { sql } from 'drizzle-orm'
import { suppliers, projects } from '../../../db/schema'
import { lineAmountCents, fromCents, sumCents } from '../../../lib/money'
import { applyStockMovement, StockError } from '../../../lib/stock'

type Variables = AuthVariables & TenantVariables

const posRouter = new Hono<{ Variables: Variables }>()
posRouter.use('*', authMiddleware)
posRouter.use('*', tenantMiddleware)
posRouter.use('*', platformScopeGuard('/api/pos', (c) => c.json(paginated('purchaseOrders', [], 0, parsePagination(c)))))
posRouter.use('*', requireModuleAccessExcept('procurement:read', 'procurement:write', [{ suffix: '/status' }]))

const poStatusSchema = z.object({
  status: z.enum(['draft', 'pending_approval', 'approved', 'ordered', 'partially_received', 'received', 'cancelled']),
})

const createPoSchema = z.object({
  poNumber: z.string().min(1).max(100),
  supplierId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  orderDate: z.string(),
  expectedDeliveryDate: z.string().optional(),
  notes: z.string().optional(),
  items: z.array(z.object({
    catalogItemId: z.string().uuid(),
    quantityOrdered: z.number().int().positive(),
    unitCost: z.number().min(0),
  })).min(1),
})

const receiveItemsSchema = z.object({
  items: z.array(z.object({
    poItemId: z.string().uuid(),
    quantityReceived: z.number().int().positive(),
  })).min(1),
})

// List POs
posRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status, supplierId } = c.req.query()
  const pagination = parsePagination(c)

  const conditions: SQL[] = [eq(pos.tenantId, tenant.tenantId)]

  if (search) conditions.push(ilike(pos.poNumber, `%${search}%`))
  if (status) conditions.push(eq(pos.status, status))
  if (supplierId) conditions.push(eq(pos.supplierId, supplierId))

  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.pos.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(pos).where(where),
  ])

  return c.json(paginated('purchaseOrders', data, Number(total), pagination))
})

// PO stats
posRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')

  const all = await db.query.pos.findMany({
    where: eq(pos.tenantId, tenant.tenantId),
    columns: { status: true, totalAmount: true },
  })

  const stats = {
    total: all.length,
    draft: all.filter((p) => p.status === 'draft').length,
    pendingApproval: all.filter((p) => p.status === 'pending_approval').length,
    approved: all.filter((p) => p.status === 'approved').length,
    ordered: all.filter((p) => p.status === 'ordered').length,
    partiallyReceived: all.filter((p) => p.status === 'partially_received').length,
    received: all.filter((p) => p.status === 'received').length,
    cancelled: all.filter((p) => p.status === 'cancelled').length,
    totalAmount: all.reduce((sum, p) => sum + Number(p.totalAmount), 0),
  }

  return c.json({ stats })
})

// Get PO detail
posRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const po = await db.query.pos.findFirst({
    where: and(eq(pos.id, id), eq(pos.tenantId, tenant.tenantId)),
  })

  if (!po) return c.json({ error: 'PO not found' }, 404)

  const items = await db.query.poItems.findMany({
    where: eq(poItems.poId, id),
  })

  return c.json({ purchaseOrder: { ...po, items } })
})

// Create PO
posRouter.post('/', validate(createPoSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createPoSchema>(c, 'json')!

  // FK wajib milik tenant yang sama: supplier, proyek, dan setiap catalog item.
  const supplier = await db.query.suppliers.findFirst({
    where: and(eq(suppliers.id, body.supplierId), eq(suppliers.tenantId, tenant.tenantId)),
    columns: { id: true },
  })
  if (!supplier) return c.json({ error: 'Supplier not found in this tenant' }, 400)

  if (body.projectId) {
    const project = await db.query.projects.findFirst({
      where: and(eq(projects.id, body.projectId), eq(projects.tenantId, tenant.tenantId)),
      columns: { id: true },
    })
    if (!project) return c.json({ error: 'Project not found in this tenant' }, 400)
  }

  const catalogIds = [...new Set(body.items.map((i) => i.catalogItemId))]
  const ownedItems = await db
    .select({ id: catalogItems.id })
    .from(catalogItems)
    .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.tenantId, tenant.tenantId)))
  if (ownedItems.length !== catalogIds.length) {
    return c.json({ error: 'Catalog item not found in this tenant' }, 400)
  }

  // Total dalam cents (BigInt, tanpa float): line terkuantisasi → total.
  const lineCents = body.items.map((item) => lineAmountCents(String(item.quantityOrdered), String(item.unitCost)))
  const totalCents = sumCents(lineCents)

  let po: typeof pos.$inferSelect
  try {
    po = await db.transaction(async (tx) => {
      const [row] = await tx.insert(pos).values({
        tenantId: tenant.tenantId,
        poNumber: body.poNumber,
        supplierId: body.supplierId,
        projectId: body.projectId ?? null,
        createdBy: authUser.id,
        orderDate: body.orderDate,
        expectedDeliveryDate: body.expectedDeliveryDate ?? null,
        notes: body.notes ?? null,
        totalAmount: fromCents(totalCents),
      }).returning()

      await tx.insert(poItems).values(
        body.items.map((item, i) => ({
          poId: row.id,
          catalogItemId: item.catalogItemId,
          quantityOrdered: item.quantityOrdered,
          unitCost: fromCents(lineAmountCents('1', String(item.unitCost))),
          totalCost: fromCents(lineCents[i]),
        })),
      )
      return row
    })
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'PO number already exists in this tenant' }, 409)
    }
    throw err
  }

  return c.json({ purchaseOrder: po }, 201)
})

// Update PO status — draft → approved requires RACI (parent chain + amount threshold).
posRouter.post('/:id/status', validate(poStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const { status } = getValidated<typeof poStatusSchema>(c, 'json')!

  const po = await db.query.pos.findFirst({
    where: and(eq(pos.id, id), eq(pos.tenantId, tenant.tenantId)),
    columns: { id: true, status: true, createdBy: true, totalAmount: true },
  })
  if (!po) return c.json({ error: 'PO not found' }, 404)

  // Peta transisi manual: partially_received/received adalah turunan dari
  // penerimaan (receive), tidak dapat di-set manual.
  const allowedTransitions: Record<string, string[]> = {
    draft: ['pending_approval', 'approved', 'cancelled'],
    pending_approval: ['approved', 'cancelled', 'draft'],
    approved: ['ordered', 'cancelled'],
    ordered: ['cancelled'],
    partially_received: ['cancelled'],
    received: [],
    cancelled: [],
  }
  if (!(allowedTransitions[po.status] || []).includes(status)) {
    return c.json({ error: `Transisi tidak valid: ${po.status} → ${status}` }, 400)
  }
  if (status === 'cancelled') {
    const items = await db.query.poItems.findMany({ where: eq(poItems.poId, id), columns: { quantityReceived: true } })
    if (items.some((i) => i.quantityReceived > 0)) {
      return c.json({ error: 'PO yang sudah diterima sebagian tidak dapat dibatalkan' }, 400)
    }
  }

  if (status === 'approved' || status === 'pending_approval') {
    const result = await checkApprover(
      c,
      tenant.tenantId,
      { requesterUserId: po.createdBy, amount: po.totalAmount },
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

  const updateData: Record<string, unknown> = { status, updatedAt: new Date() }

  if (status === 'approved') {
    updateData.approvedBy = authUser.id
  }

  const [updated] = await db
    .update(pos)
    .set(updateData)
    .where(and(eq(pos.id, id), eq(pos.tenantId, tenant.tenantId)))
    .returning()

  if (!updated) return c.json({ error: 'PO not found' }, 404)

  return c.json({ purchaseOrder: updated })
})

// Receive items — satu transaksi: kunci PO, guard status & over-receive,
// stok lewat service tunggal. SECURITY: poItems tidak punya tenantId sendiri;
// scope satu-satunya adalah parent PO yang sudah diverifikasi tenant.
posRouter.post('/:id/receive', validate(receiveItemsSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof receiveItemsSchema>(c, 'json')!

  try {
    const newStatus = await db.transaction(async (tx) => {
      const lockedRows = await tx.execute(sql`
        select id, status, po_number from pos
        where id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const po = (lockedRows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; status: string; po_number: string }
        | undefined
      if (!po) throw new StockError(404, 'PO not found')
      if (!['approved', 'ordered', 'partially_received'].includes(po.status)) {
        throw new StockError(409, `PO tidak dapat diterima pada status ${po.status}`)
      }

      for (const item of body.items) {
        const [poItem] = await tx
          .select()
          .from(poItems)
          .where(and(eq(poItems.id, item.poItemId), eq(poItems.poId, id)))
          .limit(1)
        if (!poItem) throw new StockError(404, 'PO item not found on this purchase order')

        const newQuantityReceived = poItem.quantityReceived + item.quantityReceived
        if (newQuantityReceived > poItem.quantityOrdered) {
          throw new StockError(400, 'Quantity received exceeds quantity ordered')
        }

        await tx
          .update(poItems)
          .set({ quantityReceived: newQuantityReceived })
          .where(and(eq(poItems.id, item.poItemId), eq(poItems.poId, id)))

        await applyStockMovement(tx, tenant.tenantId, {
          itemId: poItem.catalogItemId,
          delta: item.quantityReceived,
          movementType: 'in_purchase',
          performedBy: authUser.id,
          referencePoId: id,
          notes: `PO ${po.po_number} received`,
        })
      }

      const allItems = await tx.select().from(poItems).where(eq(poItems.poId, id))
      const allReceived = allItems.every((item) => item.quantityReceived >= item.quantityOrdered)
      const someReceived = allItems.some((item) => item.quantityReceived > 0)
      const nextStatus = allReceived ? 'received' : someReceived ? 'partially_received' : po.status

      await tx
        .update(pos)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(and(eq(pos.id, id), eq(pos.tenantId, tenant.tenantId)))

      return nextStatus
    })
    return c.json({ message: 'Items received', status: newStatus })
  } catch (err) {
    if (err instanceof StockError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

// Delete PO (cancel) — ditolak bila sudah ada penerimaan tercatat.
posRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const receivedItems = await db
    .select({ id: poItems.id })
    .from(poItems)
    .innerJoin(pos, eq(poItems.poId, pos.id))
    .where(and(eq(pos.id, id), eq(pos.tenantId, tenant.tenantId), sql`${poItems.quantityReceived} > 0`))
    .limit(1)
  if (receivedItems.length > 0) {
    return c.json({ error: 'PO yang sudah diterima sebagian tidak dapat dibatalkan' }, 409)
  }

  const [deleted] = await db
    .update(pos)
    .set({ status: 'cancelled', updatedAt: new Date() })
    .where(and(eq(pos.id, id), eq(pos.tenantId, tenant.tenantId)))
    .returning()

  if (!deleted) return c.json({ error: 'PO not found' }, 404)

  return c.json({ message: 'PO cancelled' })
})

export default posRouter
