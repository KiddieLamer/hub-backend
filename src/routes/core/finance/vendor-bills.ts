import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, sql, isNull } from 'drizzle-orm'
import { db } from '../../../db'
import { vendorBills, vendorBillLines, vendorBillPayments, vendors, purchaseOrders, poLines, catalogItems, financeTaxCodes, tenants, paymentTerms } from '../../../db/schema'
import { toCents, fromCents, lineAmountCents, taxCents, quantizeMoney, divRoundHalfUp, parseScaled } from '../../../lib/money'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { recordAudit } from '../../../lib/audit'
import { postJournalEntry, reverseJournalEntry, findEntryBySource, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class HttpError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === '23505'
}

export const vendorBillsRouter = new Hono<{ Variables: Variables }>()
vendorBillsRouter.use('*', authMiddleware)
vendorBillsRouter.use('*', tenantMiddleware)
vendorBillsRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*') {
    const path = c.req.path
    const allowed = c.req.method === 'GET' && (path.endsWith('/vendor-bills') || path.endsWith('/vendor-bills/'))
    if (!allowed) return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
vendorBillsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

const billLineSchema = z.object({
  poLineId: z.string().uuid().nullable().optional(),
  catalogItemId: z.string().uuid().nullable().optional(),
  itemName: z.string().min(1).max(255),
  quantity: z.number().positive(),
  unitPrice: z.number().min(0),
  taxRate: z.number().min(0).max(100).optional(),
})

const createBillSchema = z.object({
  billNumber: z.string().min(1).max(100).optional(),
  vendorId: z.string().uuid(),
  poId: z.string().uuid().nullable().optional(),
  paymentTermId: z.string().uuid().nullable().optional(),
  billDate: z.string(),
  dueDate: z.string().optional(),
  reference: z.string().max(100).optional(),
  withholdingRate: z.number().min(0).max(100).optional(),
  currency: z.string().max(10).optional(),
  exchangeRate: z.number().positive().optional(),
  notes: z.string().optional(),
  items: z.array(billLineSchema).min(1),
})

