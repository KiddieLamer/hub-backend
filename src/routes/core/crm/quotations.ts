import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, or, ilike, count, isNull, inArray, sql, type SQL } from 'drizzle-orm'
import { db } from '../../../db'
import { quotations, quotationItems, invoices, invoiceItems, projects, tenants, clients, catalogItems, financeTaxCodes, tenantMembers, stockPickings, stockPickingMoves } from '../../../db/schema'
import { toCents, fromCents, lineAmountCents, taxCents, quantizeMoney, sumCents, derivedRatePercent, divRoundHalfUp } from '../../../lib/money'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { recordAudit, recordAuditTx } from '../../../lib/audit'
import { mailerConfigured, sendMail } from '../../../lib/mailer'
import { insertDocumentMessage, recordQuotationStatusMessage } from '../../../lib/document-messages'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccessExcept, hasModulePermission } from '../../../middleware/rbac'
import { requireApprover, checkApprover } from '../../../lib/approvals'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'

// Platform scope: header X-Platform-Scope: all ATAU query ?scope=all —
// hanya efektif untuk hub-admin (parity dengan clients.ts).
function isPlatformScope(c: any): boolean {
  const user = c.get('user') as { platformRole?: string | null } | undefined
  if (user?.platformRole !== 'hub-admin') return false
  return c.req.header('X-Platform-Scope') === 'all' || c.req.query('scope') === 'all'
}
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const quotationRouter = new Hono<{ Variables: Variables }>()

/**
 * Quotation + items-nya dalam satu bentuk response. Menggantikan
 * `with: { items: true }` — relasi drizzle untuk quotations tidak pernah
 * didefinisikan di schema, jadi relational query itu selalu 500.
 */
/** invoice_status turunan header (pilot T-SO-1, Q5 diputuskan header-level untuk V1). */
function invoiceStatusOf(q: { status: string; convertedInvoiceId?: string | null }): 'no' | 'to_invoice' | 'invoiced' {
  if (q.convertedInvoiceId) return 'invoiced'
  if (q.status === 'confirmed' || q.status === 'locked') return 'to_invoice'
  return 'no'
}


/** Sale-warn (T-SO-3): 'block' menolak simpan; 'warning' dikembalikan sebagai field warning non-blocking. */
async function saleWarnings(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  tenantId: string,
  clientId: string,
  catalogIds: string[],
): Promise<{ blocked?: string; warning?: string }> {
  const tenantSettings = await tx.query.tenants.findFirst({
    where: eq(tenants.id, tenantId),
    columns: { saleWarningsEnabled: true },
  })
  const warningsEnabled = tenantSettings?.saleWarningsEnabled !== false

  const warnings: string[] = []
  const clientRow = await tx.query.clients.findFirst({
    where: and(eq(clients.id, clientId), eq(clients.tenantId, tenantId), isNull(clients.deletedAt)),
    columns: { saleWarn: true, name: true },
  })
  if (clientRow?.saleWarn === 'block') return { blocked: 'Partner terblokir untuk penjualan' }
  if (warningsEnabled && clientRow?.saleWarn === 'warning') warnings.push(`Partner ${clientRow.name ?? ''} ditandai warning untuk penjualan`.trim())

  const uniqueCatalog = [...new Set(catalogIds.filter(Boolean))]
  if (uniqueCatalog.length > 0) {
    const rows = await tx
      .select({ id: catalogItems.id, itemCode: catalogItems.itemCode, saleWarn: catalogItems.saleWarn })
      .from(catalogItems)
      .where(and(inArray(catalogItems.id, uniqueCatalog), eq(catalogItems.tenantId, tenantId)))
    for (const r of rows) {
      if (r.saleWarn === 'block') return { blocked: `Produk ${r.itemCode} terblokir untuk penjualan` }
      if (warningsEnabled && r.saleWarn === 'warning') warnings.push(`Produk ${r.itemCode} ditandai warning untuk penjualan`)
    }
  }
  return warnings.length > 0 ? { warning: warnings.join('; ') } : {}
}

async function quotationWithItems(id: string) {
  const quotation = await db.query.quotations.findFirst({
    where: eq(quotations.id, id),
  })
  if (!quotation) return null
  const items = await db.select().from(quotationItems).where(eq(quotationItems.quotationId, id))

  // Delivered per line dari picking delivery yang tertaut SO ini
  // (tidak termasuk picking cancelled).
  const deliveryRows = await db
    .select({ catalogItemId: stockPickingMoves.catalogItemId, quantityDone: stockPickingMoves.quantityDone })
    .from(stockPickingMoves)
    .innerJoin(stockPickings, eq(stockPickings.id, stockPickingMoves.pickingId))
    .where(and(
      eq(stockPickings.quotationId, id),
      eq(stockPickings.tenantId, quotation.tenantId),
      eq(stockPickings.type, 'delivery'),
    ))
  const deliveredByItem = new Map<string, number>()
  let deliveryCount = 0
  const seenPickings = new Set<string>()
  for (const r of deliveryRows) {
    deliveredByItem.set(r.catalogItemId, (deliveredByItem.get(r.catalogItemId) ?? 0) + r.quantityDone)
  }
  const pickingRows = await db.select({ id: stockPickings.id }).from(stockPickings)
    .where(and(
      eq(stockPickings.quotationId, id),
      eq(stockPickings.tenantId, quotation.tenantId),
      eq(stockPickings.type, 'delivery'),
    ))
  deliveryCount = pickingRows.length
  void seenPickings

  const catalogIds = [...new Set(items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
  const trackedByItem = new Map<string, boolean>()
  if (catalogIds.length > 0) {
    const catRows = await db.select({ id: catalogItems.id, isTrackInventory: catalogItems.isTrackInventory })
      .from(catalogItems)
      .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.tenantId, quotation.tenantId)))
    for (const r of catRows) trackedByItem.set(r.id, r.isTrackInventory)
  }

  const linkedInvoices = await db.select({
    id: invoices.id, invoiceNumber: invoices.invoiceNumber, invoiceType: invoices.invoiceType,
    status: invoices.status, grandTotal: invoices.grandTotal, amountPaid: invoices.amountPaid,
  }).from(invoices).where(and(
    eq(invoices.quotationId, id), eq(invoices.tenantId, quotation.tenantId), isNull(invoices.deletedAt),
  )).orderBy(invoices.createdAt)
  const downPayments = linkedInvoices.filter((x) => x.invoiceType === 'down_payment')

  return {
    ...quotation,
    invoiceStatus: invoiceStatusOf(quotation),
    linkedInvoices,
    downPayments,
    downPaymentTotal: fromCents(downPayments
      .filter((x) => !['draft', 'cancelled'].includes(x.status))
      .reduce((a, x) => a + toCents(x.grandTotal), 0n)),
    deliveryCount,
    items: items.map((item) => ({
      ...item,
      isTrackInventory: item.catalogItemId ? (trackedByItem.get(item.catalogItemId) ?? false) : false,
      deliveredQuantity: item.catalogItemId
        ? String(deliveredByItem.get(item.catalogItemId) ?? 0)
        : '0',
    })),
  }
}

