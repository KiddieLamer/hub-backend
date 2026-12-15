import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, ilike, count, isNull, desc, sql, inArray } from 'drizzle-orm'
import { parsePagination, paginated } from '../../../lib/pagination'
import { db } from '../../../db'
import { invoices, invoiceItems, paymentsReceived, clients, catalogItems, financeTaxCodes, paymentTerms, invoiceInstallments, fiscalPositionTaxMappings, financeDepositAllocations, financeDeposits } from '../../../db/schema'
import { toCents, fromCents, lineAmountCents, taxCents, quantizeMoney, isScale2Money, sumCents, derivedRatePercent, divRoundHalfUp, parseScaled } from '../../../lib/money'
import { tenants as tenantsTable } from '../../../db/schema'
import { applyStockMovement } from '../../../lib/stock'
import { ensureDefaultAccounts } from '../../../lib/journal'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { recordAudit } from '../../../lib/audit'
import { postJournalEntry, reverseJournalEntry, findEntryBySource, JournalPostingError } from '../../../lib/journal'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Error berstatus HTTP yang dilempar dari dalam transaksi untuk rollback + pemetaan respons. */
class HttpError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === '23505'
}

/**
 * Kunci baris invoice sebagai statement pertama dalam transaksi payment/void.
 * Predikat lengkap: id + tenant + belum terhapus. Tidak ditemukan dalam
 * predikat ini (lintas-tenant/terhapus/tidak ada) → 404 yang sama.
 */
