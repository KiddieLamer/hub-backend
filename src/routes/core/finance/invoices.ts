import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, ilike, count, isNull, desc, sql, inArray } from 'drizzle-orm'
import { parsePagination, paginated } from '../../../lib/pagination'
import { db } from '../../../db'
import { invoices, invoiceItems, paymentsReceived, clients, catalogItems, financeTaxCodes } from '../../../db/schema'
import { toCents, fromCents, lineAmountCents, taxCents, quantizeMoney, isScale2Money, sumCents, derivedRatePercent } from '../../../lib/money'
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
    select id, grand_total, amount_paid, status, subtotal, discount_amount, tax_amount, issue_date, client_id, invoice_number
    from invoices
    where id = ${invoiceId} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const row = (rows as unknown as Array<Record<string, unknown>>)[0]
  if (!row) throw new HttpError(404, 'Invoice not found')
  return row as {
    id: string; grand_total: string; amount_paid: string; status: string;
    subtotal: string; discount_amount: string; tax_amount: string;
    issue_date: string; client_id: string; invoice_number: string
  }
}

/**
 * Hitung ulang amount_paid dari ledger pembayaran aktif (non-void) dan derivasikan
 * status — semua numerik di SQL, tanpa float aplikasi.
 */
async function recomputeInvoiceBalance(tx: Tx, tenantId: string, invoiceId: string) {
  const rows = await tx.execute(sql`
    with s as (
      select coalesce(sum(amount), 0)::numeric as total
      from payments_received
      where invoice_id = ${invoiceId} and voided_at is null
    )
    update invoices i
    set amount_paid = s.total,
        status = case
          when s.total >= i.grand_total then 'paid'
          when s.total > 0 then 'partially_paid'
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
  row: { status: string; grandTotal: string; amountPaid: string; dueDate: string },
  today: string,
): string {
  if (row.status === 'paid' || row.status === 'cancelled') return row.status
  const due = String(row.dueDate).slice(0, 10)
  if (due && due < today && toCents(row.grandTotal) - toCents(row.amountPaid) > 0n) return 'overdue'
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
})

type TaxCodeRow = { id: string; code: string; name: string; type: string; rate: string }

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

      // Total dihitung dalam cents (BigInt, tanpa float): line terkuantisasi → subtotal →
      // pajak per line (tarif snapshot tax code bila ada, selain itu tarif header) → grand total.
      const headerRate = String(body.taxRate ?? 11)
      const lineCents = body.items.map((item) => lineAmountCents(String(item.quantity), String(item.unitPrice)))
      const lineTaxCents = body.items.map((item, i) => {
        const code = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
        return taxCents(lineCents[i], code ? code.rate : headerRate)
      })
      const subtotalCents = sumCents(lineCents)
      const taxCentsValue = sumCents(lineTaxCents)
      const discountCents = toCents(String(body.discountAmount ?? 0))
      const grandCents = subtotalCents + taxCentsValue - discountCents

      // Nomor dari sequence per tenant bila klien tidak mengirim nomor manual.
      const invoiceNumber = body.invoiceNumber ?? await nextDocumentNumber(tx, tenant.tenantId, 'invoice')

      const [inv] = await tx.insert(invoices).values({
        tenantId: tenant.tenantId,
        invoiceNumber,
        clientId: body.clientId,
        createdBy: authUser.id,
        issueDate: body.issueDate,
        dueDate: body.dueDate,
        status: 'draft',
        subtotal: fromCents(subtotalCents),
        taxRate: subtotalCents === 0n ? quantizeMoney(headerRate) : derivedRatePercent(taxCentsValue, subtotalCents),
        taxAmount: fromCents(taxCentsValue),
        discountAmount: fromCents(discountCents),
        grandTotal: fromCents(grandCents),
        notes: body.notes ?? null,
      }).returning()

      await tx.insert(invoiceItems).values(
        body.items.map((item, i) => {
          const code = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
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

      let subtotalCents: bigint
      let taxCentsValue: bigint
      let lineCents: bigint[] | null = null
      let lineTaxCents: bigint[] | null = null
      if (items) {
        lineCents = items.map((item) => lineAmountCents(String(item.quantity), String(item.unitPrice)))
        lineTaxCents = items.map((item, i) => {
          const code = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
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
              const code = item.taxCodeId ? taxCodes.get(item.taxCodeId) : undefined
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

      // Sisa dihitung numerik di SQL (tanpa float/epsilon aplikasi).
      const rows = await tx.execute(sql`
        select (grand_total - amount_paid) as remaining,
               (${amountStr}::numeric <= grand_total - amount_paid) as ok
        from invoices
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
      `)
      const check = (rows as unknown as Array<{ remaining: string; ok: boolean }>)[0]
      if (!check?.ok) {
        throw new HttpError(400, `Payment exceeds remaining balance (${check?.remaining ?? '0.00'})`)
      }

      const paymentNumber = await nextDocumentNumber(tx, tenant.tenantId, 'payment')
      const [created] = await tx.insert(paymentsReceived).values({
        tenantId: tenant.tenantId,
        paymentNumber,
        invoiceId: id,
        receivedBy: authUser.id,
        amount: amountStr,
        paymentDate: body.paymentDate ? new Date(body.paymentDate) : new Date(),
        paymentMethod: body.paymentMethod,
        referenceNumber: body.referenceNumber ?? null,
        proofUrl: body.proofUrl ?? null,
      }).returning()

      await recomputeInvoiceBalance(tx, tenant.tenantId, id)

      // P2: proyeksi jurnal pembayaran dalam transaksi yang sama (idempoten per payment).
      const amountCents = toCents(amountStr)
      const payDateObj = body.paymentDate ? new Date(body.paymentDate) : new Date()
      const payYmd = /^\d{4}-\d{2}-\d{2}/.test(String(body.paymentDate ?? ''))
        ? String(body.paymentDate).slice(0, 10)
        : todayYmd(payDateObj)
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: payYmd,
        sourceType: 'invoice_payment',
        sourceId: created.id,
        sourceNumber: created.paymentNumber,
        lines: [
          { accountType: 'cash', debitCents: amountCents, description: `Pembayaran ${created.paymentNumber}` },
          { accountType: 'receivable', creditCents: amountCents, clientId: invoice.client_id, description: `Pembayaran ${created.paymentNumber}` },
        ],
      })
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

      await recomputeInvoiceBalance(tx, tenant.tenantId, id)

      // P2: void pembayaran adalah reversal penuh entri jurnal payment asalnya
      // (pembayaran sebelum P2 tidak punya entri asal → tidak ada yang direversal).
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
          const taxGroups = new Map<string, { taxCodeId: string | null; cents: bigint }>()
          const itemRows = await tx
            .select({ taxCodeId: invoiceItems.taxCodeId, taxCodeSnapshot: invoiceItems.taxCodeSnapshot, taxRateSnapshot: invoiceItems.taxRateSnapshot, taxAmount: invoiceItems.taxAmount })
            .from(invoiceItems)
            .where(eq(invoiceItems.invoiceId, id))
          for (const it of itemRows) {
            const cents = toCents(it.taxAmount)
            if (cents <= 0n) continue
            const key = `${it.taxCodeId ?? ''}|${it.taxCodeSnapshot ?? ''}|${it.taxRateSnapshot ?? ''}`
            const prev = taxGroups.get(key)
            taxGroups.set(key, { taxCodeId: it.taxCodeId ?? null, cents: (prev?.cents ?? 0n) + cents })
          }
          if (taxGroups.size === 0 && toCents(locked.tax_amount) > 0n) {
            taxGroups.set('legacy', { taxCodeId: null, cents: toCents(locked.tax_amount) })
          }

          const lines: Parameters<typeof postJournalEntry>[3]['lines'] = [
            { accountType: 'receivable', debitCents: grandCents, clientId: locked.client_id, description: `Invoice ${locked.invoice_number}` },
          ]
          if (revenueCents > 0n) {
            lines.push({ accountType: 'revenue', creditCents: revenueCents, description: `Invoice ${locked.invoice_number}` })
          }
          for (const g of taxGroups.values()) {
            if (g.cents > 0n) {
              lines.push({ accountType: 'tax_payable', creditCents: g.cents, taxCodeId: g.taxCodeId, description: `PPN ${locked.invoice_number}` })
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