/** Error berstatus HTTP yang dilempar dari dalam transaksi untuk rollback + pemetaan respons. */
class HttpError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

quotationRouter.use('*', authMiddleware)
quotationRouter.use('*', tenantMiddleware)
// Platform scope ('*') hanya diizinkan pada GET list (handler sudah mengimplementasikan
// scope); endpoint lain ditolak 400, bukan lolos dengan filter uuid '*'.
quotationRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*') {
    const allowed = c.req.method === 'GET' && (c.req.path === '/api/quotations' || c.req.path === '/api/quotations/')
    if (!allowed) return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
quotationRouter.use('*', requireModuleAccessExcept('crm:read', 'crm:write', [{ suffix: '/approve' }, { suffix: '/status' }]))

const MONEY_RE = /^\d+(\.\d{1,2})?$/
const QTY_RE = /^\d+(\.\d{1,4})?$/

const createItemSchema = z.object({
  catalogItemId: z.string().uuid().nullable().optional(),
  taxCodeId: z.string().uuid().nullable().optional(),
  itemName: z.string().min(1).max(255),
  description: z.string().nullable().optional(),
  quantity: z.string().regex(QTY_RE, 'quantity harus desimal non-negatif'),
  unit: z.string().max(50).default('pcs'),
  unitPrice: z.string().regex(MONEY_RE, 'unitPrice harus uang skala-2'),
  unitCostPrice: z.string().regex(MONEY_RE, 'unitCostPrice harus uang skala-2').default('0.00'),
})

const createQuotationSchema = z.object({
  clientId: z.string().uuid(),
  title: z.string().min(1).max(255),
  issueDate: z.string().min(1),
  validUntil: z.string().min(1),
  discountAmount: z.string().regex(MONEY_RE, 'discountAmount harus uang skala-2').default('0.00'),
  taxAmount: z.string().regex(MONEY_RE, 'taxAmount harus uang skala-2').default('0.00'),
  notes: z.string().nullable().optional(),
  salesPersonId: z.string().uuid().nullable().optional(),
  paymentTerm: z.enum(['immediate', '15d', '30d', '60d', 'end_of_month']).default('30d'),
  items: z.array(createItemSchema).min(1),
})

const updateQuotationSchema = createQuotationSchema.partial()

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type TaxCodeRow = { id: string; code: string; name: string; type: string; rate: string }

/** Salesperson harus diri sendiri atau member tenant aktif (pola owner leads). */
async function assertSalesPerson(tx: Tx, tenantId: string, salesPersonId: string | null | undefined, authUserId: string) {
  if (!salesPersonId || salesPersonId === authUserId) return
  const member = await tx.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, salesPersonId)),
    columns: { userId: true },
  })
  if (!member) throw new HttpError(404, 'Salesperson not found in this tenant')
}

/** Resolve tax code per line: wajib milik tenant yang sama dan aktif (P1). */
async function resolveTaxCodes(
  tx: Tx,
  tenantId: string,
  ids: Array<string | null | undefined>,
): Promise<Map<string, TaxCodeRow>> {
  const clean = [...new Set(ids.filter(Boolean) as string[])]
  const map = new Map<string, TaxCodeRow>()
  if (clean.length === 0) return map
  const rows = await tx
    .select({ id: financeTaxCodes.id, code: financeTaxCodes.code, name: financeTaxCodes.name, type: financeTaxCodes.type, rate: financeTaxCodes.rate, isActive: financeTaxCodes.isActive })
    .from(financeTaxCodes)
    .where(and(inArray(financeTaxCodes.id, clean), eq(financeTaxCodes.tenantId, tenantId)))
  for (const r of rows) {
    if (!r.isActive) throw new HttpError(400, 'Tax code is inactive')
    map.set(r.id, r)
  }
  if (map.size !== clean.length) throw new HttpError(400, 'Tax code not found in this tenant')
  return map
}

const approveBodySchema = z.object({
  approved: z.boolean(),
  rejectionReason: z.string().max(1000).optional(),
})

quotationRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status, clientId } = c.req.query()
  const { page, limit, offset } = parsePagination(c)
  const platformScope = isPlatformScope(c)

  // FIX (temuan QT6c): dulu tidak ada dukungan platform scope — header
  // X-Platform-Scope: all membuat tenantId jadi "*" → Postgres uuid parse
  // error → 500. Kini parity dengan clients.ts.
  // Platform scope: tanpa filter tenant (gabungan semua company).
  let whereClause: SQL = platformScope ? and() as SQL : eq(quotations.tenantId, tenant.tenantId)

  if (search) {
    whereClause = and(
      whereClause,
      or(
        ilike(quotations.quotationNumber, `%${search}%`),
        ilike(quotations.title, `%${search}%`)
      )
    )!
  }
  if (status) {
    whereClause = and(whereClause, eq(quotations.status, status))!
  }
  if (clientId) {
    whereClause = and(whereClause, eq(quotations.clientId, clientId))!
  }

  const [data, totalRows] = await Promise.all([
    db.query.quotations.findMany({
      where: whereClause,
      orderBy: (fields, { desc: d }) => [d(fields.createdAt)],
      limit,
      offset,
    }),
    db.select({ total: count() }).from(quotations).where(whereClause),
  ])

  // Platform scope: sertakan tenantName untuk tagging FE.
  if (platformScope) {
    const nameById = new Map(
      (await db.select({ id: tenants.id, name: tenants.name }).from(tenants)).map((t: any) => [t.id, t.name]),
    )
    const enriched = (data as any[]).map((q) => ({ ...q, tenantName: nameById.get(q.tenantId) ?? null, invoiceStatus: invoiceStatusOf(q) }))
    return c.json(paginated('quotations', enriched, totalRows[0]?.total ?? 0, { page, limit, offset }))
  }

  return c.json(paginated('quotations', data.map((q: any) => ({ ...q, invoiceStatus: invoiceStatusOf(q) })), totalRows[0]?.total ?? 0, { page, limit, offset }))
})

quotationRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')

  const allQuotations = await db.query.quotations.findMany({
    where: eq(quotations.tenantId, tenant.tenantId),
    columns: { status: true, grandTotal: true },
  })

  const stats = {
    total: allQuotations.length,
    draft: allQuotations.filter((q: any) => q.status === 'draft').length,
    sent: allQuotations.filter((q: any) => q.status === 'sent').length,
    accepted: allQuotations.filter((q: any) => q.status === 'accepted').length,
    declined: allQuotations.filter((q: any) => q.status === 'declined').length,
    expired: allQuotations.filter((q: any) => q.status === 'expired').length,
    converted: allQuotations.filter((q: any) => q.status === 'converted_to_invoice').length,
    totalValue: Number(fromCents(sumCents(allQuotations.map((q: any) => toCents(q.grandTotal))))),
  }

  return c.json({ stats })
})

quotationRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const quotation = await db.query.quotations.findFirst({
    where: and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)),
  })

  if (!quotation) {
    return c.json({ error: 'Quotation not found' }, 404)
  }

  return c.json({ quotation: await quotationWithItems(quotation.id) })
})

quotationRouter.post('/', validate(createQuotationSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const body = getValidated<typeof createQuotationSchema>(c, 'json')!

  // clientId wajib milik tenant yang sama dan belum terhapus (parity bookings/invoices).
  const clientRow = await db.query.clients.findFirst({
    where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
  })
  if (!clientRow) return c.json({ error: 'Client not found in this tenant' }, 400)

  const createWarn = await saleWarnings(db, tenant.tenantId, body.clientId, body.items.map((i) => i.catalogItemId).filter(Boolean) as string[])
  if (createWarn.blocked) return c.json({ error: createWarn.blocked }, 400)

  try {
    const createdId = await db.transaction(async (tx) => {
      const providedCatalogIds = [...new Set(body.items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
      if (providedCatalogIds.length > 0) {
        const owned = await tx
          .select({ id: catalogItems.id })
          .from(catalogItems)
          .where(and(inArray(catalogItems.id, providedCatalogIds), eq(catalogItems.tenantId, tenant.tenantId)))
        if (owned.length !== providedCatalogIds.length) {
          throw new HttpError(400, 'Catalog item not found in this tenant')
        }
      }

      // Pajak per line (P1): bila ada item berkode, pajak header = Σ pajak line berkode
      // (snapshot tarif saat dibuat); selain itu jalur legacy taxAmount absolut dipertahankan.
      const tenantForTax = await tx.query.tenants.findFirst({
        where: eq(tenants.id, tenant.tenantId),
        columns: { defaultSaleTaxId: true },
      })
      const defaultTaxId = tenantForTax?.defaultSaleTaxId ?? null
      const effectiveTaxIds = body.items.map((i) => i.taxCodeId || defaultTaxId)
      const taxCodes = await resolveTaxCodes(tx, tenant.tenantId, effectiveTaxIds)
      const lineCents = body.items.map((item) => lineAmountCents(item.quantity, item.unitPrice))
      const lineTaxCents = body.items.map((item, i) => {
        const code = effectiveTaxIds[i] ? taxCodes.get(effectiveTaxIds[i] as string) : undefined
        return code ? taxCents(lineCents[i], code.rate) : 0n
      })
      const subtotalCents = sumCents(lineCents)
      const discountCents = toCents(body.discountAmount)
      const taxCentsValue = taxCodes.size > 0 ? sumCents(lineTaxCents) : toCents(body.taxAmount)
      const grandCents = subtotalCents - discountCents + taxCentsValue

      await assertSalesPerson(tx, tenant.tenantId, body.salesPersonId, user.id)

      const quotationNumber = await nextDocumentNumber(tx, tenant.tenantId, 'quotation')

      const [quotation] = await tx
        .insert(quotations)
        .values({
          tenantId: tenant.tenantId,
          quotationNumber,
          clientId: body.clientId,
          createdBy: user.id,
          title: body.title,
          issueDate: body.issueDate,
          validUntil: body.validUntil,
          status: 'draft',
          subtotal: fromCents(subtotalCents),
          discountAmount: fromCents(discountCents),
          taxAmount: fromCents(taxCentsValue),
          grandTotal: fromCents(grandCents),
          notes: body.notes ?? null,
          salesPersonId: body.salesPersonId ?? user.id,
          paymentTerm: body.paymentTerm ?? '30d',
        })
        .returning()

      await tx.insert(quotationItems).values(
        body.items.map((item, i) => {
          const code = effectiveTaxIds[i] ? taxCodes.get(effectiveTaxIds[i] as string) : undefined
          return {
            quotationId: quotation.id,
            catalogItemId: item.catalogItemId || null,
            itemName: item.itemName,
            description: item.description || null,
            quantity: item.quantity,
            unit: item.unit,
            unitPrice: quantizeMoney(item.unitPrice),
            unitCostPrice: quantizeMoney(item.unitCostPrice),
            totalPrice: fromCents(lineCents[i]),
            taxCodeId: code ? code.id : null,
            taxCodeSnapshot: code ? code.code : null,
            taxRateSnapshot: code ? quantizeMoney(code.rate) : null,
            taxAmount: fromCents(lineTaxCents[i]),
          }
        }),
      )

      await insertDocumentMessage(tx, {
        tenantId: tenant.tenantId,
        recordType: 'quotation',
        recordId: quotation.id,
        authorId: user.id,
        kind: 'system',
        body: 'Quotation created',
      })

      return quotation.id
    })

    const result = await quotationWithItems(createdId)
    await recordAudit(c, tenant.tenantId, {
      action: 'quotation.create',
      module: 'crm',
      recordId: createdId,
      newValues: { quotationNumber: result?.quotationNumber, clientId: result?.clientId, grandTotal: result?.grandTotal, status: result?.status },
    })
    return c.json({ quotation: result, ...(createWarn.warning ? { warning: createWarn.warning } : {}) }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

quotationRouter.patch('/:id', validate(updateQuotationSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof updateQuotationSchema>(c, 'json')!

  // SECURITY: verify tenant ownership BEFORE any child mutation. Previously
  // quotationItems were deleted/inserted before this check, allowing a user
  // from another tenant to overwrite items on a quotation they don't own
  // (IDOR via path param). The parent lookup now gates all child writes.
  const existing = await db.query.quotations.findFirst({
    where: and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)),
  })
  if (!existing) return c.json({ error: 'Quotation not found' }, 404)

  // Terkunci setelah accepted/terkonversi: perubahan harga tidak boleh mengubah
  // dokumen yang sudah disepakati atau invoice yang sudah terbit darinya.
  // Penguncian pada status confirmed mengikuti setting tenant
  // lockConfirmedSales (default true, perilaku lama).
  const tenantLockSetting = await db.query.tenants.findFirst({
    where: eq(tenants.id, tenant.tenantId),
    columns: { lockConfirmedSales: true },
  })
  const lockConfirmed = tenantLockSetting?.lockConfirmedSales !== false
  if (existing.status === 'accepted' || existing.status === 'locked' || existing.status === 'converted_to_invoice' || (existing.status === 'confirmed' && lockConfirmed)) {
    return c.json({ error: 'Quotation sudah accepted/terkonversi dan tidak dapat diubah' }, 409)
  }

  if (body.clientId !== undefined) {
    const clientRow = await db.query.clients.findFirst({
      where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
    })
    if (!clientRow) return c.json({ error: 'Client not found in this tenant' }, 400)
    if (clientRow.saleWarn === 'block') {
      return c.json({ error: 'Partner terblokir untuk penjualan' }, 400)
    }
  }

  let patchWarning: string | undefined
  try {
    const updatedId = await db.transaction(async (tx) => {
      let lineCents: bigint[] | null = null
      let lineTaxCents: bigint[] | null = null
      let taxCodes = new Map<string, TaxCodeRow>()
      if (body.items) {
        const warnCheck = await saleWarnings(tx, tenant.tenantId, body.clientId ?? existing.clientId, body.items.map((i) => i.catalogItemId).filter(Boolean) as string[])
        if (warnCheck.blocked) throw new HttpError(400, warnCheck.blocked)
        patchWarning = warnCheck.warning
        const providedCatalogIds = [...new Set(body.items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
        if (providedCatalogIds.length > 0) {
          const owned = await tx
            .select({ id: catalogItems.id })
            .from(catalogItems)
            .where(and(inArray(catalogItems.id, providedCatalogIds), eq(catalogItems.tenantId, tenant.tenantId)))
          if (owned.length !== providedCatalogIds.length) {
            throw new HttpError(400, 'Catalog item not found in this tenant')
          }
        }
        const tenantForPatchTax = await tx.query.tenants.findFirst({
          where: eq(tenants.id, tenant.tenantId),
          columns: { defaultSaleTaxId: true },
        })
        const patchDefaultTaxId = tenantForPatchTax?.defaultSaleTaxId ?? null
        const patchEffectiveTaxIds = body.items.map((i) => i.taxCodeId || patchDefaultTaxId)
        taxCodes = await resolveTaxCodes(tx, tenant.tenantId, patchEffectiveTaxIds)
        lineCents = body.items.map((item) => lineAmountCents(item.quantity, item.unitPrice))
        lineTaxCents = body.items.map((item, i) => {
          const code = patchEffectiveTaxIds[i] ? taxCodes.get(patchEffectiveTaxIds[i] as string) : undefined
          return code ? taxCents(lineCents![i], code.rate) : 0n
        })
        await tx.delete(quotationItems).where(eq(quotationItems.quotationId, id))
        await tx.insert(quotationItems).values(
          body.items.map((item, i) => {
            const code = patchEffectiveTaxIds[i] ? taxCodes.get(patchEffectiveTaxIds[i] as string) : undefined
            return {
              quotationId: id,
              catalogItemId: item.catalogItemId || null,
              itemName: item.itemName,
              description: item.description || null,
              quantity: item.quantity,
              unit: item.unit,
              unitPrice: quantizeMoney(item.unitPrice),
              unitCostPrice: quantizeMoney(item.unitCostPrice),
              totalPrice: fromCents(lineCents![i]),
              taxCodeId: code ? code.id : null,
              taxCodeSnapshot: code ? code.code : null,
              taxRateSnapshot: code ? quantizeMoney(code.rate) : null,
              taxAmount: fromCents(lineTaxCents![i]),
            }
          }),
        )
      }

      const subtotalCents = lineCents ? sumCents(lineCents) : toCents(existing.subtotal)
      const discountCents = body.discountAmount !== undefined ? toCents(body.discountAmount) : toCents(existing.discountAmount)
      // Bila items baru memakai tax code, header pajak mengikuti Σ pajak line;
      // selain itu jalur taxAmount absolut lama dipertahankan.
      const taxCentsValue = lineTaxCents && taxCodes.size > 0
        ? sumCents(lineTaxCents)
        : body.taxAmount !== undefined ? toCents(body.taxAmount) : toCents(existing.taxAmount)

      const updateData: Record<string, any> = {
        updatedAt: new Date(),
        subtotal: fromCents(subtotalCents),
        discountAmount: fromCents(discountCents),
        taxAmount: fromCents(taxCentsValue),
        grandTotal: fromCents(subtotalCents - discountCents + taxCentsValue),
      }
      if (body.clientId !== undefined) updateData.clientId = body.clientId
      if (body.title !== undefined) updateData.title = body.title
      if (body.issueDate !== undefined) updateData.issueDate = body.issueDate
      if (body.validUntil !== undefined) updateData.validUntil = body.validUntil
      if (body.notes !== undefined) updateData.notes = body.notes
      if (body.salesPersonId !== undefined) {
        await assertSalesPerson(tx, tenant.tenantId, body.salesPersonId, user.id)
        updateData.salesPersonId = body.salesPersonId
      }
      if (body.paymentTerm !== undefined) updateData.paymentTerm = body.paymentTerm

      const [updated] = await tx
        .update(quotations)
        .set(updateData)
        .where(and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)))
        .returning()
      return updated.id
    })

    return c.json({ quotation: await quotationWithItems(updatedId), ...(patchWarning ? { warning: patchWarning } : {}) })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

// Status transitions. Leaving pending_approval (→ sent / accepted) requires
// RACI approval from position level >= 60 (Project Lead / setara).
// Submit (draft → pending_approval) and other transitions need crm:write.
const updateQuotationStatusSchema = z.object({
  status: z.enum(['draft', 'pending_approval', 'sent', 'accepted', 'confirmed', 'locked', 'declined', 'expired', 'converted_to_invoice']),
  rejectionReason: z.string().optional(),
})

quotationRouter.post('/:id/status', validate(updateQuotationStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const { status, rejectionReason } = getValidated<typeof updateQuotationStatusSchema>(c, 'json')!

  const existing = await db.query.quotations.findFirst({
    where: and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)),
    columns: { id: true, status: true, createdBy: true },
  })
  if (!existing) return c.json({ error: 'Quotation not found' }, 404)

  // FIX: peta transisi — dulu /status menerima transisi apa pun sehingga
  // alur approval bisa dibypass (draft → sent langsung tanpa RACI).
  const allowedTransitions: Record<string, string[]> = {
    draft: ['pending_approval'],
    pending_approval: ['sent', 'accepted', 'draft'],
    sent: ['accepted', 'declined'],
    accepted: ['confirmed'],
    confirmed: ['locked'],
    locked: ['confirmed'],
    declined: [],
    expired: [],
    converted_to_invoice: [],
    converted_to_project: [],
  }
  if (!(allowedTransitions[existing.status] || []).includes(status)) {
    return c.json(
      { error: `Transisi tidak valid: ${existing.status} → ${status}` },
      400,
    )
  }

  // Submit for approval (draft → pending_approval) is free for the author;
  // leaving pending_approval (approve → sent) requires level ≥ 60 RACI.
  const needsApproval =
    existing.status === 'pending_approval' &&
    (status === 'sent' || status === 'accepted')

  if (needsApproval) {
    const result = await checkApprover(c, tenant.tenantId, { requesterUserId: existing.createdBy }, {
      chainType: 'level60',
    })
    if (!result.allowed) {
      return c.json(
        {
          error: 'Hanya atasan level ≥ 60 atau owner yang dapat menyetujui quotation',
          approvers: result.chain,
        },
        403,
      )
    }
  } else if (!hasModulePermission(c, 'crm:write')) {
    // Non-approval transitions (submit draft, mark accepted/declined, ...)
    // still need the module write grant.
    return c.json({ error: 'Forbidden' }, 403)
  }

  const updateData: Record<string, any> = { status, updatedAt: new Date() }
  if (status === 'declined' && rejectionReason) {
    updateData.rejectionReason = rejectionReason
  }

  const [updated] = await db
    .update(quotations)
    .set(updateData)
    .where(and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)))
    .returning()

  if (!updated) {
    return c.json({ error: 'Quotation not found' }, 404)
  }

  await recordAudit(c, tenant.tenantId, {
    action: 'quotation.status',
    module: 'crm',
    recordId: updated.id,
    oldValues: { status: existing.status },
    newValues: { status: updated.status, ...(rejectionReason ? { rejectionReason } : {}) },
  })

  await recordQuotationStatusMessage(db, {
    tenantId: tenant.tenantId,
    quotationId: updated.id,
    authorId: (c.get('user') as { id: string }).id,
    oldStatus: existing.status,
    newStatus: updated.status,
  }).catch(() => null)
  return c.json({ quotation: { ...updated, invoiceStatus: invoiceStatusOf(updated) } })
})

// Explicit approve endpoint for the RACI queue (draft → pending_approval / sent).
quotationRouter.post(
  '/:id/approve',
  validate(approveBodySchema, 'json'),
  requireApprover(
    async (c) => {
      const tenant = c.get('tenant') as { tenantId: string }
      const { id } = c.req.param()
      const q = await db.query.quotations.findFirst({
        where: and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)),
        columns: { createdBy: true },
      })
      return q ? { requesterUserId: q.createdBy } : null
    },
    { chainType: 'level60', message: 'Hanya atasan level ≥ 60 atau owner yang dapat menyetujui quotation' },
  ),
  async (c) => {
    const tenant = c.get('tenant')
    const { id } = c.req.param()
    const body = getValidated<typeof approveBodySchema>(c, 'json')!

    const existing = await db.query.quotations.findFirst({
      where: and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)),
    })
    if (!existing) return c.json({ error: 'Quotation not found' }, 404)
    if (existing.status !== 'draft' && existing.status !== 'pending_approval') {
      return c.json({ error: 'Quotation is not awaiting approval' }, 400)
    }

    const updateData: Record<string, any> = {
      status: body.approved ? 'sent' : 'draft',
      updatedAt: new Date(),
    }
    if (!body.approved && body.rejectionReason) updateData.rejectionReason = body.rejectionReason

    const [updated] = await db
      .update(quotations)
      .set(updateData)
      .where(and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)))
      .returning()

    await recordAudit(c, tenant.tenantId, {
      action: 'quotation.approve',
      module: 'crm',
      recordId: updated.id,
      newValues: { approved: body.approved, status: updated.status },
    })

    await recordQuotationStatusMessage(db, {
      tenantId: tenant.tenantId,
      quotationId: updated.id,
      authorId: (c.get('user') as { id: string }).id,
      oldStatus: existing.status,
      newStatus: updated.status,
    }).catch(() => null)
    return c.json({ quotation: { ...updated, invoiceStatus: invoiceStatusOf(updated) } })
  },
)