function todayYmd(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function effectiveBillStatus(row: { status: string; grandTotal: string; amountPaid: string; dueDate: string }, today: string): string {
  if (row.status === 'paid' || row.status === 'cancelled' || row.status === 'draft') return row.status
  const remaining = toCents(row.grandTotal) - toCents(row.amountPaid)
  if (String(row.dueDate).slice(0, 10) < today && remaining > 0n) return 'overdue'
  return row.status
}

async function resolveDefaultPurchaseTaxRate(tx: Tx, tenantId: string): Promise<string> {
  const [tenant] = await tx.select({ defaultPurchaseTaxId: tenants.defaultPurchaseTaxId }).from(tenants)
    .where(eq(tenants.id, tenantId)).limit(1)
  if (tenant?.defaultPurchaseTaxId) {
    const [code] = await tx.select({ rate: financeTaxCodes.rate }).from(financeTaxCodes)
      .where(and(eq(financeTaxCodes.id, tenant.defaultPurchaseTaxId), eq(financeTaxCodes.tenantId, tenantId), eq(financeTaxCodes.isActive, true))).limit(1)
    if (code) return String(code.rate)
  }
  return '11.00'
}

async function resolveAccountIdByCode(tx: Tx, tenantId: string, code: string): Promise<string> {
  await ensureDefaultAccounts(tx, tenantId)
  const rows = await tx.execute(sql`
    select id from accounts where tenant_id = ${tenantId} and code = ${code} and is_active = true limit 1
  `)
  const id = (rows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
  if (!id) throw new JournalPostingError(400, `Akun ${code} tidak ditemukan/aktif`)
  return id
}

async function validateThreeWayMatch(
  tx: Tx, tenantId: string, poId: string | null | undefined,
  items: Array<{ poLineId?: string | null; catalogItemId?: string | null; quantity: number }>,
  excludeBillId?: string,
) {
  for (const item of items) {
    if (!item.poLineId) continue
    const [poLine] = await tx.select().from(poLines)
      .where(and(eq(poLines.id, item.poLineId), eq(poLines.tenantId, tenantId))).limit(1)
    if (!poLine) throw new HttpError(404, 'PO line not found')
    if (poId && poLine.poId !== poId) throw new HttpError(400, 'PO line tidak belongs to PO on this bill')
    const billedRows = await tx.execute(sql`
      select coalesce(sum(bl.quantity), 0) as qty
      from vendor_bill_lines bl
      join vendor_bills b on b.id = bl.bill_id
      where bl.tenant_id = ${tenantId} and bl.po_line_id = ${item.poLineId}
        and b.status in ('draft', 'posted', 'partially_paid', 'paid')
        ${excludeBillId ? sql`and bl.bill_id <> ${excludeBillId}` : sql``}
    `)
    const alreadyBilled = Number((billedRows as unknown as Array<Record<string, unknown>>)[0]?.qty ?? 0)
    if (alreadyBilled + item.quantity > poLine.quantityReceived) {
      throw new HttpError(400, `Qty bill melebihi yang sudah diterima GR (diterima ${poLine.quantityReceived}, sudah ditagih ${alreadyBilled})`)
    }
  }
}

async function lockBill(tx: Tx, tenantId: string, billId: string) {
  const rows = await tx.execute(sql`
    select id, status, grand_total, amount_paid, subtotal, tax_amount, withholding_amount, vendor_id, po_id, bill_number, currency, exchange_rate
    from vendor_bills
    where id = ${billId} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const bill = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!bill) throw new HttpError(404, 'Vendor bill not found')
  return bill
}

async function recomputeBillBalance(tx: Tx, tenantId: string, billId: string) {
  const rows = await tx.execute(sql`
    select coalesce(sum(amount), 0) as paid from vendor_bill_payments
    where tenant_id = ${tenantId} and bill_id = ${billId} and voided_at is null
  `)
  const paid = toCents(String((rows as unknown as Array<Record<string, unknown>>)[0]?.paid ?? '0.00'))
  const [bill] = await tx.select().from(vendorBills).where(eq(vendorBills.id, billId)).limit(1)
  if (!bill) return
  const grand = toCents(bill.grandTotal)
  const payableTarget = grand - toCents(bill.withholdingAmount)
  const status = bill.status === 'draft' || bill.status === 'cancelled'
    ? bill.status
    : paid >= payableTarget && payableTarget >= 0n ? 'paid' : paid > 0n ? 'partially_paid' : 'posted'
  await tx.update(vendorBills).set({ amountPaid: fromCents(paid), status }).where(eq(vendorBills.id, billId))
}

vendorBillsRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.execute(sql`
    select
      count(*) filter (where status in ('posted', 'partially_paid'))::int as open_count,
      coalesce(sum(grand_total - amount_paid) filter (where status in ('posted', 'partially_paid')), 0) as open_amount,
      count(*) filter (where status in ('posted', 'partially_paid') and due_date < current_date)::int as overdue_count,
      coalesce(sum(grand_total - amount_paid) filter (where status in ('posted', 'partially_paid') and due_date < current_date), 0) as overdue_amount
    from vendor_bills
    where tenant_id = ${tenant.tenantId} and deleted_at is null
  `)
  const row = (rows as unknown as Array<Record<string, unknown>>)[0] ?? {}
  return c.json({
    openCount: Number(row.open_count ?? 0),
    openAmount: String(row.open_amount ?? '0.00'),
    overdueCount: Number(row.overdue_count ?? 0),
    overdueAmount: String(row.overdue_amount ?? '0.00'),
  })
})

vendorBillsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const search = c.req.query('search')
  const statusQ = c.req.query('status')
  const vendorId = c.req.query('vendorId')
  const rows = await db.select().from(vendorBills)
    .where(and(
      eq(vendorBills.tenantId, tenant.tenantId),
      isNull(vendorBills.deletedAt),
      vendorId ? eq(vendorBills.vendorId, vendorId) : sql`true`,
      search ? sql`${vendorBills.billNumber} ilike ${`%${search}%`}` : sql`true`,
    ))
    .orderBy(desc(vendorBills.createdAt))
    .limit(200)
  const today = todayYmd()
  const mapped = rows
    .map((r) => ({ ...r, status: effectiveBillStatus(r, today) }))
    .filter((r) => !statusQ || r.status === statusQ)
  return c.json({ vendorBills: mapped, total: mapped.length })
})

vendorBillsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [bill] = await db.select().from(vendorBills)
    .where(and(eq(vendorBills.id, id), eq(vendorBills.tenantId, tenant.tenantId), isNull(vendorBills.deletedAt))).limit(1)
  if (!bill) return c.json({ error: 'Vendor bill not found' }, 404)
  const lines = await db.select().from(vendorBillLines).where(eq(vendorBillLines.billId, id))
  const payments = await db.select().from(vendorBillPayments).where(eq(vendorBillPayments.billId, id)).orderBy(desc(vendorBillPayments.createdAt))
  return c.json({ vendorBill: { ...bill, status: effectiveBillStatus(bill, todayYmd()) }, lines, payments })
})

async function buildBillLines(tx: Tx, tenantId: string, items: z.infer<typeof billLineSchema>[]) {
  const defaultRate = await resolveDefaultPurchaseTaxRate(tx, tenantId)
  const lines: Array<typeof vendorBillLines.$inferInsert> = []
  let subtotal = 0n
  let tax = 0n
  for (const item of items) {
    const amount = lineAmountCents(String(item.quantity), String(item.unitPrice))
    const rate = item.taxRate != null ? String(item.taxRate) : defaultRate
    const lineTax = taxCents(amount, rate)
    subtotal += amount
    tax += lineTax
    lines.push({
      tenantId,
      billId: '__pending__',
      poLineId: item.poLineId ?? null,
      catalogItemId: item.catalogItemId ?? null,
      itemName: item.itemName,
      quantity: quantizeMoney(String(item.quantity)),
      unitPrice: quantizeMoney(String(item.unitPrice)),
      amount: fromCents(amount),
      taxRateSnapshot: quantizeMoney(rate),
      taxAmount: fromCents(lineTax),
      accountCode: null,
    })
  }
  return { lines, subtotalCents: subtotal, taxCents: tax }
}

vendorBillsRouter.post('/', validate(createBillSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createBillSchema>(c, 'json')!
  try {
    const bill = await db.transaction(async (tx) => {
      const [vendor] = await tx.select().from(vendors)
        .where(and(eq(vendors.id, body.vendorId), eq(vendors.tenantId, tenant.tenantId))).limit(1)
      if (!vendor) throw new HttpError(404, 'Vendor not found in this tenant')
      if (body.poId) {
        const [po] = await tx.select().from(purchaseOrders)
          .where(and(eq(purchaseOrders.id, body.poId), eq(purchaseOrders.tenantId, tenant.tenantId))).limit(1)
        if (!po) throw new HttpError(404, 'Purchase order not found in this tenant')
      }
      if (body.paymentTermId) {
        const [term] = await tx.select().from(paymentTerms)
          .where(and(eq(paymentTerms.id, body.paymentTermId), eq(paymentTerms.tenantId, tenant.tenantId), eq(paymentTerms.isActive, true))).limit(1)
        if (!term) throw new HttpError(404, 'Payment term not found')
      }
      await validateThreeWayMatch(tx, tenant.tenantId, body.poId, body.items)
      const { lines, subtotalCents, taxCents: taxTotal } = await buildBillLines(tx, tenant.tenantId, body.items)
      const withholdingRate = body.withholdingRate != null ? String(body.withholdingRate) : null
      const withholdingCents = withholdingRate != null ? taxCents(subtotalCents, withholdingRate) : 0n
      const grand = subtotalCents + taxTotal
      const billNumber = body.billNumber ?? await nextDocumentNumber(tx, tenant.tenantId, 'vendor_bill')
      const dueDate = body.dueDate ?? body.billDate
      const [bill] = await tx.insert(vendorBills).values({
        tenantId: tenant.tenantId,
        billNumber,
        vendorId: body.vendorId,
        poId: body.poId ?? null,
        paymentTermId: body.paymentTermId ?? null,
        billDate: body.billDate,
        dueDate,
        reference: body.reference ?? null,
        status: 'draft',
        subtotal: fromCents(subtotalCents),
        taxAmount: fromCents(taxTotal),
        withholdingRate: withholdingRate != null ? quantizeMoney(withholdingRate) : null,
        withholdingAmount: fromCents(withholdingCents),
        grandTotal: fromCents(grand),
        amountPaid: '0.00',
        currency: body.currency ?? 'IDR',
        exchangeRate: body.exchangeRate != null ? String(body.exchangeRate) : '1.000000',
        notes: body.notes ?? null,
        createdBy: authUser.id,
      }).returning()
      await tx.insert(vendorBillLines).values(lines.map((l) => ({ ...l, billId: bill.id })))
      return bill
    })
    await recordAudit(c, tenant.tenantId, { action: 'vendor_bill.create', module: 'finance', recordId: bill.id, newValues: { billNumber: bill.billNumber, grandTotal: bill.grandTotal } })
    return c.json({ vendorBill: bill }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (isUniqueViolation(err)) return c.json({ error: 'Bill number already exists' }, 409)
    throw err
  }
})

const updateBillSchema = createBillSchema.partial()
vendorBillsRouter.patch('/:id', validate(updateBillSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updateBillSchema>(c, 'json')!
  try {
    const updated = await db.transaction(async (tx) => {
      const locked = await lockBill(tx, tenant.tenantId, id)
      if (locked.status !== 'draft') throw new HttpError(409, 'Vendor bill yang sudah diposting tidak dapat diubah')
      if (body.vendorId) {
        const [vendor] = await tx.select().from(vendors)
          .where(and(eq(vendors.id, body.vendorId), eq(vendors.tenantId, tenant.tenantId))).limit(1)
        if (!vendor) throw new HttpError(404, 'Vendor not found in this tenant')
      }
      let totals: { subtotalCents: bigint; taxCents: bigint } | null = null
      if (body.items) {
        await validateThreeWayMatch(tx, tenant.tenantId, body.poId, body.items, id)
        const built = await buildBillLines(tx, tenant.tenantId, body.items)
        totals = built
        await tx.delete(vendorBillLines).where(eq(vendorBillLines.billId, id))
        await tx.insert(vendorBillLines).values(built.lines.map((l) => ({ ...l, billId: id })))
      }
      const [bill] = await tx.update(vendorBills).set({
        ...(body.vendorId !== undefined ? { vendorId: body.vendorId } : {}),
        ...(body.poId !== undefined ? { poId: body.poId } : {}),
        ...(body.paymentTermId !== undefined ? { paymentTermId: body.paymentTermId } : {}),
        ...(body.billDate !== undefined ? { billDate: body.billDate } : {}),
        ...(body.dueDate !== undefined ? { dueDate: body.dueDate } : {}),
        ...(body.reference !== undefined ? { reference: body.reference } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...(body.withholdingRate !== undefined ? { withholdingRate: body.withholdingRate != null ? quantizeMoney(String(body.withholdingRate)) : null } : {}),
        ...(totals ? {
          subtotal: fromCents(totals.subtotalCents),
          taxAmount: fromCents(totals.taxCents),
          grandTotal: fromCents(totals.subtotalCents + totals.taxCents),
        } : {}),
        updatedAt: new Date(),
      }).where(eq(vendorBills.id, id)).returning()
      if (totals) {
        const rate = bill.withholdingRate != null ? String(bill.withholdingRate) : null
        const wh = rate != null ? taxCents(totals.subtotalCents, rate) : 0n
        await tx.update(vendorBills).set({ withholdingAmount: fromCents(wh) }).where(eq(vendorBills.id, id))
        bill.withholdingAmount = wh.toString()
      }
      return bill
    })
    return c.json({ vendorBill: updated })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

vendorBillsRouter.post('/:id/post', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  try {
    const posted = await db.transaction(async (tx) => {
      const locked = await lockBill(tx, tenant.tenantId, id)
      if (locked.status !== 'draft') throw new HttpError(409, 'Vendor bill hanya dapat diposting dari draft')
      const [bill] = await tx.select().from(vendorBills).where(eq(vendorBills.id, id)).limit(1)
      if (!bill) throw new HttpError(404, 'Vendor bill not found')
      const lines = await tx.select().from(vendorBillLines).where(eq(vendorBillLines.billId, id))
      await validateThreeWayMatch(tx, tenant.tenantId, bill.poId, lines.map((l) => ({ poLineId: l.poLineId, catalogItemId: l.catalogItemId, quantity: Number(l.quantity) })), id)

      await ensureDefaultAccounts(tx, tenant.tenantId)
      const expenseAccountId = await resolveAccountIdByCode(tx, tenant.tenantId, '6104')
      const inputTaxAccountId = await resolveAccountIdByCode(tx, tenant.tenantId, '1104')
      let inventoryCents = 0n
      let expenseCents = 0n
      for (const line of lines) {
        const amount = toCents(line.amount)
        let isStock = false
        if (line.catalogItemId) {
          const [item] = await tx.select({ isTrackInventory: catalogItems.isTrackInventory }).from(catalogItems)
            .where(eq(catalogItems.id, line.catalogItemId)).limit(1)
          isStock = Boolean(item?.isTrackInventory)
        }
        if (isStock) inventoryCents += amount
        else expenseCents += amount
      }
      const subtotal = toCents(bill.subtotal)
      const tax = toCents(bill.taxAmount)
      const withholding = toCents(bill.withholdingAmount)
      const grand = toCents(bill.grandTotal)
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: String(bill.billDate).slice(0, 10),
        sourceType: 'vendor_bill',
        sourceId: bill.id,
        sourceNumber: bill.billNumber,
        memo: `Vendor bill ${bill.billNumber}`,
        lines: [
          ...(inventoryCents > 0n ? [{ accountType: 'inventory' as const, debitCents: inventoryCents, description: `Vendor bill ${bill.billNumber} (persediaan)` }] : []),
          ...(expenseCents > 0n ? [{ accountId: expenseAccountId, debitCents: expenseCents, description: `Vendor bill ${bill.billNumber} (beban)` }] : []),
          ...(tax > 0n ? [{ accountId: inputTaxAccountId, debitCents: tax, description: `PPN masukan ${bill.billNumber}` }] : []),
          { accountType: 'payable' as const, creditCents: grand - withholding, description: `Hutang vendor ${bill.billNumber}` },
          ...(withholding > 0n ? [{ accountType: 'tax_payable' as const, creditCents: withholding, description: `Potongan pajak ${bill.billNumber}` }] : []),
        ],
      })
      void subtotal
      const [out] = await tx.update(vendorBills).set({ status: 'posted', updatedAt: new Date() }).where(eq(vendorBills.id, id)).returning()
      return out
    })
    await recordAudit(c, tenant.tenantId, { action: 'vendor_bill.post', module: 'finance', recordId: posted.id, newValues: { status: 'posted' } })
    return c.json({ vendorBill: posted })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

vendorBillsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  try {
    await db.transaction(async (tx) => {
      const locked = await lockBill(tx, tenant.tenantId, id)
      if (locked.status !== 'draft') throw new HttpError(409, 'Hanya vendor bill draft yang dapat dihapus')
      await tx.update(vendorBills).set({ deletedAt: new Date() }).where(eq(vendorBills.id, id))
    })
    return c.json({ message: 'Vendor bill deleted' })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const recordBillPaymentSchema = z.object({
  amount: z.union([z.number().finite(), z.string().min(1)]),
  paymentDate: z.string().optional(),
  paymentMethod: z.enum(['bank_transfer', 'payment_gateway', 'cheque', 'cash']).default('bank_transfer'),
  referenceNumber: z.string().max(100).optional(),
  checkNumber: z.string().max(100).optional(),
  exchangeRate: z.number().positive().optional(),
  checkDate: z.string().optional(),
  proofUrl: z.string().url().optional(),
})

vendorBillsRouter.post('/:id/payments', validate(recordBillPaymentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof recordBillPaymentSchema>(c, 'json')!
  try {
    const payment = await db.transaction(async (tx) => {
      const locked = await lockBill(tx, tenant.tenantId, id)
      if (locked.status === 'draft' || locked.status === 'cancelled') throw new HttpError(409, 'Vendor bill belum diposting')
      const amountCentsIn = toCents(String(body.amount))
      if (amountCentsIn <= 0n) throw new HttpError(400, 'Amount must be positive')
      const payableTargetCents = toCents(String(locked.grand_total)) - toCents(String(locked.withholding_amount))
      const paidCents = toCents(String(locked.amount_paid))
      const remainingCents = payableTargetCents - paidCents
      if (remainingCents <= 0n) throw new HttpError(400, 'Vendor bill sudah lunas')

      const [tenantRow] = await tx.select({ currency: tenants.currency }).from(tenants)
        .where(eq(tenants.id, tenant.tenantId)).limit(1)
      const tenantCurrency = tenantRow?.currency ?? 'IDR'
      const billCurrency = String((locked as any).currency ?? 'IDR')
      const isFx = billCurrency !== tenantCurrency
      let reliefCents = amountCentsIn
      let receivedBaseCents = amountCentsIn
      let fxDiffCents = 0n
      let fxRateUsed: string | null = null
      if (isFx) {
        const rateStr = body.exchangeRate != null ? String(body.exchangeRate) : String((locked as any).exchange_rate ?? '1')
        const payRateMicro = parseScaled(rateStr, 6)
        const invRateMicro = parseScaled(String((locked as any).exchange_rate ?? '1'), 6)
        if (payRateMicro <= 0n || invRateMicro <= 0n) throw new HttpError(400, 'Kurs tidak valid')
        receivedBaseCents = divRoundHalfUp(amountCentsIn * payRateMicro, 1000000n)
        const foreignTotalCents = divRoundHalfUp(payableTargetCents * 1000000n, invRateMicro)
        const foreignAlreadyCents = divRoundHalfUp(paidCents * 1000000n, invRateMicro)
        const foreignRemainingCents = foreignTotalCents - foreignAlreadyCents
        if (amountCentsIn > foreignRemainingCents) {
          throw new HttpError(400, `Payment exceeds remaining balance (${fromCents(foreignRemainingCents)} ${billCurrency})`)
        }
        reliefCents = foreignRemainingCents > 0n ? divRoundHalfUp(remainingCents * amountCentsIn, foreignRemainingCents) : 0n
        if (reliefCents > remainingCents) reliefCents = remainingCents
        fxDiffCents = receivedBaseCents - reliefCents
        fxRateUsed = quantizeMoney(rateStr)
      } else if (amountCentsIn > remainingCents) {
        throw new HttpError(400, 'Payment exceeds remaining balance')
      }

      const paymentNumber = await nextDocumentNumber(tx, tenant.tenantId, 'vendor_bill_payment')
      const [saved] = await tx.insert(vendorBillPayments).values({
        tenantId: tenant.tenantId,
        billId: id,
        paymentNumber,
        paidBy: authUser.id,
        amount: fromCents(reliefCents),
        cashReceivedAmount: fromCents(receivedBaseCents),
        exchangeRate: fxRateUsed,
        fxDiffAmount: fromCents(fxDiffCents),
        paymentDate: body.paymentDate ? new Date(body.paymentDate) : new Date(),
        paymentMethod: body.paymentMethod,
        referenceNumber: body.referenceNumber ?? null,
        checkNumber: body.checkNumber ?? null,
        checkDate: body.checkDate ?? null,
        proofUrl: body.proofUrl ?? null,
      }).returning()
      const bankAccountId = body.paymentMethod !== 'cash' ? await resolveAccountIdByCode(tx, tenant.tenantId, '1001') : null
      const journalLines: Parameters<typeof postJournalEntry>[3]['lines'] = [
        { accountType: 'payable' as const, debitCents: reliefCents, description: `Bayar vendor bill ${String(locked.bill_number)}` },
      ]
      if (fxDiffCents > 0n) {
        const lossAccountId = await resolveAccountIdByCode(tx, tenant.tenantId, '6107')
        journalLines.push({ accountId: lossAccountId, debitCents: fxDiffCents, description: `Kerugian selisih kurs ${paymentNumber}` })
      } else if (fxDiffCents < 0n) {
        journalLines.push({ accountType: 'revenue' as const, creditCents: -fxDiffCents, description: `Keuntungan selisih kurs ${paymentNumber}` })
      }
      journalLines.push(body.paymentMethod === 'cash'
        ? { accountType: 'cash' as const, creditCents: receivedBaseCents, description: `Bayar vendor bill ${String(locked.bill_number)}` }
        : { accountId: bankAccountId as string, creditCents: receivedBaseCents, description: `Bayar vendor bill ${String(locked.bill_number)}` })
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: (body.paymentDate ? new Date(body.paymentDate) : new Date()).toISOString().slice(0, 10),
        sourceType: 'vendor_bill_payment',
        sourceId: saved.id,
        sourceNumber: paymentNumber,
        memo: `Pembayaran vendor bill ${String(locked.bill_number)}`,
        lines: journalLines,
      })
      await recomputeBillBalance(tx, tenant.tenantId, id)
      return saved
    })
    await recordAudit(c, tenant.tenantId, { action: 'vendor_bill_payment.create', module: 'finance', recordId: payment.id, newValues: { billId: id, amount: payment.amount }, oldValues: undefined })
    return c.json({ payment }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const voidBillPaymentSchema = z.object({ reason: z.string().max(500).optional() })
vendorBillsRouter.post('/:id/payments/:paymentId/void', validate(voidBillPaymentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, paymentId } = c.req.param()
  const body = getValidated<typeof voidBillPaymentSchema>(c, 'json')!
  try {
    const payment = await db.transaction(async (tx) => {
      await lockBill(tx, tenant.tenantId, id)
      const rows = await tx.execute(sql`
        select id, voided_at from vendor_bill_payments
        where id = ${paymentId} and bill_id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const existing = (rows as unknown as Array<{ id: string; voided_at: string | null }>)[0]
      if (!existing) throw new HttpError(404, 'Payment not found')
      if (existing.voided_at) throw new HttpError(409, 'Payment already voided')
      const [updated] = await tx.update(vendorBillPayments).set({
        voidedAt: new Date(), voidedBy: authUser.id, voidReason: body.reason ?? null, updatedAt: new Date(),
      }).where(eq(vendorBillPayments.id, paymentId)).returning()
      await recomputeBillBalance(tx, tenant.tenantId, id)
      const originalEntry = await findEntryBySource(tx, tenant.tenantId, 'vendor_bill_payment', paymentId)
      if (originalEntry) {
        await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
          originalEntryId: originalEntry.id,
          sourceType: 'vendor_bill_payment_void',
          sourceId: paymentId,
          memo: `Void pembayaran vendor bill${body.reason ? ` — ${body.reason}` : ''}`,
          entryDate: new Date().toISOString().slice(0, 10),
        })
      }
      return updated
    })
    return c.json({ payment })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})