async function lockInvoice(tx: Tx, tenantId: string, invoiceId: string) {
  const rows = await tx.execute(sql`
    select id, grand_total, amount_paid, status, subtotal, discount_amount, tax_amount, issue_date, client_id, invoice_number, credited_amount, cash_discount_pct, cash_discount_days, currency, invoice_type, due_date, exchange_rate, quotation_id
    from invoices
    where id = ${invoiceId} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const row = (rows as unknown as Array<Record<string, unknown>>)[0]
  if (!row) throw new HttpError(404, 'Invoice not found')
  return row as {
    id: string; grand_total: string; amount_paid: string; status: string;
    subtotal: string; discount_amount: string; tax_amount: string;
    issue_date: string; client_id: string; invoice_number: string;
    credited_amount: string; cash_discount_pct: string | null; cash_discount_days: number | null; currency: string; invoice_type: string; due_date: string; exchange_rate: string; quotation_id: string | null
  }
}

/**
 * Hitung ulang amount_paid dari ledger pembayaran aktif (non-void) dan derivasikan
 * status — semua numerik di SQL, tanpa float aplikasi.
 */
async function allocateInstallments(tx: Tx, tenantId: string, invoiceId: string, cents: bigint) {
  if (cents <= 0n) return
  const rows = await tx.select().from(invoiceInstallments)
    .where(and(eq(invoiceInstallments.invoiceId, invoiceId), eq(invoiceInstallments.tenantId, tenantId)))
    .orderBy(invoiceInstallments.dueDate)
  let remaining = cents
  for (const inst of rows) {
    if (remaining <= 0n) break
    const owed = toCents(inst.amount) - toCents(inst.paidAmount)
    if (owed <= 0n) continue
    const applied = owed < remaining ? owed : remaining
    await tx.update(invoiceInstallments)
      .set({ paidAmount: fromCents(toCents(inst.paidAmount) + applied) })
      .where(eq(invoiceInstallments.id, inst.id))
    remaining -= applied
  }
}

async function deallocateInstallments(tx: Tx, tenantId: string, invoiceId: string, cents: bigint) {
  if (cents <= 0n) return
  const rows = await tx.select().from(invoiceInstallments)
    .where(and(eq(invoiceInstallments.invoiceId, invoiceId), eq(invoiceInstallments.tenantId, tenantId)))
    .orderBy(desc(invoiceInstallments.dueDate))
  let remaining = cents
  for (const inst of rows) {
    if (remaining <= 0n) break
    const paid = toCents(inst.paidAmount)
    if (paid <= 0n) continue
    const removed = paid < remaining ? paid : remaining
    await tx.update(invoiceInstallments)
      .set({ paidAmount: fromCents(paid - removed) })
      .where(eq(invoiceInstallments.id, inst.id))
    remaining -= removed
  }
}

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd.slice(0, 10)}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Diskon tunai bila pembayaran dalam jendela diskon invoice dan melunasi sisa. */
function computeCashDiscountCents(
  invoice: { grand_total: string; credited_amount: string; cash_discount_pct: string | null; cash_discount_days: number | null; issue_date: string },
  paidEffectiveCents: bigint,
  paymentCents: bigint,
  payYmd: string,
): bigint {
  if (!invoice.cash_discount_pct || invoice.cash_discount_days == null) return 0n
  const deadline = addDaysYmd(String(invoice.issue_date), Number(invoice.cash_discount_days))
  if (payYmd > deadline) return 0n
  const remaining = toCents(invoice.grand_total) - toCents(invoice.credited_amount ?? '0.00') - paidEffectiveCents
  if (remaining <= 0n) return 0n
  const pctScaled = toCents(invoice.cash_discount_pct)
  const required = divRoundHalfUp(remaining * (10000n - pctScaled), 10000n)
  return paymentCents >= required ? remaining - paymentCents : 0n
}

async function paidEffectiveCents(tx: Tx, tenantId: string, invoiceId: string): Promise<bigint> {
  const rows = await tx.execute(sql`
    select coalesce(sum(amount + discount_amount), 0) as total from payments_received
    where invoice_id = ${invoiceId} and tenant_id = ${tenantId} and voided_at is null
  `)
  return toCents(String((rows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
}

async function recomputeInvoiceBalance(tx: Tx, tenantId: string, invoiceId: string) {
  const rows = await tx.execute(sql`
    with s as (
      select coalesce(sum(amount), 0)::numeric as total,
             coalesce(sum(amount + discount_amount), 0)::numeric as effective_total
      from payments_received
      where invoice_id = ${invoiceId} and voided_at is null
    )
    update invoices i
    set amount_paid = s.total,
        status = case
          when i.credited_amount >= i.grand_total and i.grand_total > 0 then 'credited'
          when s.effective_total >= (i.grand_total - i.credited_amount) then 'paid'
          when s.effective_total > 0 then 'partially_paid'
          when i.status = 'draft' then 'draft'
          else 'sent'
        end,
        updated_at = now()
    from s
    where i.id = ${invoiceId} and i.tenant_id = ${tenantId} and i.deleted_at is null
    returning i.amount_paid, i.status
  `)
  return (rows as unknown as Array<Record<string, unknown>>)[0]
}

/**
 * Status efektif saat baca (P1): invoice yang belum lunas dan lewat jatuh tempo
 * tampil sebagai 'overdue' tanpa mengubah status tersimpan — status tersimpan
 * tetap sumber untuk transisi manual dan jalur pembayaran.
 */
function effectiveInvoiceStatus(
  row: { status: string; grandTotal: string; amountPaid: string; dueDate: string; creditedAmount?: string },
  today: string,
): string {
  if (row.status === 'paid' || row.status === 'cancelled' || row.status === 'credited') return row.status
  const due = String(row.dueDate).slice(0, 10)
  const remaining = toCents(row.grandTotal) - toCents(row.creditedAmount ?? '0.00') - toCents(row.amountPaid)
  if (due && due < today && remaining > 0n) return 'overdue'
  return row.status
}

function todayYmd(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const invoicesRouter = new Hono<{ Variables: Variables }>()
invoicesRouter.use('*', authMiddleware)
invoicesRouter.use('*', tenantMiddleware)
// Platform scope ('*'): hanya read agregat yang diizinkan (handler mengembalikan kosong aman);
// selain itu tolak 400, bukan 500 dari filter uuid '*'.
invoicesRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*') {
    const path = c.req.path
    const allowed = c.req.method === 'GET' && (path.endsWith('/invoices') || path.endsWith('/invoices/') || path.endsWith('/stats') || path.endsWith('/payments/all') || path.endsWith('/tax-recap'))
    if (!allowed) return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
invoicesRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

const createInvoiceSchema = z.object({
  // Opsional: bila kosong, nomor dialokasikan sequence per tenant (lib/document-sequences).
  invoiceNumber: z.string().min(1).max(100).optional(),
  clientId: z.string().uuid(),
  issueDate: z.string(),
  dueDate: z.string(),
  taxRate: z.number().min(0).max(100).default(11),
  discountAmount: z.number().min(0).default(0),
  notes: z.string().optional(),
  paymentTermId: z.string().uuid().nullable().optional(),
  currency: z.string().max(10).optional(),
  exchangeRate: z.number().positive().optional(),
  items: z.array(z.object({
    catalogItemId: z.string().uuid().nullable().optional(),
    taxCodeId: z.string().uuid().nullable().optional(),
    itemName: z.string().min(1).max(255),
    description: z.string().optional(),
    quantity: z.number().min(0),
    unitPrice: z.number().min(0),
  })).min(1),
})

const recordPaymentSchema = z.object({
  // Nomor pembayaran dialokasikan sequence per tenant di server; field lama
  // dari klien (bila masih dikirim) diabaikan zod.
  amount: z.union([z.number().finite(), z.string().min(1)]),
  paymentDate: z.string().optional(),
  paymentMethod: z.enum(['bank_transfer', 'payment_gateway', 'cheque', 'cash']).default('bank_transfer'),
  referenceNumber: z.string().max(100).optional(),
  proofUrl: z.string().url().optional(),
  exchangeRate: z.number().positive().optional(),
})

type TaxCodeRow = { id: string; code: string; name: string; type: string; rate: string; cashBasis?: boolean }

/**
 * Resolve tax code per line: wajib milik tenant yang sama dan aktif.
 * Mengembalikan map id → baris master; melempar HttpError(400) bila tidak sah.
 */
async function resolveTaxCodes(
  tx: Tx,
  tenantId: string,
  ids: Array<string | null | undefined>,
): Promise<Map<string, TaxCodeRow>> {
  const clean = [...new Set(ids.filter(Boolean) as string[])]
  const map = new Map<string, TaxCodeRow>()
  if (clean.length === 0) return map
  const rows = await tx
    .select({ id: financeTaxCodes.id, code: financeTaxCodes.code, name: financeTaxCodes.name, type: financeTaxCodes.type, rate: financeTaxCodes.rate, isActive: financeTaxCodes.isActive, cashBasis: financeTaxCodes.cashBasis })
    .from(financeTaxCodes)
    .where(and(inArray(financeTaxCodes.id, clean), eq(financeTaxCodes.tenantId, tenantId)))
  for (const r of rows) {
    if (!r.isActive) throw new HttpError(400, 'Tax code is inactive')
    map.set(r.id, r)
  }
  if (map.size !== clean.length) throw new HttpError(400, 'Tax code not found in this tenant')
  return map
}

const voidPaymentSchema = z.object({
  // Alasan void wajib: setiap void harus dapat ditelusuri alasannya.
  reason: z.string().trim().min(1, 'Alasan void wajib diisi').max(1000),
})

// List invoices
invoicesRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status, clientId } = c.req.query()
  const { page, limit, offset } = parsePagination(c)

  if (tenant.tenantId === '*') return c.json(paginated('invoices', [], 0, { page, limit, offset }))

  const conditions: SQL[] = [eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt)]

  if (search) conditions.push(ilike(invoices.invoiceNumber, `%${search}%`))
  if (clientId) conditions.push(eq(invoices.clientId, clientId))
  const where = and(...conditions)
  const today = todayYmd()
  const withEffective = (rows: Array<Record<string, unknown>>) =>
    rows.map((r) => ({ ...r, status: effectiveInvoiceStatus(r as { status: string; grandTotal: string; amountPaid: string; dueDate: string }, today) }))

  if (status) {
    // Status efektif (termasuk overdue turunan) tidak dapat difilter di SQL atas
    // kolom tersimpan — saring di aplikasi setelah filter lain, lalu paginasi manual.
    const all = await db.query.invoices.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.createdAt)],
    })
    const filtered = withEffective(all as unknown as Array<Record<string, unknown>>).filter((r) => r.status === status)
    return c.json(paginated('invoices', filtered.slice(offset, offset + limit), filtered.length, { page, limit, offset }))
  }

  const [data, totalRows] = await Promise.all([
    db.query.invoices.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.createdAt)],
      limit,
      offset,
    }),
    db.select({ total: count() }).from(invoices).where(where),
  ])

  return c.json(paginated('invoices', withEffective(data as unknown as Array<Record<string, unknown>>), totalRows[0]?.total ?? 0, { page, limit, offset }))
})

// Invoice stats
const ZERO_INVOICE_STATS = {
  total: 0, draft: 0, sent: 0, partiallyPaid: 0, paid: 0, overdue: 0, cancelled: 0,
  totalRevenue: 0, totalPaid: 0,
}

invoicesRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')

  if (tenant.tenantId === '*') return c.json({ stats: ZERO_INVOICE_STATS })

  const allRows = await db.query.invoices.findMany({
    where: and(eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt)),
    columns: { status: true, grandTotal: true, amountPaid: true, dueDate: true },
  })
  const today = todayYmd()
  const all = allRows.map((i) => ({ ...i, status: effectiveInvoiceStatus(i, today) }))

  const stats = {
    total: all.length,
    draft: all.filter((i) => i.status === 'draft').length,
    sent: all.filter((i) => i.status === 'sent').length,
    partiallyPaid: all.filter((i) => i.status === 'partially_paid').length,
    paid: all.filter((i) => i.status === 'paid').length,
    overdue: all.filter((i) => i.status === 'overdue').length,
    cancelled: all.filter((i) => i.status === 'cancelled').length,
    // F-FIN-6: invoice cancelled bukan pendapatan — keluarkan dari revenue/paid.
    totalRevenue: Number(fromCents(sumCents(all.filter((i) => i.status !== 'cancelled').map((i) => toCents(i.grandTotal))))),
    totalPaid: Number(fromCents(sumCents(all.filter((i) => i.status !== 'cancelled').map((i) => toCents(i.amountPaid))))),
  }

  return c.json({ stats })
})

// Get invoice detail
// Daftar SELURUH payment tenant (untuk mutasi kas / rekonsiliasi di window
// Finance). Wajib terdaftar sebelum /:id.
invoicesRouter.get('/payments/all', async (c) => {
  const tenant = c.get('tenant')
  if (tenant.tenantId === '*') return c.json({ payments: [], total: 0 })
  const rows = await db
    .select({
      id: paymentsReceived.id,
      invoiceId: paymentsReceived.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      amount: paymentsReceived.amount,
      paymentDate: paymentsReceived.paymentDate,
      paymentMethod: paymentsReceived.paymentMethod,
    })
    .from(paymentsReceived)
    .innerJoin(invoices, eq(invoices.id, paymentsReceived.invoiceId))
    .where(and(eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt), isNull(paymentsReceived.voidedAt)))
    .orderBy(desc(paymentsReceived.paymentDate))
  return c.json({ payments: rows, total: rows.length })
})

// Rekap pajak per tenant per periode (P1): agregasi server dari snapshot pajak per line.
// Baris legacy (invoice sebelum P1: tax_amount line = 0 tetapi taxAmount header > 0)
// direkap sebagai grup tarif header agar tidak hilang dari laporan.
invoicesRouter.get('/tax-recap', async (c) => {
  const tenant = c.get('tenant')
  const rawPeriod = c.req.query('period') ?? ''
  const now = new Date()
  const period = rawPeriod === 'all'
    ? 'all'
    : /^\d{4}-\d{2}$/.test(rawPeriod)
      ? rawPeriod
      : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  if (rawPeriod !== '' && rawPeriod !== 'all' && !/^\d{4}-\d{2}$/.test(rawPeriod)) {
    return c.json({ error: 'Parameter period harus YYYY-MM atau all' }, 400)
  }

  if (tenant.tenantId === '*') {
    return c.json({ period, rows: [], totals: { dpp: '0.00', taxAmount: '0.00' } })
  }

  const periodCond = period === 'all' ? sql`true` : sql`to_char(i.issue_date, 'YYYY-MM') = ${period}`
  const result = await db.execute(sql`
    with grouped as (
      select
        ii.tax_code_id as tax_code_id,
        coalesce(ii.tax_code_snapshot, '') as code,
        coalesce(t.name, case when ii.tax_code_id is null then 'Tarif header (legacy)' else '' end) as name,
        coalesce(t.type, '') as type,
        ii.tax_rate_snapshot as rate,
        sum(ii.amount) as dpp,
        sum(ii.tax_amount) as tax_amount,
        count(distinct i.id) as invoice_count
      from invoice_items ii
      join invoices i on i.id = ii.invoice_id
      left join finance_tax_codes t on t.id = ii.tax_code_id
      where i.tenant_id = ${tenant.tenantId}
        and i.deleted_at is null
        and i.status not in ('draft', 'cancelled')
        and ii.tax_amount > 0
        and ${periodCond}
      group by ii.tax_code_id, ii.tax_code_snapshot, ii.tax_rate_snapshot, t.name, t.type
      union all
      select
        null::uuid as tax_code_id,
        '' as code,
        'Tarif header (legacy)' as name,
        '' as type,
        i.tax_rate as rate,
        sum(i.subtotal) as dpp,
        sum(i.tax_amount) as tax_amount,
        count(*) as invoice_count
      from invoices i
      where i.tenant_id = ${tenant.tenantId}
        and i.deleted_at is null
        and i.status not in ('draft', 'cancelled')
        and i.tax_amount > 0
        and not exists (select 1 from invoice_items ii where ii.invoice_id = i.id and ii.tax_amount > 0)
        and ${periodCond}
      group by i.tax_rate
    )
    select
      tax_code_id, code, name, type, rate, dpp, tax_amount, invoice_count,
      coalesce(sum(dpp) over (), 0) as total_dpp,
      coalesce(sum(tax_amount) over (), 0) as total_tax
    from grouped
    order by tax_amount desc
  `)
  const rows = (result as unknown as Array<Record<string, unknown>>).map((r) => ({
    taxCodeId: (r.tax_code_id as string | null) ?? null,
    code: String(r.code ?? ''),
    name: String(r.name ?? ''),
    type: String(r.type ?? ''),
    rate: r.rate === null || r.rate === undefined ? null : String(r.rate),
    dpp: String(r.dpp ?? '0.00'),
    taxAmount: String(r.tax_amount ?? '0.00'),
    invoiceCount: Number(r.invoice_count ?? 0),
  }))
  const first = (result as unknown as Array<Record<string, unknown>>)[0]
  return c.json({
    period,
    rows,
    totals: {
      dpp: String(first?.total_dpp ?? '0.00'),
      taxAmount: String(first?.total_tax ?? '0.00'),
    },
  })
})

invoicesRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const invoice = await db.query.invoices.findFirst({
    where: and(eq(invoices.id, id), eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt)),
  })

  if (!invoice) return c.json({ error: 'Invoice not found' }, 404)

  const items = await db.query.invoiceItems.findMany({
    where: eq(invoiceItems.invoiceId, id),
  })

  const payments = await db.query.paymentsReceived.findMany({
    where: and(eq(paymentsReceived.invoiceId, id), isNull(paymentsReceived.voidedAt)),
    orderBy: (fields, { desc }) => [desc(fields.paymentDate)],
  })

  return c.json({ invoice: { ...invoice, status: effectiveInvoiceStatus(invoice, todayYmd()), items, payments } })
})

// Create invoice
invoicesRouter.post('/', validate(createInvoiceSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createInvoiceSchema>(c, 'json')!

  // F-FIN-7: clientId wajib milik tenant yang sama (cegah referensi lintas tenant).
  const clientRow = await db.query.clients.findFirst({
    where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
  })
  if (!clientRow) return c.json({ error: 'Client not found in this tenant' }, 400)

  try {
    const invoice = await db.transaction(async (tx) => {
      // catalogItemId yang diberikan wajib milik tenant yang sama.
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

      // Tax code per line (P1): resolve + validasi kepemilikan tenant & status aktif.
      const taxCodes = await resolveTaxCodes(tx, tenant.tenantId, body.items.map((i) => i.taxCodeId))

      // Fiscal position pelanggan: petakan tax code masuk ke code keluar.
      const fiscalMap = new Map<string, TaxCodeRow>()
      {
        const [clientRow] = await tx.select({ fiscalPositionId: clients.fiscalPositionId }).from(clients)
          .where(and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId))).limit(1)
        if (clientRow?.fiscalPositionId) {
          const mappings = await tx.select().from(fiscalPositionTaxMappings)
            .where(eq(fiscalPositionTaxMappings.positionId, clientRow.fiscalPositionId))
          if (mappings.length > 0) {
            const outCodes = await resolveTaxCodes(tx, tenant.tenantId, mappings.map((m) => m.taxCodeOutId))
            for (const m of mappings) {
              const out = outCodes.get(m.taxCodeOutId)
              if (out) fiscalMap.set(m.taxCodeInId, out)
            }
          }
        }
      }

      // Total dihitung dalam cents (BigInt, tanpa float): line terkuantisasi → subtotal →
      // pajak per line (tarif snapshot tax code bila ada, selain itu tarif header) → grand total.
      const headerRate = String(body.taxRate ?? 11)
      const lineCents = body.items.map((item) => lineAmountCents(String(item.quantity), String(item.unitPrice)))
      const lineTaxCents = body.items.map((item, i) => {
        const code0 = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
        const code = code0 ? (fiscalMap.get(code0.id) ?? code0) : undefined
        return taxCents(lineCents[i], code ? code.rate : headerRate)
      })
      const subtotalCents = sumCents(lineCents)
      const taxCentsValue = sumCents(lineTaxCents)
      const discountCents = toCents(String(body.discountAmount ?? 0))
      const grandCents = subtotalCents + taxCentsValue - discountCents

      // Nomor dari sequence per tenant bila klien tidak mengirim nomor manual.
      let termRow: typeof paymentTerms.$inferSelect | null = null
      if (body.paymentTermId) {
        const [term] = await tx.select().from(paymentTerms)
          .where(and(eq(paymentTerms.id, body.paymentTermId), eq(paymentTerms.tenantId, tenant.tenantId), eq(paymentTerms.isActive, true))).limit(1)
        if (!term) throw new HttpError(404, 'Payment term not found')
        termRow = term
      }
      const effectiveDueDate = termRow
        ? addDaysYmd(body.issueDate, Math.max(...(termRow.lines as Array<{ days: number }>).map((l) => l.days), 0))
        : body.dueDate

      const invoiceNumber = body.invoiceNumber ?? await nextDocumentNumber(tx, tenant.tenantId, 'invoice')

      const [inv] = await tx.insert(invoices).values({
        tenantId: tenant.tenantId,
        invoiceNumber,
        clientId: body.clientId,
        createdBy: authUser.id,
        issueDate: body.issueDate,
        dueDate: effectiveDueDate,
        status: 'draft',
        paymentTermId: termRow?.id ?? null,
        cashDiscountPct: termRow?.cashDiscountPct != null ? String(termRow.cashDiscountPct) : null,
        cashDiscountDays: termRow?.cashDiscountDays ?? null,
        currency: body.currency ?? 'IDR',
        exchangeRate: body.exchangeRate != null ? String(body.exchangeRate) : '1.000000',
        subtotal: fromCents(subtotalCents),
        taxRate: subtotalCents === 0n ? quantizeMoney(headerRate) : derivedRatePercent(taxCentsValue, subtotalCents),
        taxAmount: fromCents(taxCentsValue),
        discountAmount: fromCents(discountCents),
        grandTotal: fromCents(grandCents),
        notes: body.notes ?? null,
      }).returning()

      await tx.insert(invoiceItems).values(
        body.items.map((item, i) => {
          const code0 = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
        const code = code0 ? (fiscalMap.get(code0.id) ?? code0) : undefined
          return {
            invoiceId: inv.id,
            catalogItemId: item.catalogItemId || null,
            itemName: item.itemName,
            description: item.description ?? null,
            quantity: String(item.quantity),
            unitPrice: quantizeMoney(String(item.unitPrice)),
            amount: fromCents(lineCents[i]),
            taxCodeId: code ? code.id : null,
            taxCodeSnapshot: code ? code.code : null,
            taxRateSnapshot: quantizeMoney(code ? code.rate : headerRate),
            taxAmount: fromCents(lineTaxCents[i]),
          }
        }),
      )

      if (termRow) {
        const termLines = termRow.lines as Array<{ percent: number; days: number }>
        let allocated = 0n
        const instRows = termLines.map((tl, idx) => {
          const isLast = idx === termLines.length - 1
          const amt = isLast ? grandCents - allocated : divRoundHalfUp(grandCents * toCents(String(tl.percent)), 10000n)
          allocated += amt
          return {
            tenantId: tenant.tenantId,
            invoiceId: inv.id,
            dueDate: addDaysYmd(body.issueDate, tl.days),
            amount: fromCents(amt),
            paidAmount: '0.00',
          }
        })
        if (instRows.length > 0) await tx.insert(invoiceInstallments).values(instRows)
      }

      return inv
    })
    await recordAudit(c, tenant.tenantId, {
      action: 'invoice.create',
      module: 'finance',
      recordId: invoice.id,
      newValues: { invoiceNumber: invoice.invoiceNumber, clientId: invoice.clientId, grandTotal: invoice.grandTotal, status: invoice.status },
    })
    return c.json({ invoice }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    // F-FIN-2: duplikat invoiceNumber dalam tenant yang sama → 409, bukan 500 raw.
    if (isUniqueViolation(err)) return c.json({ error: 'Invoice number already exists' }, 409)
    throw err
  }
})

// Update invoice
invoicesRouter.patch('/:id', validate(createInvoiceSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof createInvoiceSchema>(c, 'json')!

  const existing = await db.query.invoices.findFirst({
    where: and(eq(invoices.id, id), eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt)),
  })
  if (!existing) return c.json({ error: 'Invoice not found' }, 404)

  // Penguncian pasca-terbit: cancelled read-only total; setelah draft hanya notes yang boleh berubah.
  if (existing.status === 'cancelled') {
    return c.json({ error: 'Invoice cancelled is read-only' }, 409)
  }
  const financialKeys = ['clientId', 'invoiceNumber', 'issueDate', 'dueDate', 'taxRate', 'discountAmount', 'items'] as const
  if (existing.status !== 'draft' && financialKeys.some((k) => body[k] !== undefined)) {
    return c.json({ error: 'Invoice sudah terbit; hanya notes yang dapat diubah' }, 409)
  }

  if (body.clientId !== undefined) {
    const clientRow = await db.query.clients.findFirst({
      where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
    })
    if (!clientRow) return c.json({ error: 'Client not found in this tenant' }, 400)
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const { items } = body

      if (items?.length) {
        const providedCatalogIds = [...new Set(items.map((i) => i.catalogItemId).filter(Boolean) as string[])]
        if (providedCatalogIds.length > 0) {
          const owned = await tx
            .select({ id: catalogItems.id })
            .from(catalogItems)
            .where(and(inArray(catalogItems.id, providedCatalogIds), eq(catalogItems.tenantId, tenant.tenantId)))
          if (owned.length !== providedCatalogIds.length) {
            throw new HttpError(400, 'Catalog item not found in this tenant')
          }
        }
      }

      // Pajak per line (P1): line berkode memakai snapshot-nya; line tanpa kode memakai tarif header.
      const nextTaxRate = body.taxRate !== undefined ? String(body.taxRate) : existing.taxRate
      const taxCodes = items?.length ? await resolveTaxCodes(tx, tenant.tenantId, items.map((i) => i.taxCodeId)) : new Map<string, TaxCodeRow>()

      const fiscalMap = new Map<string, TaxCodeRow>()
      {
        const [clientRow] = await tx.select({ fiscalPositionId: clients.fiscalPositionId }).from(clients)
          .where(and(eq(clients.id, existing.clientId), eq(clients.tenantId, tenant.tenantId))).limit(1)
        if (clientRow?.fiscalPositionId) {
          const mappings = await tx.select().from(fiscalPositionTaxMappings)
            .where(eq(fiscalPositionTaxMappings.positionId, clientRow.fiscalPositionId))
          if (mappings.length > 0) {
            const outCodes = await resolveTaxCodes(tx, tenant.tenantId, mappings.map((m) => m.taxCodeOutId))
            for (const m of mappings) {
              const out = outCodes.get(m.taxCodeOutId)
              if (out) fiscalMap.set(m.taxCodeInId, out)
            }
          }
        }
      }

      let subtotalCents: bigint
      let taxCentsValue: bigint
      let lineCents: bigint[] | null = null
      let lineTaxCents: bigint[] | null = null
      if (items) {
        lineCents = items.map((item) => lineAmountCents(String(item.quantity), String(item.unitPrice)))
        lineTaxCents = items.map((item, i) => {
          const code0 = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
        const code = code0 ? (fiscalMap.get(code0.id) ?? code0) : undefined
          return taxCents(lineCents![i], code ? code.rate : nextTaxRate)
        })
        subtotalCents = sumCents(lineCents)
        taxCentsValue = sumCents(lineTaxCents)
      } else {
        // Tanpa penggantian items: subtotal dari amount tersimpan; pajak line berkode
        // dipertahankan dari snapshot, line legacy dihitung ulang dari tarif header efektif.
        const stored = await tx
          .select({ amount: invoiceItems.amount, taxCodeId: invoiceItems.taxCodeId, taxAmount: invoiceItems.taxAmount })
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, id))
        subtotalCents = sumCents(stored.map((s) => toCents(s.amount)))
        taxCentsValue = sumCents(stored.map((s) => (s.taxCodeId ? toCents(s.taxAmount) : taxCents(toCents(s.amount), nextTaxRate))))
      }
      const nextDiscountCents = body.discountAmount !== undefined ? toCents(String(body.discountAmount)) : toCents(existing.discountAmount)
      const grandCents = subtotalCents + taxCentsValue - nextDiscountCents

      const [row] = await tx
        .update(invoices)
        .set({
          ...(body.clientId !== undefined ? { clientId: body.clientId } : {}),
          ...(body.invoiceNumber !== undefined ? { invoiceNumber: body.invoiceNumber } : {}),
          ...(body.issueDate !== undefined ? { issueDate: body.issueDate } : {}),
          ...(body.dueDate !== undefined ? { dueDate: body.dueDate } : {}),
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
          taxRate: subtotalCents === 0n ? quantizeMoney(nextTaxRate) : derivedRatePercent(taxCentsValue, subtotalCents),
          taxAmount: fromCents(taxCentsValue),
          discountAmount: fromCents(nextDiscountCents),
          subtotal: fromCents(subtotalCents),
          grandTotal: fromCents(grandCents),
          updatedAt: new Date(),
        })
        .where(and(eq(invoices.id, id), eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt)))
        .returning()

      if (items && lineCents && lineTaxCents) {
        await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, id))
        if (items.length > 0) {
          await tx.insert(invoiceItems).values(
            items.map((item, i) => {
              const code0 = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
        const code = code0 ? (fiscalMap.get(code0.id) ?? code0) : undefined
              return {
                invoiceId: id,
                catalogItemId: item.catalogItemId || null,
                itemName: item.itemName,
                description: item.description ?? null,
                quantity: String(item.quantity),
                unitPrice: quantizeMoney(String(item.unitPrice)),
                amount: fromCents(lineCents[i]),
                taxCodeId: code ? code.id : null,
                taxCodeSnapshot: code ? code.code : null,
                taxRateSnapshot: quantizeMoney(code ? code.rate : nextTaxRate),
                taxAmount: fromCents(lineTaxCents[i]),
              }
            }),
          )
        }
      }

      return row
    })
    await recordAudit(c, tenant.tenantId, {
      action: 'invoice.update',
      module: 'finance',
      recordId: updated.id,
      oldValues: { grandTotal: existing.grandTotal, status: existing.status },
      newValues: { grandTotal: updated.grandTotal, status: updated.status },
    })
    return c.json({ invoice: updated })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (isUniqueViolation(err)) return c.json({ error: 'Invoice number already exists' }, 409)
    throw err
  }
})

// Record payment
const creditNoteSchema = z.object({
  reason: z.string().max(500).optional(),
  lines: z.array(z.object({
    itemId: z.string().uuid(),
    quantity: z.number().positive(),
  })).min(1).optional(),
})

/**
 * Credit note (ala Odoo Refund): dokumen reversal atas invoice yang
 * sudah terbit — prorata per baris, stok tracked kembali, piutang
 * berkurang sebesar kredit. Sekali parsial bisa berulang sampai lunas.
 */
invoicesRouter.post('/:id/credit-note', validate(creditNoteSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof creditNoteSchema>(c, 'json')!
  try {
    const creditNote = await db.transaction(async (tx) => {
      const locked = await lockInvoice(tx, tenant.tenantId, id)
      if ((locked as any).invoice_type === 'down_payment') {
        throw new HttpError(400, 'Invoice down payment tidak dapat dibuat credit note; batalkan DP sebelum terbit bila salah')
      }
      if ((locked as any).invoice_type && (locked as any).invoice_type !== 'invoice') {
        throw new HttpError(400, 'Credit note hanya dapat dibuat dari invoice pelanggan')
      }
      if (locked.status === 'draft' || locked.status === 'cancelled' || locked.status === 'credited') {
        throw new HttpError(409, `Invoice berstatus ${locked.status} tidak dapat dikredit`)
      }
      const items = await tx.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, id))
      if (items.length === 0) throw new HttpError(400, 'Invoice tidak memiliki baris')

      const priorCNs = await tx.select({ id: invoices.id, discountAmount: invoices.discountAmount }).from(invoices)
        .where(and(eq(invoices.reversalOfId, id), eq(invoices.invoiceType, 'credit_note'), isNull(invoices.deletedAt)))
      const creditedQtyByItem = new Map<string, bigint>()
      const creditedNetByItem = new Map<string, bigint>()
      if (priorCNs.length > 0) {
        const cnItems = await tx.select().from(invoiceItems)
          .where(sql`${invoiceItems.invoiceId} in ${priorCNs.map((x) => x.id)}`)
        for (const ci of cnItems) {
          if (!ci.originalItemId) continue
          creditedQtyByItem.set(ci.originalItemId, (creditedQtyByItem.get(ci.originalItemId) ?? 0n) + toCents(String(ci.quantity)))
          creditedNetByItem.set(ci.originalItemId, (creditedNetByItem.get(ci.originalItemId) ?? 0n) + toCents(String(ci.amount).replace('-', '')))
        }
      }
      const priorCreditDiscount = priorCNs.reduce((a, x) => a + toCents(String(x.discountAmount).replace('-', '')), 0n)
      const priorCreditSubtotal = [...creditedNetByItem.values()].reduce((a, b) => a + b, 0n)

      const creditableItems = items.filter((it) => it.description !== 'DOWN_PAYMENT_DEDUCTION')
      const requested = body.lines
        ? body.lines.map((l) => ({ itemId: l.itemId, quantityHundredths: toCents(String(l.quantity)) }))
        : creditableItems.map((it) => ({
            itemId: it.id,
            quantityHundredths: toCents(String(it.quantity)) - (creditedQtyByItem.get(it.id) ?? 0n),
          })).filter((r) => r.quantityHundredths > 0n)
      if (requested.length === 0) throw new HttpError(400, 'Tidak ada sisa baris yang dapat dikredit')

      type CreditLine = { item: typeof items[number]; qtyHundredths: bigint; netCents: bigint; taxCents: bigint }
      const creditLines: CreditLine[] = []
      let creditSubtotal = 0n
      let creditTax = 0n
      for (const req of requested) {
        const item = items.find((i) => i.id === req.itemId)
        if (!item) throw new HttpError(404, 'Invoice item not found')
        if (item.description === 'DOWN_PAYMENT_DEDUCTION') throw new HttpError(400, 'Baris down payment tidak dapat dikredit')
        const origQtyH = toCents(String(item.quantity))
        const alreadyQtyH = creditedQtyByItem.get(item.id) ?? 0n
        if (req.quantityHundredths <= 0n || alreadyQtyH + req.quantityHundredths > origQtyH) {
          throw new HttpError(400, `Qty credit note melebihi sisa untuk ${item.itemName}`)
        }
        const lineNetFull = toCents(String(item.amount))
        const cumulativeNet = divRoundHalfUp(lineNetFull * (alreadyQtyH + req.quantityHundredths), origQtyH)
        const netCents = cumulativeNet - (creditedNetByItem.get(item.id) ?? 0n)
        const lineTaxFull = toCents(String(item.taxAmount ?? '0.00'))
        const cumulativeTax = divRoundHalfUp(lineTaxFull * (alreadyQtyH + req.quantityHundredths), origQtyH)
        const priorTaxRows = priorCNs.length > 0
          ? await tx.select({ taxAmount: invoiceItems.taxAmount }).from(invoiceItems)
              .where(and(sql`${invoiceItems.invoiceId} in ${priorCNs.map((x) => x.id)}`, eq(invoiceItems.originalItemId, item.id)))
          : []
        const alreadyTax = priorTaxRows.reduce((a, r) => a + toCents(String(r.taxAmount).replace('-', '')), 0n)
        const taxCentsLine = cumulativeTax - alreadyTax
        creditLines.push({ item, qtyHundredths: req.quantityHundredths, netCents, taxCents: taxCentsLine })
        creditSubtotal += netCents
        creditTax += taxCentsLine
      }

      const origSubtotal = toCents(locked.subtotal)
      const origDiscount = toCents(locked.discount_amount)
      const cumulativeSubtotal = priorCreditSubtotal + creditSubtotal
      const cumulativeDiscount = origSubtotal > 0n ? divRoundHalfUp(origDiscount * cumulativeSubtotal, origSubtotal) : 0n
      const creditDiscount = cumulativeDiscount - priorCreditDiscount
      const creditGrand = creditSubtotal - creditDiscount + creditTax
      if (creditGrand <= 0n && creditSubtotal <= 0n) throw new HttpError(400, 'Nilai credit note harus positif')

      const cnNumber = await nextDocumentNumber(tx, tenant.tenantId, 'credit_note')
      const today = todayYmd()
      const [cn] = await tx.insert(invoices).values({
        tenantId: tenant.tenantId,
        invoiceNumber: cnNumber,
        clientId: locked.client_id,
        createdBy: authUser.id,
        issueDate: today,
        dueDate: today,
        status: 'paid',
        invoiceType: 'credit_note',
        reversalOfId: id,
        subtotal: fromCents(-creditSubtotal),
        taxRate: creditSubtotal === 0n ? '0.00' : derivedRatePercent(creditTax, creditSubtotal),
        taxAmount: fromCents(-creditTax),
        discountAmount: fromCents(-creditDiscount),
        grandTotal: fromCents(-creditGrand),
        amountPaid: '0.00',
        creditedAmount: '0.00',
        currency: (locked as any).currency ?? 'IDR',
        exchangeRate: '1.000000',
        paymentTermId: null,
        cashDiscountPct: null,
        cashDiscountDays: null,
        notes: body.reason ? `Credit note atas ${locked.invoice_number} — ${body.reason}` : `Credit note atas ${locked.invoice_number}`,
      }).returning()

      await tx.insert(invoiceItems).values(creditLines.map((cl) => ({
        invoiceId: cn.id,
        originalItemId: cl.item.id,
        catalogItemId: cl.item.catalogItemId,
        itemName: cl.item.itemName,
        description: cl.item.description ?? null,
        quantity: quantizeMoney(String(Number(cl.qtyHundredths) / 100)),
        unitPrice: String(cl.item.unitPrice),
        amount: fromCents(-cl.netCents),
        taxCodeId: cl.item.taxCodeId ?? null,
        taxCodeSnapshot: cl.item.taxCodeSnapshot ?? null,
        taxRateSnapshot: quantizeMoney(String(cl.item.taxRateSnapshot ?? '0.00')),
        taxAmount: fromCents(-cl.taxCents),
      })))

      const revenueCredit = creditSubtotal - creditDiscount
      if (creditGrand > 0n) {
        const taxGroups = new Map<string, { taxCodeId: string | null; cents: bigint }>()
        for (const cl of creditLines) {
          if (cl.taxCents <= 0n) continue
          const key = `${cl.item.taxCodeId ?? ''}|${cl.item.taxCodeSnapshot ?? ''}|${cl.item.taxRateSnapshot ?? ''}`
          const prev = taxGroups.get(key)
          taxGroups.set(key, { taxCodeId: cl.item.taxCodeId ?? null, cents: (prev?.cents ?? 0n) + cl.taxCents })
        }
        const journalLines: Parameters<typeof postJournalEntry>[3]['lines'] = []
        if (revenueCredit > 0n) journalLines.push({ accountType: 'revenue', debitCents: revenueCredit, description: `Credit note ${cnNumber}` })
        for (const g of taxGroups.values()) {
          journalLines.push({ accountType: 'tax_payable', debitCents: g.cents, taxCodeId: g.taxCodeId, description: `PPN credit note ${cnNumber}` })
        }
        journalLines.push({ accountType: 'receivable', creditCents: creditGrand, clientId: locked.client_id, description: `Credit note ${cnNumber}` })
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: today,
          sourceType: 'credit_note',
          sourceId: cn.id,
          sourceNumber: cnNumber,
          memo: `Credit note atas ${locked.invoice_number}`,
          lines: journalLines,
        })
      }

      for (const cl of creditLines) {
        let tracked = false
        if (cl.item.catalogItemId) {
          const [catItem] = await tx.select({ isTrackInventory: catalogItems.isTrackInventory }).from(catalogItems)
            .where(eq(catalogItems.id, cl.item.catalogItemId)).limit(1)
          tracked = Boolean(catItem?.isTrackInventory)
        }
        if (tracked && cl.item.catalogItemId) {
          await applyStockMovement(tx, tenant.tenantId, {
            itemId: cl.item.catalogItemId,
            delta: Number(cl.qtyHundredths) / 100,
            movementType: 'in_refund',
            performedBy: authUser.id,
            notes: `Credit note ${cnNumber} atas ${locked.invoice_number}`,
          })
        }
      }

      await tx.update(invoices).set({
        creditedAmount: fromCents(toCents(locked.credited_amount) + creditGrand),
      }).where(eq(invoices.id, id))
      await recomputeInvoiceBalance(tx, tenant.tenantId, id)
      return cn
    })
    await recordAudit(c, tenant.tenantId, {
      action: 'invoice.credit_note',
      module: 'finance',
      recordId: creditNote.id,
      newValues: { creditNoteNumber: creditNote.invoiceNumber, grandTotal: creditNote.grandTotal, reversalOfId: id },
    })
    return c.json({ creditNote }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const sendReminderSchema = z.object({ email: z.string().email().max(255).optional() })

invoicesRouter.post('/:id/send-reminder', validate(sendReminderSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof sendReminderSchema>(c, 'json')!
  const { mailerConfigured, sendMail } = await import('../../../lib/mailer')
  if (!mailerConfigured()) return c.json({ error: 'SMTP belum dikonfigurasi di server (SMTP_HOST/MAIL_FROM)' }, 503)
  const [invoice] = await db.select().from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt))).limit(1)
  if (!invoice) return c.json({ error: 'Invoice not found' }, 404)
  let email = body.email ?? null
  if (!email) {
    const [client] = await db.select({ picEmail: clients.picEmail, billingEmail: clients.billingEmail }).from(clients)
      .where(eq(clients.id, invoice.clientId)).limit(1)
    email = client?.billingEmail ?? client?.picEmail ?? null
  }
  if (!email) return c.json({ error: 'Email pelanggan tidak tersedia — isi field email' }, 400)
  const remaining = toCents(invoice.grandTotal) - toCents(invoice.creditedAmount) - toCents(invoice.amountPaid)
  if (remaining <= 0n) return c.json({ error: 'Invoice sudah lunas, tidak ada yang ditagih' }, 409)
  try {
    const sent = await sendMail({
      to: email,
      subject: `Pengingat pembayaran ${invoice.invoiceNumber}`,
      text: `Yth. Pelanggan,\n\nInvoice ${invoice.invoiceNumber} sebesar ${fromCents(remaining)} (sisa dari total ${invoice.grandTotal}) jatuh tempo ${String(invoice.dueDate).slice(0, 10)}. Mohon segera melakukan pembayaran.\n\nTerima kasih.`,
    })
    await recordAudit(c, tenant.tenantId, { action: 'invoice.send_reminder', module: 'finance', recordId: invoice.id, newValues: { email, messageId: sent.messageId } })
    return c.json({ sent: true, messageId: sent.messageId, email })
  } catch (err) {
    return c.json({ error: `Gagal mengirim pengingat: ${(err as Error).message}` }, 502)
  }
})

const batchPaySchema = z.object({
  invoiceIds: z.array(z.string().uuid()).min(1).max(100),
  amount: z.union([z.number().finite(), z.string().min(1)]).optional(),
  paymentDate: z.string().optional(),
  paymentMethod: z.enum(['bank_transfer', 'payment_gateway', 'cheque', 'cash']).default('bank_transfer'),
  referenceNumber: z.string().max(100).optional(),
})

invoicesRouter.post('/batch-pay', validate(batchPaySchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof batchPaySchema>(c, 'json')!
  const amountStr = body.amount != null ? String(body.amount) : null
  if (amountStr != null && (!isScale2Money(amountStr) || toCents(amountStr) <= 0n)) {
    return c.json({ error: 'Batch amount must be positive with at most 2 decimal places' }, 400)
  }
  try {
    const created = await db.transaction(async (tx) => {
      const sortedIds = [...new Set(body.invoiceIds)].sort()
      const lockedRows: Array<Record<string, any>> = []
      for (const invId of sortedIds) {
        lockedRows.push(await lockInvoice(tx, tenant.tenantId, invId))
      }
      lockedRows.sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)))
      let budget: bigint | null = amountStr != null ? toCents(amountStr) : null
      const results: Array<{ invoiceId: string; paymentNumber: string; amount: string }> = []
      const payYmd = todayYmd(body.paymentDate ? new Date(body.paymentDate) : new Date())
      for (const row of lockedRows) {
        if (row.status === 'draft' || row.status === 'cancelled' || row.status === 'credited') {
          throw new HttpError(400, `Invoice ${row.invoice_number} berstatus ${row.status} tidak dapat dibayar batch`)
        }
        if ((row as any).invoice_type && !['invoice', 'down_payment'].includes((row as any).invoice_type)) {
          throw new HttpError(400, `Dokumen ${row.invoice_number} bukan invoice pelanggan`)
        }
        const paidEff = await paidEffectiveCents(tx, tenant.tenantId, row.id)
        const remaining = toCents(row.grand_total) - toCents(row.credited_amount ?? '0.00') - paidEff
        if (remaining <= 0n) continue
        const payCents = budget === null ? remaining : (remaining < budget ? remaining : budget)
        if (payCents <= 0n) continue
        const paymentNumber = await nextDocumentNumber(tx, tenant.tenantId, 'payment')
        const [pay] = await tx.insert(paymentsReceived).values({
          tenantId: tenant.tenantId,
          paymentNumber,
          invoiceId: row.id,
          receivedBy: authUser.id,
          amount: fromCents(payCents),
          paymentDate: body.paymentDate ? new Date(body.paymentDate) : new Date(),
          paymentMethod: body.paymentMethod,
          referenceNumber: body.referenceNumber ?? null,
          discountAmount: '0.00',
        }).returning()
        await allocateInstallments(tx, tenant.tenantId, row.id, payCents)
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: payYmd,
          sourceType: 'invoice_payment',
          sourceId: pay.id,
          sourceNumber: paymentNumber,
          lines: [
            { accountType: 'cash', debitCents: payCents, description: `Batch payment ${paymentNumber}` },
            { accountType: 'receivable', creditCents: payCents, clientId: row.client_id, description: `Batch payment ${paymentNumber}` },
          ],
        })
        await recomputeInvoiceBalance(tx, tenant.tenantId, row.id)
        results.push({ invoiceId: row.id, paymentNumber, amount: fromCents(payCents) })
        if (budget !== null) budget -= payCents
      }
      if (budget !== null && budget > 0n) {
        throw new HttpError(400, `Jumlah batch melebihi total sisa (${fromCents(budget)} tidak terpakai)`)
      }
      return results
    })
    await recordAudit(c, tenant.tenantId, { action: 'invoice.batch_pay', module: 'finance', newValues: { payments: created } })
    return c.json({ payments: created }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    if (isUniqueViolation(err)) return c.json({ error: 'Jurnal untuk peristiwa ini sudah tercatat' }, 409)
    throw err
  }
})

invoicesRouter.post('/:id/payments', validate(recordPaymentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof recordPaymentSchema>(c, 'json')!

  // Validasi skala-2 sebelum transaksi; amount masuk sebagai string desimal eksak.
  const amountStr = String(body.amount)
  if (!isScale2Money(amountStr) || toCents(amountStr) <= 0n) {
    return c.json({ error: 'Payment amount must be greater than 0 with at most 2 decimal places' }, 400)
  }

  try {
    const payment = await db.transaction(async (tx) => {
      // Statement pertama: kunci baris invoice (id + tenant + belum terhapus).
      const invoice = await lockInvoice(tx, tenant.tenantId, id)
      if (invoice.status === 'cancelled') throw new HttpError(400, 'Invoice is cancelled')
      if (invoice.status === 'draft') throw new HttpError(400, 'Invoice must be sent before payment is recorded')

      const paidEffBefore = await paidEffectiveCents(tx, tenant.tenantId, id)
      const remainingCents = toCents(invoice.grand_total) - toCents(invoice.credited_amount ?? '0.00') - paidEffBefore
      const amountCentsPre = toCents(amountStr)
      if (amountCentsPre > remainingCents) {
        throw new HttpError(400, `Payment exceeds remaining balance (${fromCents(remainingCents)})`)
      }
      const payYmdPre = /^\d{4}-\d{2}-\d{2}/.test(String(body.paymentDate ?? ''))
        ? String(body.paymentDate).slice(0, 10)
        : todayYmd(body.paymentDate ? new Date(body.paymentDate) : new Date())
      const discountCents = computeCashDiscountCents(invoice, paidEffBefore, amountCentsPre, payYmdPre)
      void discountCents

      // FX: pembayaran dalam valuta invoice kecuali pembayaran dicatat
      // dalam mata uang tenant. amount = relief piutang (basis), kas yang
      // diterima sesungguhnya = amount valuta x kurs transaksi.
      const [tenantRow] = await tx.select({ currency: tenantsTable.currency }).from(tenantsTable)
        .where(eq(tenantsTable.id, tenant.tenantId)).limit(1)
      const tenantCurrency = tenantRow?.currency ?? 'IDR'
      const invoiceCurrency = (invoice as any).currency ?? 'IDR'
      const isFx = invoiceCurrency !== tenantCurrency
      let reliefCents = amountCentsPre
      let receivedBaseCents = amountCentsPre
      let fxDiffCents = 0n
      let fxRateUsed: string | null = null
      if (isFx) {
        const rateStr = body.exchangeRate != null ? String(body.exchangeRate) : String((invoice as any).exchange_rate ?? '1')
        const payRateMicro = parseScaled(rateStr, 6)
        const invRateMicro = parseScaled(String((invoice as any).exchange_rate ?? '1'), 6)
        if (payRateMicro <= 0n || invRateMicro <= 0n) throw new HttpError(400, 'Kurs tidak valid')
        receivedBaseCents = divRoundHalfUp(amountCentsPre * payRateMicro, 1000000n)
        const grandTargetCents = toCents(invoice.grand_total) - toCents(invoice.credited_amount ?? '0.00')
        const foreignTotalCents = divRoundHalfUp(grandTargetCents * 1000000n, invRateMicro)
        const foreignAlreadyCents = divRoundHalfUp(paidEffBefore * 1000000n, invRateMicro)
        const foreignRemainingCents = foreignTotalCents - foreignAlreadyCents
        if (amountCentsPre > foreignRemainingCents) {
          throw new HttpError(400, `Payment exceeds remaining balance (${fromCents(foreignRemainingCents)} ${invoiceCurrency})`)
        }
        reliefCents = foreignRemainingCents > 0n ? divRoundHalfUp(remainingCents * amountCentsPre, foreignRemainingCents) : 0n
        if (reliefCents > remainingCents) reliefCents = remainingCents
        fxDiffCents = receivedBaseCents - reliefCents
        fxRateUsed = quantizeMoney(rateStr)
      }

      const paymentNumber = await nextDocumentNumber(tx, tenant.tenantId, 'payment')
      const [created] = await tx.insert(paymentsReceived).values({
        tenantId: tenant.tenantId,
        paymentNumber,
        invoiceId: id,
        receivedBy: authUser.id,
        amount: fromCents(reliefCents),
        cashReceivedAmount: fromCents(receivedBaseCents),
        exchangeRate: fxRateUsed,
        fxDiffAmount: fromCents(fxDiffCents),
        paymentDate: body.paymentDate ? new Date(body.paymentDate) : new Date(),
        paymentMethod: body.paymentMethod,
        referenceNumber: body.referenceNumber ?? null,
        proofUrl: body.proofUrl ?? null,
        discountAmount: fromCents(isFx ? 0n : discountCents),
      }).returning()

      await allocateInstallments(tx, tenant.tenantId, id, reliefCents + (isFx ? 0n : discountCents))

      await recomputeInvoiceBalance(tx, tenant.tenantId, id)

      // P2: proyeksi jurnal pembayaran dalam transaksi yang sama (idempoten per payment).
      const amountCents = toCents(amountStr)
      const payDateObj = body.paymentDate ? new Date(body.paymentDate) : new Date()
      const payYmd = /^\d{4}-\d{2}-\d{2}/.test(String(body.paymentDate ?? ''))
        ? String(body.paymentDate).slice(0, 10)
        : todayYmd(payDateObj)
      const journalLines: Parameters<typeof postJournalEntry>[3]['lines'] = [
        { accountType: 'cash', debitCents: amountCents, description: `Pembayaran ${created.paymentNumber}` },
      ]
      if (discountCents > 0n) {
        await ensureDefaultAccounts(tx, tenant.tenantId)
        const discRows = await tx.execute(sql`
          select id from accounts where tenant_id = ${tenant.tenantId} and code = '6105' and is_active = true limit 1
        `)
        const discAccountId = (discRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
        if (!discAccountId) throw new JournalPostingError(400, 'Akun Diskon Penjualan (6105) tidak ditemukan/aktif')
        journalLines.push({ accountId: discAccountId, debitCents: discountCents, description: `Diskon tunai ${created.paymentNumber}` })
      }
      if (isFx) {
        journalLines.length = 0
        journalLines.push({ accountType: 'cash', debitCents: receivedBaseCents, description: `Pembayaran ${created.paymentNumber} (${invoiceCurrency})` })
        if (fxDiffCents > 0n) {
          await ensureDefaultAccounts(tx, tenant.tenantId)
          const gainRows = await tx.execute(sql`
            select id from accounts where tenant_id = ${tenant.tenantId} and code = '4102' and is_active = true limit 1
          `)
          const gainAccountId = (gainRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
          if (!gainAccountId) throw new JournalPostingError(400, 'Akun Pendapatan Selisih Kurs (4102) tidak ditemukan/aktif')
          journalLines.push({ accountId: gainAccountId, creditCents: fxDiffCents, description: `Keuntungan selisih kurs ${created.paymentNumber}` })
        } else if (fxDiffCents < 0n) {
          await ensureDefaultAccounts(tx, tenant.tenantId)
          const fxRows = await tx.execute(sql`
            select id from accounts where tenant_id = ${tenant.tenantId} and code = '6107' and is_active = true limit 1
          `)
          const fxAccountId = (fxRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
          if (!fxAccountId) throw new JournalPostingError(400, 'Akun Beban Selisih Kurs (6107) tidak ditemukan/aktif')
          journalLines.push({ accountId: fxAccountId, debitCents: -fxDiffCents, description: `Kerugian selisih kurs ${created.paymentNumber}` })
        }
        journalLines.push({ accountType: 'receivable', creditCents: reliefCents, clientId: invoice.client_id, description: `Pembayaran ${created.paymentNumber}` })
      } else {
        journalLines.push({ accountType: 'receivable', creditCents: amountCents + discountCents, clientId: invoice.client_id, description: `Pembayaran ${created.paymentNumber}` })
      }
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: payYmd,
        sourceType: 'invoice_payment',
        sourceId: created.id,
        sourceNumber: created.paymentNumber,
        lines: journalLines,
      })
      // Pengakuan PPN skema kas prorata pembayaran efektif.
      {
        const cashRows = await tx.execute(sql`
          select coalesce(sum(it.tax_amount), 0) as total
          from invoice_items it
          join finance_tax_codes tc on tc.id = it.tax_code_id and tc.cash_basis = true
          where it.invoice_id = ${id}
        `)
        const cashBasisTaxTotal = toCents(String((cashRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
        if (cashBasisTaxTotal > 0n) {
          await ensureDefaultAccounts(tx, tenant.tenantId)
          const dRows = await tx.execute(sql`
            select id from accounts where tenant_id = ${tenant.tenantId} and code = '2112' and is_active = true limit 1
          `)
          const deferredAccountId = (dRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
          if (!deferredAccountId) throw new JournalPostingError(400, 'Akun PPN Ditangguhkan (2112) tidak ditemukan/aktif')
          const grandTarget = toCents(invoice.grand_total) - toCents(invoice.credited_amount ?? '0.00')
          const paidEffAfter = paidEffBefore + amountCentsPre + discountCents
          const targetRecognized = grandTarget > 0n ? divRoundHalfUp(cashBasisTaxTotal * paidEffAfter, grandTarget) : cashBasisTaxTotal
          const cappedTarget = targetRecognized > cashBasisTaxTotal ? cashBasisTaxTotal : targetRecognized
          const alreadyRows = await tx.execute(sql`
            select coalesce(sum(jl.debit), 0) as total
            from journal_lines jl
            join journal_entries je on je.id = jl.journal_entry_id
            where je.tenant_id = ${tenant.tenantId} and je.source_type = 'invoice_cash_tax' and je.source_number = ${invoice.invoice_number}
              and jl.account_id = ${deferredAccountId} and je.reversal_of_id is null
          `)
          const alreadyRecognized = toCents(String((alreadyRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
          const recognizeNow = cappedTarget - alreadyRecognized
          if (recognizeNow > 0n) {
            await postJournalEntry(tx, tenant.tenantId, authUser.id, {
              entryDate: payYmd,
              sourceType: 'invoice_cash_tax',
              sourceId: created.id,
              sourceNumber: invoice.invoice_number,
              memo: `Pengakuan PPN skema kas ${invoice.invoice_number}`,
              lines: [
                { accountId: deferredAccountId, debitCents: recognizeNow, description: `PPN skema kas diakui ${invoice.invoice_number}` },
                { accountType: 'tax_payable', creditCents: recognizeNow, description: `PPN skema kas diakui ${invoice.invoice_number}` },
              ],
            })
          }
        }
      }

      return created
    })
    await recordAudit(c, tenant.tenantId, {
      action: 'invoice.payment',
      module: 'finance',
      recordId: id,
      newValues: { paymentNumber: payment.paymentNumber, amount: payment.amount, paymentMethod: payment.paymentMethod },
    })
    return c.json({ payment }, 201)
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    if (isUniqueViolation(err)) return c.json({ error: 'Jurnal untuk peristiwa ini sudah tercatat' }, 409)
    throw err
  }
})

// Void payment: baris tidak dihapus; saldo dihitung ulang dari pembayaran non-void.
invoicesRouter.post('/:id/payments/:paymentId/void', validate(voidPaymentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, paymentId } = c.req.param()
  const body = getValidated<typeof voidPaymentSchema>(c, 'json')!

  try {
    const payment = await db.transaction(async (tx) => {
      // Urutan kunci selalu invoice dulu, lalu payment (sama dengan create).
      await lockInvoice(tx, tenant.tenantId, id)

      const rows = await tx.execute(sql`
        select id, voided_at from payments_received
        where id = ${paymentId} and invoice_id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const existing = (rows as unknown as Array<{ id: string; voided_at: string | null }>)[0]
      if (!existing) throw new HttpError(404, 'Payment not found')
      if (existing.voided_at) throw new HttpError(409, 'Payment already voided')

      const [updated] = await tx
        .update(paymentsReceived)
        .set({
          voidedAt: new Date(),
          voidedBy: authUser.id,
          voidReason: body.reason ?? null,
          updatedAt: new Date(),
        })
        .where(and(eq(paymentsReceived.id, paymentId), eq(paymentsReceived.invoiceId, id), eq(paymentsReceived.tenantId, tenant.tenantId)))
        .returning()

      await deallocateInstallments(tx, tenant.tenantId, id, toCents(updated.amount) + toCents(String((updated as any).discountAmount ?? '0.00')))
      await recomputeInvoiceBalance(tx, tenant.tenantId, id)
      // (pembayaran sebelum P2 tidak punya entri asal → tidak ada yang direversal).
      const cashTaxEntry = await findEntryBySource(tx, tenant.tenantId, 'invoice_cash_tax', paymentId)
      if (cashTaxEntry) {
        await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
          originalEntryId: cashTaxEntry.id,
          sourceType: 'invoice_cash_tax_void',
          sourceId: paymentId,
          memo: 'Void pembayaran — reversal PPN skema kas',
          entryDate: todayYmd(),
        })
      }
      // Pembayaran dari alokasi deposit: kembalikan alokasi + reversal jurnalnya
      // (titipan kembali ke 2106) dan hitung ulang allocatedAmount deposit.
      const depositAllocs = await tx.select().from(financeDepositAllocations)
        .where(and(eq(financeDepositAllocations.paymentId, paymentId), eq(financeDepositAllocations.tenantId, tenant.tenantId)))
        .for('update')
      for (const alloc of depositAllocs) {
        const allocEntry = await findEntryBySource(tx, tenant.tenantId, 'deposit_allocation', alloc.id)
        if (allocEntry) {
          await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
            originalEntryId: allocEntry.id,
            sourceType: 'deposit_allocation_void',
            sourceId: alloc.id,
            sourceNumber: updated.paymentNumber,
            entryDate: todayYmd(),
          })
        }
        await tx.delete(financeDepositAllocations).where(eq(financeDepositAllocations.id, alloc.id))
        const remainingAllocs = await tx.select({ amount: financeDepositAllocations.amount }).from(financeDepositAllocations)
          .where(and(eq(financeDepositAllocations.depositId, alloc.depositId), eq(financeDepositAllocations.tenantId, tenant.tenantId)))
        const [depRow] = await tx.select({ id: financeDeposits.id, amount: financeDeposits.amount }).from(financeDeposits)
          .where(and(eq(financeDeposits.id, alloc.depositId), eq(financeDeposits.tenantId, tenant.tenantId)))
          .for('update')
        if (depRow) {
          const allocatedNow = remainingAllocs.reduce((a, x) => a + toCents(String(x.amount)), 0n)
          await tx.update(financeDeposits).set({
            allocatedAmount: fromCents(allocatedNow),
            isAllocated: allocatedNow >= toCents(String(depRow.amount)),
            updatedAt: new Date(),
          }).where(eq(financeDeposits.id, depRow.id))
        }
      }
      const originalEntry = await findEntryBySource(tx, tenant.tenantId, 'invoice_payment', paymentId)
      if (originalEntry) {
        await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
          originalEntryId: originalEntry.id,
          sourceType: 'payment_void',
          sourceId: paymentId,
          sourceNumber: updated.paymentNumber,
          entryDate: todayYmd(),
        })
      }
      return updated
    })
    await recordAudit(c, tenant.tenantId, {
      action: 'invoice.payment_void',
      module: 'finance',
      recordId: id,
      newValues: { paymentId, paymentNumber: payment.paymentNumber, reason: body.reason },
    })
    return c.json({ payment })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    if (isUniqueViolation(err)) return c.json({ error: 'Jurnal untuk peristiwa ini sudah tercatat' }, 409)
    throw err
  }
})