quotationRouter.post('/:id/send-email', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()

  const quotation = await db.query.quotations.findFirst({
    where: and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)),
  })
  if (!quotation) return c.json({ error: 'Quotation not found' }, 404)
  if (!['draft', 'pending_approval', 'sent'].includes(quotation.status)) {
    return c.json({ error: `Quotation berstatus ${quotation.status} tidak dapat dikirim email` }, 409)
  }

  const client = await db.query.clients.findFirst({
    where: and(eq(clients.id, quotation.clientId), eq(clients.tenantId, tenant.tenantId)),
    columns: { billingEmail: true, picEmail: true, name: true },
  })
  const to = client?.billingEmail || client?.picEmail
  if (!to) return c.json({ error: 'Client tidak memiliki email (billingEmail/picEmail)' }, 400)

  if (!mailerConfigured()) {
    return c.json({ error: 'Email belum dikonfigurasi (isi SMTP_HOST dan MAIL_FROM di server)' }, 503)
  }

  const detail = await quotationWithItems(id)
  const linesText = (detail?.items ?? [])
    .map((i: any) => `- ${i.itemName} x${i.quantity} @ ${i.unitPrice} = ${i.amount}`)
    .join('\n')
  const subject = `Quotation ${quotation.quotationNumber} dari Hub`
  const text = [
    `Yth. ${client?.name ?? 'Customer'},`,
    '',
    `Berikut quotation ${quotation.quotationNumber} (${quotation.title}):`,
    linesText,
    '',
    `Total: ${quotation.grandTotal}`,
    `Berlaku sampai: ${quotation.validUntil}`,
    `Payment terms: ${quotation.paymentTerm ?? '30d'}`,
    '',
    'Terima kasih.',
  ].join('\n')

  let messageId: string
  try {
    messageId = (await sendMail({ to, subject, text })).messageId
  } catch (e) {
    return c.json({ error: `Gagal mengirim email: ${e instanceof Error ? e.message : 'error tidak dikenal'}` }, 502)
  }

  const updated = await db.transaction(async (tx) => {
    const nextStatus = quotation.status === 'sent' ? 'sent' : 'sent'
    const [row] = await tx.update(quotations)
      .set({ status: nextStatus, updatedAt: new Date() })
      .where(and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)))
      .returning()
    await insertDocumentMessage(tx, {
      tenantId: tenant.tenantId,
      recordType: 'quotation',
      recordId: id,
      authorId: user.id,
      kind: 'message',
      body: `Quotation sent by email to ${to}`,
    })
    await recordAuditTx(tx, tenant.tenantId, user.id, {
      action: 'quotation.send_email', module: 'crm', recordId: id,
      newValues: { to, subject, messageId, status: nextStatus },
    }, { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null })
    return row
  })

  return c.json({ ok: true, to, subject, messageId, status: updated.status })
})

export type ConvertInvoiceMode =
  | { kind: 'regular' }
  | { kind: 'down_payment_percent'; percent: number }
  | { kind: 'down_payment_fixed'; amount: string }

/** Status invoice yang sudah "menagih" (DP dihitung mengurangi sisa final). */
const DP_COUNTED_STATUSES = ['sent', 'partially_paid', 'paid', 'overdue']

async function runConversion(tenantId: string, userId: string, id: string, mode: ConvertInvoiceMode = { kind: 'regular' }) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

  return db.transaction(async (tx) => {
    const lockedRows = await tx.execute(sql`
      select id, client_id, status, subtotal, discount_amount, tax_amount, grand_total, notes, converted_invoice_id, payment_term, quotation_number
      from quotations
      where id = ${id} and tenant_id = ${tenantId}
      for update
    `)
    const q = (lockedRows as unknown as Array<Record<string, unknown>>)[0] as {
      id: string; client_id: string; status: string; subtotal: string;
      discount_amount: string; tax_amount: string; grand_total: string;
      notes: string | null; converted_invoice_id: string | null; payment_term: string | null; quotation_number: string
    } | undefined
    if (!q) throw new HttpError(404, 'Quotation not found')
    if (q.converted_invoice_id) throw new HttpError(409, 'Quotation already converted to invoice')
    if (q.status !== 'accepted' && q.status !== 'confirmed' && q.status !== 'locked') {
      throw new HttpError(400, 'Quotation must be accepted or confirmed first')
    }

    const clientRow = await tx.query.clients.findFirst({
      where: and(eq(clients.id, q.client_id), eq(clients.tenantId, tenantId), isNull(clients.deletedAt)),
      columns: { id: true },
    })
    if (!clientRow) throw new HttpError(400, 'Client not found in this tenant')

    const grandCentsQ = toCents(q.grand_total)
    const taxCentsQ = toCents(q.tax_amount)
    const now = new Date()

    // ── Down payment: invoice uang muka terpisah, boleh kumulatif ──
    if (mode.kind !== 'regular') {
      const itemsQ = await tx.select().from(quotationItems).where(eq(quotationItems.quotationId, q.id))
      if (itemsQ.length === 0) throw new HttpError(400, 'Quotation has no items')

      const dpRows = await tx.select({ grandTotal: invoices.grandTotal, status: invoices.status })
        .from(invoices)
        .where(and(eq(invoices.quotationId, q.id), eq(invoices.tenantId, tenantId),
          eq(invoices.invoiceType, 'down_payment'), isNull(invoices.deletedAt)))
      const alreadyDp = dpRows
        .filter((r) => DP_COUNTED_STATUSES.includes(r.status))
        .reduce((a, r) => a + toCents(r.grandTotal), 0n)
      const remaining = grandCentsQ - alreadyDp
      if (remaining <= 0n) throw new HttpError(400, 'Down payment sudah mencapai total quotation')

      let dpInclusive: bigint
      let dpLabel: string
      if (mode.kind === 'down_payment_percent') {
        if (!(mode.percent > 0) || mode.percent > 100) throw new HttpError(400, 'Persentase down payment harus 1–100')
        dpInclusive = divRoundHalfUp(grandCentsQ * toCents(String(mode.percent)), 10000n)
        dpLabel = `Down Payment ${mode.percent}% — ${q.quotation_number}`
      } else {
        dpInclusive = toCents(mode.amount)
        dpLabel = `Down Payment — ${q.quotation_number}`
      }
      if (dpInclusive <= 0n) throw new HttpError(400, 'Nominal down payment harus lebih besar dari 0')
      if (dpInclusive > remaining) {
        throw new HttpError(400, `Down payment melebihi sisa yang dapat diinvoice (${fromCents(remaining)})`)
      }
      // Porsi pajak di dalam nominal inklusif mengikuti tarif efektif quotation.
      const dpTax = grandCentsQ > 0n ? divRoundHalfUp(dpInclusive * taxCentsQ, grandCentsQ) : 0n
      const dpDpp = dpInclusive - dpTax
      const dpNumber = await nextDocumentNumber(tx, tenantId, 'down_payment', now)
      const [dpInv] = await tx.insert(invoices).values({
        tenantId,
        invoiceNumber: dpNumber,
        clientId: q.client_id,
        createdBy: userId,
        quotationId: q.id,
        issueDate: ymd(now),
        dueDate: ymd(now),
        status: 'draft',
        invoiceType: 'down_payment',
        subtotal: fromCents(dpDpp),
        taxRate: derivedRatePercent(dpTax, dpDpp),
        taxAmount: fromCents(dpTax),
        discountAmount: '0.00',
        grandTotal: fromCents(dpInclusive),
        notes: q.notes,
      }).returning()
      await tx.insert(invoiceItems).values({
        invoiceId: dpInv.id,
        itemName: dpLabel,
        quantity: '1.00',
        unitPrice: fromCents(dpDpp),
        amount: fromCents(dpDpp),
        taxRateSnapshot: derivedRatePercent(dpTax, dpDpp),
        taxAmount: fromCents(dpTax),
      })
      await insertDocumentMessage(tx, {
        tenantId,
        recordType: 'quotation',
        recordId: q.id,
        authorId: userId,
        kind: 'system',
        body: `Down payment invoice ${dpNumber} created (${fromCents(dpInclusive)})`,
        tracking: { field: 'Down Payment', old: fromCents(alreadyDp), new: fromCents(alreadyDp + dpInclusive) },
      })
      return dpInv
    }

    // ── Invoice final: penuh, dikurangi DP yang sudah terposting ──
    const items = await tx.select().from(quotationItems).where(eq(quotationItems.quotationId, q.id))
    if (items.length === 0) throw new HttpError(400, 'Quotation has no items')

    const catalogIds = [...new Set(items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
    const ownedCatalog = new Set<string>()
    if (catalogIds.length > 0) {
      const rows = await tx
        .select({ id: catalogItems.id })
        .from(catalogItems)
        .where(and(inArray(catalogItems.id, catalogIds), eq(catalogItems.tenantId, tenantId)))
      for (const r of rows) ownedCatalog.add(r.id)
    }

    const taxIds = [...new Set(items.map((i) => i.taxCodeId).filter(Boolean) as string[])]
    const ownedTax = new Set<string>()
    if (taxIds.length > 0) {
      const rows = await tx
        .select({ id: financeTaxCodes.id })
        .from(financeTaxCodes)
        .where(and(inArray(financeTaxCodes.id, taxIds), eq(financeTaxCodes.tenantId, tenantId)))
      for (const r of rows) ownedTax.add(r.id)
    }

    const dpRows = await tx.select({ grandTotal: invoices.grandTotal, taxAmount: invoices.taxAmount, subtotal: invoices.subtotal, status: invoices.status })
      .from(invoices)
      .where(and(eq(invoices.quotationId, q.id), eq(invoices.tenantId, tenantId),
        eq(invoices.invoiceType, 'down_payment'), isNull(invoices.deletedAt)))
    const countedDps = dpRows.filter((r) => DP_COUNTED_STATUSES.includes(r.status))
    const dpGrand = countedDps.reduce((a, r) => a + toCents(r.grandTotal), 0n)
    const dpTax = countedDps.reduce((a, r) => a + toCents(r.taxAmount), 0n)
    const dpDpp = countedDps.reduce((a, r) => a + toCents(r.subtotal), 0n)

    const lineCents = items.map((item) => lineAmountCents(item.quantity, item.unitPrice))
    const subtotalCents = sumCents(lineCents)
    const discountCents = toCents(q.discount_amount)
    const hasLineTax = items.some((i) => i.taxCodeId || toCents(i.taxAmount) > 0n)
    const taxCentsValue = hasLineTax ? sumCents(items.map((i) => toCents(i.taxAmount))) : toCents(q.tax_amount)
    const fullGrand = subtotalCents - discountCents + taxCentsValue
    if (dpGrand > fullGrand) throw new HttpError(400, 'Total down payment melebihi nilai quotation; invoice final tidak dapat dibuat')
    const netSubtotal = subtotalCents - dpDpp
    const netTax = taxCentsValue - dpTax
    const netGrand = fullGrand - dpGrand

    const dueDate = (() => {
      switch (q.payment_term) {
        case 'immediate': return ymd(now)
        case '15d': return ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 15))
        case '60d': return ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 60))
        case 'end_of_month': return ymd(new Date(now.getFullYear(), now.getMonth() + 1, 0))
        case '30d':
        default: return ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 30))
      }
    })()
    const invoiceNumber = await nextDocumentNumber(tx, tenantId, 'invoice', now)

    const [inv] = await tx
      .insert(invoices)
      .values({
        tenantId,
        invoiceNumber,
        clientId: q.client_id,
        createdBy: userId,
        quotationId: q.id,
        issueDate: ymd(now),
        dueDate,
        status: 'draft',
        subtotal: fromCents(netSubtotal),
        taxRate: derivedRatePercent(netTax, netSubtotal),
        taxAmount: fromCents(netTax),
        discountAmount: fromCents(discountCents),
        grandTotal: fromCents(netGrand),
        notes: q.notes,
      })
      .returning()

    await tx.insert(invoiceItems).values([
      ...items.map((item, i) => ({
        invoiceId: inv.id,
        catalogItemId: item.catalogItemId && ownedCatalog.has(item.catalogItemId) ? item.catalogItemId : null,
        itemName: item.itemName,
        description: item.description ?? null,
        quantity: item.quantity,
        unitPrice: quantizeMoney(item.unitPrice),
        amount: fromCents(lineCents[i]),
        taxCodeId: item.taxCodeId && ownedTax.has(item.taxCodeId) ? item.taxCodeId : null,
        taxCodeSnapshot: item.taxCodeSnapshot ?? null,
        taxRateSnapshot: item.taxRateSnapshot ?? null,
        taxAmount: item.taxAmount,
      })),
      ...(dpGrand > 0n ? [{
        invoiceId: inv.id,
        itemName: 'Down payment already invoiced',
        description: 'DOWN_PAYMENT_DEDUCTION',
        quantity: '1.00',
        unitPrice: fromCents(-dpDpp),
        amount: fromCents(-dpDpp),
        taxCodeId: null,
        taxCodeSnapshot: null,
        taxRateSnapshot: derivedRatePercent(dpTax, dpDpp),
        taxAmount: fromCents(-dpTax),
      }] : []),
    ])

    const claimed = await tx
      .update(quotations)
      .set({ status: 'converted_to_invoice', convertedInvoiceId: inv.id, updatedAt: new Date() })
      .where(and(
        eq(quotations.id, id),
        eq(quotations.tenantId, tenantId),
        inArray(quotations.status, ['accepted', 'confirmed', 'locked']),
        isNull(quotations.convertedInvoiceId),
      ))
      .returning({ id: quotations.id })
    if (claimed.length === 0) throw new HttpError(409, 'Quotation already converted to invoice')

    await insertDocumentMessage(tx, {
      tenantId,
      recordType: 'quotation',
      recordId: q.id,
      authorId: userId,
      kind: 'system',
      body: `Invoice ${invoiceNumber} created`,
      tracking: { field: 'Invoice Status', old: 'To Invoice', new: 'Invoiced' },
    })

    return inv
  })
}

const convertBatchSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(50) })

quotationRouter.post('/convert-batch', validate(convertBatchSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const body = getValidated<typeof convertBatchSchema>(c, 'json')!

  const results: Array<{ id: string; ok: boolean; invoiceId?: string; invoiceNumber?: string; error?: string; status?: number }> = []
  for (const id of [...new Set(body.ids)]) {
    try {
      const invoice = await runConversion(tenant.tenantId, user.id, id)
      await recordAudit(c, tenant.tenantId, {
        action: 'quotation.convert_to_invoice',
        module: 'crm',
        recordId: id,
        newValues: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber },
      })
      results.push({ id, ok: true, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber })
    } catch (err) {
      if (err instanceof HttpError) {
        results.push({ id, ok: false, error: err.message, status: err.status })
      } else if ((err as { code?: string })?.code === '23505') {
        results.push({ id, ok: false, error: 'Invoice number already exists', status: 409 })
      } else {
        throw err
      }
    }
  }
  return c.json({ results }, 201)
})

const convertInvoiceSchema = z.object({
  kind: z.enum(['regular', 'down_payment_percent', 'down_payment_fixed']).default('regular'),
  percent: z.number().positive().max(100).optional(),
  amount: z.union([z.number().positive(), z.string().min(1)]).optional(),
}).superRefine((val, ctx) => {
  if (val.kind === 'down_payment_percent' && val.percent == null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['percent'], message: 'percent wajib diisi untuk down payment persen' })
  }
  if (val.kind === 'down_payment_fixed' && val.amount == null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: 'amount wajib diisi untuk down payment nominal' })
  }
})