// Update invoice status
const updateInvoiceStatusSchema = z.object({
  status: z.enum(['draft', 'sent', 'paid', 'overdue', 'cancelled']),
})

invoicesRouter.post('/:id/status', validate(updateInvoiceStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const { status } = getValidated<typeof updateInvoiceStatusSchema>(c, 'json')!

  // F-FIN-5: status 'paid' hanya boleh tercapai lewat endpoint payments
  // (menandai lunas tanpa bukti pembayaran membuka jalur penipuan laporan).
  if (status === 'paid') {
    return c.json({ error: 'Status paid only set via /payments endpoint' }, 400)
  }

  const authUser = c.get('user')
  // Peta transisi manual: paid/partially_paid adalah turunan pembayaran (terminal untuk
  // endpoint ini); overdue adalah turunan tanggal (tidak di-set manual — status tersimpan
  // 'overdue' legacy tetap dapat di-cancel); cancel hanya sebelum ada pembayaran tercatat.
  const allowedTransitions: Record<string, string[]> = {
    draft: ['sent', 'cancelled'],
    sent: ['cancelled'],
    overdue: ['cancelled'],
    partially_paid: [],
    paid: [],
    cancelled: [],
  }

  let beforeStatus = ''
  try {
    const updated = await db.transaction(async (tx) => {
      // Statement pertama: kunci baris invoice (id + tenant + belum terhapus) — 404 seragam.
      const locked = await lockInvoice(tx, tenant.tenantId, id)
      beforeStatus = locked.status

      if (!(allowedTransitions[locked.status] || []).includes(status)) {
        throw new HttpError(400, `Transisi tidak valid: ${locked.status} → ${status}`)
      }
      // Guard DP: total down payment yang sudah terbit (counted statuses) +
      // yang ini tidak boleh melebihi nilai quotation sumbernya.
      if (status === 'sent' && locked.invoice_type === 'down_payment' && locked.quotation_id) {
        const qRows = await tx.execute(sql`
          select grand_total from quotations
          where id = ${locked.quotation_id} and tenant_id = ${tenant.tenantId} limit 1
        `)
        const qGrand = (qRows as unknown as Array<Record<string, unknown>>)[0]?.grand_total
        if (qGrand != null) {
          const otherRows = await tx.execute(sql`
            select coalesce(sum(grand_total), 0) as total from invoices
            where quotation_id = ${locked.quotation_id} and tenant_id = ${tenant.tenantId}
              and invoice_type = 'down_payment' and id <> ${id} and deleted_at is null
              and status in ('sent', 'partially_paid', 'paid', 'overdue')
          `)
          const otherDp = toCents(String((otherRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
          if (otherDp + toCents(locked.grand_total) > toCents(String(qGrand))) {
            throw new HttpError(400, 'Total down payment melebihi nilai quotation')
          }
        }
      }
      if (status === 'cancelled' && toCents(locked.amount_paid) > 0n) {
        throw new HttpError(400, 'Invoice dengan pembayaran tercatat tidak dapat dibatalkan; void pembayaran terlebih dahulu')
      }

      // Guard nominal P2: pendapatan neto (subtotal − diskon) tidak boleh negatif saat terbit.
      const revenueCents = toCents(locked.subtotal) - toCents(locked.discount_amount)
      if (status === 'sent' && revenueCents < 0n) {
        throw new HttpError(400, 'Subtotal setelah diskon negatif; invoice tidak dapat diterbitkan')
      }

      const [row] = await tx
        .update(invoices)
        .set({ status, updatedAt: new Date() })
        .where(and(eq(invoices.id, id), eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt)))
        .returning()
      if (!row) throw new HttpError(404, 'Invoice not found')

      if (status === 'sent') {
        const grandCents = toCents(locked.grand_total)
        if (grandCents > 0n) {
          const taxGroups = new Map<string, { taxCodeId: string | null; cents: bigint; cashBasis: boolean }>()
          const itemRows = await tx
            .select({ taxCodeId: invoiceItems.taxCodeId, taxCodeSnapshot: invoiceItems.taxCodeSnapshot, taxRateSnapshot: invoiceItems.taxRateSnapshot, taxAmount: invoiceItems.taxAmount, cashBasis: financeTaxCodes.cashBasis })
            .from(invoiceItems)
            .leftJoin(financeTaxCodes, eq(financeTaxCodes.id, invoiceItems.taxCodeId))
            .where(eq(invoiceItems.invoiceId, id))
          for (const it of itemRows) {
            const cents = toCents(it.taxAmount)
            if (cents === 0n) continue
            const key = `${it.taxCodeId ?? ''}|${it.taxCodeSnapshot ?? ''}|${it.taxRateSnapshot ?? ''}|${it.cashBasis ? 'cash' : 'accrual'}`
            const prev = taxGroups.get(key)
            taxGroups.set(key, { taxCodeId: it.taxCodeId ?? null, cents: (prev?.cents ?? 0n) + cents, cashBasis: Boolean(it.cashBasis) })
          }
          let deferredTaxAccountId: string | null = null
          if ([...taxGroups.values()].some((g) => g.cashBasis)) {
            await ensureDefaultAccounts(tx, tenant.tenantId)
            const dRows = await tx.execute(sql`
              select id from accounts where tenant_id = ${tenant.tenantId} and code = '2112' and is_active = true limit 1
            `)
            deferredTaxAccountId = (dRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined ?? null
            if (!deferredTaxAccountId) throw new JournalPostingError(400, 'Akun PPN Ditangguhkan (2112) tidak ditemukan/aktif')
          }
          // Penyesuaian legacy: total pajak header harus sama dengan jumlah
          // pajak per baris (termasuk baris negatif pengurang DP). Invoice
          // lama tanpa pajak per baris menghasilkan adjustment = pajak header.
          const lineTaxTotal = [...taxGroups.values()].reduce((a, g) => a + g.cents, 0n)
          const headerTaxCents = toCents(locked.tax_amount)
          if (headerTaxCents !== lineTaxTotal) {
            taxGroups.set('legacy-adjustment', { taxCodeId: null, cents: headerTaxCents - lineTaxTotal, cashBasis: false })
          }

          const lines: Parameters<typeof postJournalEntry>[3]['lines'] = [
            { accountType: 'receivable', debitCents: grandCents, clientId: locked.client_id, description: `Invoice ${locked.invoice_number}` },
          ]
          if (revenueCents > 0n) {
            lines.push({ accountType: 'revenue', creditCents: revenueCents, description: `Invoice ${locked.invoice_number}` })
          }
          for (const g of taxGroups.values()) {
            if (g.cents > 0n) {
              if (g.cashBasis) {
                lines.push({ accountId: deferredTaxAccountId as string, creditCents: g.cents, taxCodeId: g.taxCodeId, description: `PPN skema kas ditangguhkan ${locked.invoice_number}` })
              } else {
                lines.push({ accountType: 'tax_payable', creditCents: g.cents, taxCodeId: g.taxCodeId, description: `PPN ${locked.invoice_number}` })
              }
            } else if (g.cents < 0n) {
              // Baris pengurang down payment: balikkan porsi PPN yang sudah
              // tercatat pada invoice DP agar tidak terhitung dua kali.
              if (g.cashBasis) {
                lines.push({ accountId: deferredTaxAccountId as string, debitCents: -g.cents, description: `Pengurang PPN down payment ${locked.invoice_number}` })
              } else {
                lines.push({ accountType: 'tax_payable', debitCents: -g.cents, taxCodeId: g.taxCodeId, description: `Pengurang PPN down payment ${locked.invoice_number}` })
              }
            }
          }
          await postJournalEntry(tx, tenant.tenantId, authUser.id, {
            entryDate: String(locked.issue_date).slice(0, 10),
            sourceType: 'invoice_issued',
            sourceId: id,
            sourceNumber: locked.invoice_number,
            lines,
          })
        }
      }

      if (status === 'cancelled' && (locked.status === 'sent' || locked.status === 'overdue')) {
        const issued = await findEntryBySource(tx, tenant.tenantId, 'invoice_issued', id)
        if (issued) {
          await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
            originalEntryId: issued.id,
            sourceType: 'invoice_cancel',
            sourceId: id,
            sourceNumber: locked.invoice_number,
            entryDate: todayYmd(),
          })
        }
      }

      return row
    })

    await recordAudit(c, tenant.tenantId, {
      action: 'invoice.status',
      module: 'finance',
      recordId: updated.id,
      oldValues: { status: beforeStatus },
      newValues: { status: updated.status },
    })
    return c.json({ invoice: updated })
  } catch (err) {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    if (isUniqueViolation(err)) return c.json({ error: 'Jurnal untuk peristiwa ini sudah tercatat' }, 409)
    throw err
  }
})

// Delete invoice (soft delete)
invoicesRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const [deleted] = await db
    .update(invoices)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(invoices.id, id), eq(invoices.tenantId, tenant.tenantId), isNull(invoices.deletedAt)))
    .returning()

  if (!deleted) return c.json({ error: 'Invoice not found' }, 404)

  await recordAudit(c, tenant.tenantId, {
    action: 'invoice.delete',
    module: 'finance',
    recordId: deleted.id,
    oldValues: { invoiceNumber: deleted.invoiceNumber, status: deleted.status },
  })
  return c.json({ message: 'Invoice deleted' })
})

export default invoicesRouter