quotationRouter.post('/:id/convert-to-invoice', validate(convertInvoiceSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof convertInvoiceSchema>(c, 'json')!
  const mode: ConvertInvoiceMode = body.kind === 'down_payment_percent'
    ? { kind: 'down_payment_percent', percent: Number(body.percent) }
    : body.kind === 'down_payment_fixed'
      ? { kind: 'down_payment_fixed', amount: String(body.amount) }
      : { kind: 'regular' }

  try {
    const invoice = await runConversion(tenant.tenantId, user.id, id, mode)
    await recordAudit(c, tenant.tenantId, {
      action: mode.kind === 'regular' ? 'quotation.convert_to_invoice' : 'quotation.down_payment',
      module: 'crm',
      recordId: id,
      newValues: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, invoiceType: invoice.invoiceType, grandTotal: invoice.grandTotal },
    })
    return c.json({ invoice }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if ((err as { code?: string })?.code === '23505') {
      return c.json({ error: 'Invoice number already exists' }, 409)
    }
    throw err
  }
})

quotationRouter.post('/:id/convert-to-project', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()

  const quotation = await db.query.quotations.findFirst({
    where: and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)),
  })

  if (!quotation) return c.json({ error: 'Quotation not found' }, 404)
  if (quotation.status !== 'accepted') return c.json({ error: 'Quotation must be accepted first' }, 400)
  Object.assign(quotation, { items: await db.select().from(quotationItems).where(eq(quotationItems.quotationId, quotation.id)) })

  const now = new Date()
  const projectCode = `PRJ-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`

  const [project] = await db
    .insert(projects)
    .values({
      tenantId: tenant.tenantId,
      projectCode,
      name: quotation.title,
      description: `Proyek dari penawaran ${quotation.quotationNumber}`,
      clientId: quotation.clientId,
      projectManagerId: user.id,
      createdBy: user.id,
      startDate: new Date().toISOString().split('T')[0],
      endDate: quotation.validUntil,
      budget: quotation.grandTotal,
      status: 'planning',
    })
    .returning()

  return c.json({ project }, 201)
})

quotationRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  // FIX IDOR (P0): parent dihapus DENGAN filter tenant DULU, baru items.
  // Dulu items dihapus dengan quotationId mentah SEBELUM cek tenant — tenant
  // lain bisa mengosongkan line items quotation tenant manapun (parent balas
  // 404 tapi items sudah lenyap; terbukti live di TC-QT5).
  const [deleted] = await db
    .delete(quotations)
    .where(and(eq(quotations.id, id), eq(quotations.tenantId, tenant.tenantId)))
    .returning()

  if (!deleted) {
    return c.json({ error: 'Quotation not found' }, 404)
  }

  await db.delete(quotationItems).where(eq(quotationItems.quotationId, id))

  return c.json({ message: 'Quotation deleted' })
})

export default quotationRouter
