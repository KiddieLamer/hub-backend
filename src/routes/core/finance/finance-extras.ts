import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, sql } from 'drizzle-orm'
import { db } from '../../../db'
import {
  financeScenarios,
  financeDeposits,
  financeTaxCodes,
  financePayrollComponents,
  financeCompensations,
  financeBusinessCases,
  financeRisks,
  clients,
  financeDepositAllocations,
  paymentsReceived,
  invoices as invoicesTable,
  invoiceInstallments,
} from '../../../db/schema'
import { toCents, fromCents, isScale2Money, divRoundHalfUp } from '../../../lib/money'
import { postJournalEntry, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { recordAudit } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { isNull } from 'drizzle-orm'

type Variables = AuthVariables & TenantVariables

// ======================================================================
// Factory CRUD tenant-scoped untuk entitas pelengkap Finance.
// Semua mutasi WAJIB lewat validate() (pelajaran F-FIN-8) dan list/
// patch/delete selalu difilter tenantId (isolasi tenant).
// ======================================================================

interface ExtraEntity {
  path: string
  key: string
  singular: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  table: any
  schema: z.ZodTypeAny
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  values: (b: Record<string, any>) => Record<string, unknown>
  /** Validasi tambahan pra-create (mis. kepemilikan clientId) → pesan error atau null. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  preCreate?: (b: Record<string, any>, tenantId: string) => Promise<string | null>
}

const ENTITIES: ExtraEntity[] = [
  {
    path: '/scenarios', key: 'scenarios', singular: 'scenario', table: financeScenarios,
    schema: z.object({
      name: z.string().min(1).max(100),
      revenueTarget: z.number().min(0),
      costTarget: z.number().min(0),
      assumption: z.string().max(255).optional(),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: (b: Record<string, any>) => ({
      name: b.name,
      revenueTarget: String(b.revenueTarget),
      costTarget: String(b.costTarget),
      assumption: b.assumption ?? null,
    }),
  },
  {
    path: '/deposits', key: 'deposits', singular: 'deposit', table: financeDeposits,
    schema: z.object({
      clientId: z.string().uuid().nullable().optional(),
      depositDate: z.string(),
      amount: z.number().min(0),
      isAllocated: z.boolean().default(false),
      notes: z.string().optional(),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: (b: Record<string, any>) => ({
      clientId: b.clientId ?? null,
      depositDate: b.depositDate,
      amount: String(b.amount),
      isAllocated: b.isAllocated ?? false,
      notes: b.notes ?? null,
    }),
    preCreate: async (b, tenantId) => {
      if (!b.clientId) return null
      const client = await db.query.clients.findFirst({
        where: and(eq(clients.id, b.clientId), eq(clients.tenantId, tenantId), isNull(clients.deletedAt)),
      })
      return client ? null : 'Client not found in this tenant'
    },
  },
  {
    path: '/tax-codes', key: 'taxCodes', singular: 'taxCode', table: financeTaxCodes,
    schema: z.object({
      code: z.string().min(1).max(50),
      name: z.string().min(1).max(255),
      type: z.enum(['ppn', 'pph', 'lainnya']).default('ppn'),
      rate: z.number().min(0).max(100),
      isActive: z.boolean().default(true),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: (b: Record<string, any>) => ({
      code: b.code, name: b.name, type: b.type, rate: String(b.rate), isActive: b.isActive ?? true,
    }),
  },
  {
    path: '/payroll-components', key: 'payrollComponents', singular: 'payrollComponent', table: financePayrollComponents,
    schema: z.object({
      name: z.string().min(1).max(255),
      type: z.enum(['pendapatan', 'potongan']).default('pendapatan'),
      rule: z.string().max(255).optional(),
      isActive: z.boolean().default(true),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: (b: Record<string, any>) => ({
      name: b.name, type: b.type, rule: b.rule ?? null, isActive: b.isActive ?? true,
    }),
  },
  {
    path: '/compensations', key: 'compensations', singular: 'compensation', table: financeCompensations,
    schema: z.object({
      employeeName: z.string().min(1).max(255),
      currentSalary: z.number().min(0),
      proposedSalary: z.number().min(0),
      status: z.enum(['review', 'approved', 'rejected']).default('review'),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: (b: Record<string, any>) => ({
      employeeName: b.employeeName, currentSalary: String(b.currentSalary),
      proposedSalary: String(b.proposedSalary), status: b.status,
    }),
  },
  {
    path: '/business-cases', key: 'businessCases', singular: 'businessCase', table: financeBusinessCases,
    schema: z.object({
      name: z.string().min(1).max(255),
      investment: z.number().min(0),
      npv: z.number(),
      status: z.enum(['review', 'approved', 'rejected', 'ditunda']).default('review'),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: (b: Record<string, any>) => ({
      name: b.name, investment: String(b.investment), npv: String(b.npv), status: b.status,
    }),
  },
  {
    path: '/risks', key: 'risks', singular: 'risk', table: financeRisks,
    schema: z.object({
      name: z.string().min(1).max(255),
      impactAmount: z.number().min(0),
      impactLevel: z.number().int().min(0).max(2),
      probability: z.number().int().min(0).max(2),
      status: z.enum(['review', 'approved', 'rejected']).default('review'),
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    values: (b: Record<string, any>) => ({
      name: b.name, impactAmount: String(b.impactAmount),
      impactLevel: b.impactLevel, probability: b.probability, status: b.status,
    }),
  },
]

function buildEntityRouter(entity: ExtraEntity) {
  const r = new Hono<{ Variables: Variables }>()
  r.use('*', authMiddleware)
  r.use('*', tenantMiddleware)
  // Platform scope ('*'): hanya GET list (handler mengembalikan kosong aman);
  // mutasi ditolak 400, bukan 500 dari filter uuid '*'.
  r.use('*', async (c, next) => {
    const tenant = c.get('tenant')
    if (tenant?.tenantId === '*' && c.req.method !== 'GET') {
      return c.json({ error: 'Tenant context required' }, 400)
    }
    await next()
  })
  r.use('*', requireModuleAccess('finance:read', 'finance:write'))

  r.get('/', async (c) => {
    const tenant = c.get('tenant')
    if (tenant.tenantId === '*') return c.json({ [entity.key]: [], total: 0 })
    const rows = await db
      .select()
      .from(entity.table)
      .where(eq(entity.table.tenantId, tenant.tenantId))
      .orderBy(desc(entity.table.createdAt))
    return c.json({ [entity.key]: rows, total: rows.length })
  })

  r.post('/', validate(entity.schema, 'json'), async (c) => {
    const tenant = c.get('tenant')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = getValidated<any>(c, 'json')!
    if (entity.preCreate) {
      const err = await entity.preCreate(body, tenant.tenantId)
      if (err) return c.json({ error: err }, 400)
    }
    const [row] = await db
      .insert(entity.table)
      .values({ ...entity.values(body), tenantId: tenant.tenantId })
      .returning()
    return c.json({ [entity.singular]: row }, 201)
  })

  // PATCH = full replace (body lengkap) — simpel dan konsisten untuk toggle FE.
  r.patch('/:id', validate(entity.schema, 'json'), async (c) => {
    const tenant = c.get('tenant')
    const { id } = c.req.param()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = getValidated<any>(c, 'json')!
    const [row] = await db
      .update(entity.table)
      .set({ ...entity.values(body), updatedAt: new Date() })
      .where(and(eq(entity.table.id, id), eq(entity.table.tenantId, tenant.tenantId)))
      .returning()
    if (!row) return c.json({ error: 'Not found' }, 404)
    return c.json({ [entity.singular]: row })
  })

  r.delete('/:id', async (c) => {
    const tenant = c.get('tenant')
    const { id } = c.req.param()
    const [row] = await db
      .delete(entity.table)
      .where(and(eq(entity.table.id, id), eq(entity.table.tenantId, tenant.tenantId)))
      .returning()
    if (!row) return c.json({ error: 'Not found' }, 404)
    return c.json({ message: 'Deleted' })
  })

  return r
}

export const financeScenariosRouter = buildEntityRouter(ENTITIES[0])
export const financeDepositsRouter = (() => {
  const r = new Hono<{ Variables: Variables }>()
  r.use('*', authMiddleware)
  r.use('*', tenantMiddleware)
  r.use('*', async (c, next) => {
    const tenant = c.get('tenant')
    if (tenant?.tenantId === '*' && c.req.method !== 'GET') {
      return c.json({ error: 'Tenant context required' }, 400)
    }
    await next()
  })
  r.use('*', requireModuleAccess('finance:read', 'finance:write'))

  class DepositHttpError extends Error {
    status: 400 | 404 | 409
    constructor(status: 400 | 404 | 409, message: string) {
      super(status === 404 ? message : message)
      this.status = status
    }
  }

  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

  async function resolveTitipanAccountId(tx: Tx, tenantId: string): Promise<string> {
    await ensureDefaultAccounts(tx, tenantId)
    const rows = await tx.execute(sql`
      select id from accounts where tenant_id = ${tenantId} and code = '2106' and is_active = true limit 1
    `)
    const id = (rows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
    if (!id) throw new JournalPostingError(400, 'Akun Pendapatan Ditangguhkan/Titipan (2106) tidak ditemukan/aktif')
    return id
  }

  function withRemaining(d: Record<string, unknown>) {
    const remaining = toCents(String(d.amount)) - toCents(String(d.allocatedAmount ?? '0.00'))
    return { ...d, remainingAmount: fromCents(remaining) }
  }

  const createDepositSchema = z.object({
    clientId: z.string().uuid().nullable().optional(),
    depositDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    amount: z.union([z.number().finite(), z.string().min(1)]),
    method: z.enum(['cash', 'bank_transfer']).default('bank_transfer'),
    notes: z.string().optional(),
  })

  r.get('/', async (c) => {
    const tenant = c.get('tenant')
    if (tenant.tenantId === '*') return c.json({ deposits: [], total: 0 })
    const rows = await db.select().from(financeDeposits)
      .where(eq(financeDeposits.tenantId, tenant.tenantId))
      .orderBy(desc(financeDeposits.createdAt))
    const deposits = rows.map((d) => withRemaining(d as unknown as Record<string, unknown>))
    return c.json({ deposits, total: deposits.length })
  })

  r.post('/', validate(createDepositSchema, 'json'), async (c) => {
    const tenant = c.get('tenant')
    const authUser = c.get('user')
    const body = getValidated<typeof createDepositSchema>(c, 'json')!
    const amountStr = String(body.amount)
    if (!isScale2Money(amountStr) || toCents(amountStr) <= 0n) {
      return c.json({ error: 'Amount must be positive with at most 2 decimal places' }, 400)
    }
    try {
      const saved = await db.transaction(async (tx) => {
        if (body.clientId) {
          const client = await tx.query.clients.findFirst({
            where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
          })
          if (!client) throw new DepositHttpError(400, 'Client not found in this tenant')
        }
        const [row] = await tx.insert(financeDeposits).values({
          tenantId: tenant.tenantId,
          clientId: body.clientId ?? null,
          depositDate: body.depositDate,
          amount: fromCents(toCents(amountStr)),
          allocatedAmount: '0.00',
          isAllocated: false,
          notes: body.notes ?? null,
        }).returning()
        const titipanAccountId = await resolveTitipanAccountId(tx, tenant.tenantId)
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: body.depositDate,
          sourceType: 'customer_deposit',
          sourceId: row.id,
          memo: `Deposit pelanggan (${body.method})${body.notes ? ` — ${body.notes}` : ''}`,
          lines: [
            { accountType: 'cash' as const, debitCents: toCents(amountStr), description: `Deposit pelanggan (${body.method})` },
            { accountId: titipanAccountId, creditCents: toCents(amountStr), clientId: body.clientId ?? undefined, description: 'Titipan uang muka pelanggan' },
          ],
        })
        return row
      })
      await recordAudit(c, tenant.tenantId, {
        action: 'finance_deposit.create', module: 'finance', recordId: saved.id,
        newValues: { amount: saved.amount, clientId: saved.clientId },
      })
      return c.json({ deposit: withRemaining(saved as unknown as Record<string, unknown>) }, 201)
    } catch (err) {
      if (err instanceof DepositHttpError) return c.json({ error: err.message }, err.status)
      if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
      throw err
    }
  })

  const patchDepositSchema = z.object({
    clientId: z.string().uuid().nullable().optional(),
    depositDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    amount: z.union([z.number().finite(), z.string().min(1)]).optional(),
    notes: z.string().nullable().optional(),
    isAllocated: z.boolean().optional(),
  })

  r.patch('/:id', validate(patchDepositSchema, 'json'), async (c) => {
    const tenant = c.get('tenant')
    const body = getValidated<typeof patchDepositSchema>(c, 'json')!
    try {
      const updated = await db.transaction(async (tx) => {
        const rows = await tx.execute(sql`
          select id, amount, allocated_amount from finance_deposits
          where id = ${c.req.param('id')} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const existing = (rows as unknown as Array<Record<string, unknown>>)[0]
        if (!existing) throw new DepositHttpError(404, 'Deposit not found')
        let amountStr: string | undefined
        if (body.amount !== undefined) {
          amountStr = String(body.amount)
          if (!isScale2Money(amountStr) || toCents(amountStr) <= 0n) throw new DepositHttpError(400, 'Amount must be positive with at most 2 decimal places')
          if (toCents(String(existing.allocated_amount)) > 0n && toCents(amountStr) !== toCents(String(existing.amount))) {
            throw new DepositHttpError(409, 'Nominal deposit yang sudah dialokasikan tidak dapat diubah')
          }
        }
        if (body.clientId) {
          const client = await tx.query.clients.findFirst({
            where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
          })
          if (!client) throw new DepositHttpError(400, 'Client not found in this tenant')
        }
        const allocatedCents = toCents(String(existing.allocated_amount))
        const newAmountCents = amountStr ? toCents(amountStr) : toCents(String(existing.amount))
        const [row] = await tx.update(financeDeposits).set({
          ...(body.clientId !== undefined ? { clientId: body.clientId } : {}),
          ...(body.depositDate !== undefined ? { depositDate: body.depositDate } : {}),
          ...(amountStr !== undefined ? { amount: fromCents(newAmountCents) } : {}),
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
          // isAllocated turunan dari allocatedAmount; input manual diabaikan.
          isAllocated: allocatedCents > 0n && allocatedCents >= newAmountCents,
          updatedAt: new Date(),
        }).where(and(eq(financeDeposits.id, c.req.param('id') as string), eq(financeDeposits.tenantId, tenant.tenantId))).returning()
        return row
      })
      return c.json({ deposit: withRemaining(updated as unknown as Record<string, unknown>) })
    } catch (err) {
      if (err instanceof DepositHttpError) return c.json({ error: err.message }, err.status)
      throw err
    }
  })

  const allocateSchema = z.object({
    invoiceId: z.string().uuid(),
    amount: z.union([z.number().finite(), z.string().min(1)]).optional(),
    allocationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })

  r.post('/:id/allocate', validate(allocateSchema, 'json'), async (c) => {
    const tenant = c.get('tenant')
    const authUser = c.get('user')
    const depositId = c.req.param('id') as string
    const body = getValidated<typeof allocateSchema>(c, 'json')!
    const today = new Date().toISOString().slice(0, 10)
    const allocDate = body.allocationDate ?? today
    try {
      const result = await db.transaction(async (tx) => {
        // Urutan kunci: invoice → deposit (konsisten dengan alur void pembayaran).
        const invRows = await tx.execute(sql`
          select id, client_id, grand_total, credited_amount, status, invoice_type, invoice_number
          from invoices
          where id = ${body.invoiceId} and tenant_id = ${tenant.tenantId} and deleted_at is null
          for update
        `)
        const inv = (invRows as unknown as Array<Record<string, unknown>>)[0]
        if (!inv) throw new DepositHttpError(404, 'Invoice not found')
        if (inv.invoice_type !== 'invoice' && inv.invoice_type !== 'down_payment') {
          throw new DepositHttpError(400, 'Deposit hanya dapat dialokasikan ke invoice pelanggan')
        }
        if (inv.status === 'draft' || inv.status === 'cancelled' || inv.status === 'credited') {
          throw new DepositHttpError(409, `Invoice berstatus ${String(inv.status)} tidak dapat menerima alokasi deposit`)
        }

        const depRows = await tx.execute(sql`
          select id, client_id, amount, allocated_amount
          from finance_deposits
          where id = ${depositId} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const dep = (depRows as unknown as Array<Record<string, unknown>>)[0]
        if (!dep) throw new DepositHttpError(404, 'Deposit not found')
        if (dep.client_id && String(dep.client_id) !== String(inv.client_id)) {
          throw new DepositHttpError(400, 'Deposit milik pelanggan lain')
        }

        const depRemaining = toCents(String(dep.amount)) - toCents(String(dep.allocated_amount))
        if (depRemaining <= 0n) throw new DepositHttpError(400, 'Deposit sudah dialokasikan')

        const paidRows = await tx.execute(sql`
          select coalesce(sum(amount + discount_amount), 0) as total
          from payments_received
          where invoice_id = ${body.invoiceId} and tenant_id = ${tenant.tenantId} and voided_at is null
        `)
        const paidEffBefore = toCents(String((paidRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
        const invRemaining = toCents(String(inv.grand_total)) - toCents(String(inv.credited_amount)) - paidEffBefore
        if (invRemaining <= 0n) throw new DepositHttpError(400, 'Invoice sudah lunas')

        let amt: bigint
        if (body.amount !== undefined) {
          const amtStr = String(body.amount)
          if (!isScale2Money(amtStr) || toCents(amtStr) <= 0n) throw new DepositHttpError(400, 'Amount must be positive with at most 2 decimal places')
          amt = toCents(amtStr)
        } else {
          amt = depRemaining < invRemaining ? depRemaining : invRemaining
        }
        if (amt > depRemaining) throw new DepositHttpError(400, `Melebihi sisa deposit (${fromCents(depRemaining)})`)
        if (amt > invRemaining) throw new DepositHttpError(400, `Melebihi sisa invoice (${fromCents(invRemaining)})`)

        const paymentNumber = await nextDocumentNumber(tx, tenant.tenantId, 'payment')
        const [payment] = await tx.insert(paymentsReceived).values({
          tenantId: tenant.tenantId,
          paymentNumber,
          invoiceId: body.invoiceId,
          receivedBy: authUser.id,
          amount: fromCents(amt),
          paymentDate: new Date(`${allocDate}T00:00:00`),
          paymentMethod: 'deposit',
          referenceNumber: `Deposit ${depositId.slice(0, 8)}`,
          discountAmount: '0.00',
          fxDiffAmount: '0.00',
        }).returning()

        const [allocation] = await tx.insert(financeDepositAllocations).values({
          tenantId: tenant.tenantId,
          depositId,
          invoiceId: body.invoiceId,
          paymentId: payment.id,
          amount: fromCents(amt),
          createdBy: authUser.id,
        }).returning()

        const newAllocated = toCents(String(dep.allocated_amount)) + amt
        const [updatedDep] = await tx.update(financeDeposits).set({
          allocatedAmount: fromCents(newAllocated),
          isAllocated: newAllocated >= toCents(String(dep.amount)),
          updatedAt: new Date(),
        }).where(and(eq(financeDeposits.id, depositId), eq(financeDeposits.tenantId, tenant.tenantId))).returning()

        // Alokasi ke cicilan termin (urutan jatuh tempo) + hitung ulang saldo/status.
        const instRows = await tx.select().from(invoiceInstallments)
          .where(and(eq(invoiceInstallments.invoiceId, body.invoiceId), eq(invoiceInstallments.tenantId, tenant.tenantId)))
          .orderBy(invoiceInstallments.dueDate)
        let remainingAlloc = amt
        for (const inst of instRows) {
          if (remainingAlloc <= 0n) break
          const owed = toCents(inst.amount) - toCents(inst.paidAmount)
          if (owed <= 0n) continue
          const applied = owed < remainingAlloc ? owed : remainingAlloc
          await tx.update(invoiceInstallments)
            .set({ paidAmount: fromCents(toCents(inst.paidAmount) + applied) })
            .where(eq(invoiceInstallments.id, inst.id))
          remainingAlloc -= applied
        }
        await tx.execute(sql`
          with s as (
            select coalesce(sum(amount), 0)::numeric as total,
                   coalesce(sum(amount + discount_amount), 0)::numeric as effective_total
            from payments_received
            where invoice_id = ${body.invoiceId} and voided_at is null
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
          where i.id = ${body.invoiceId} and i.tenant_id = ${tenant.tenantId} and i.deleted_at is null
        `)

        const titipanAccountId = await resolveTitipanAccountId(tx, tenant.tenantId)
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: allocDate,
          sourceType: 'deposit_allocation',
          sourceId: allocation.id,
          sourceNumber: paymentNumber,
          memo: `Alokasi deposit ke ${String(inv.invoice_number)}`,
          lines: [
            { accountId: titipanAccountId, debitCents: amt, clientId: String(inv.client_id), description: `Pelepasan titipan — alokasi deposit ${paymentNumber}` },
            { accountType: 'receivable' as const, creditCents: amt, clientId: String(inv.client_id), description: `Alokasi deposit ${paymentNumber}` },
          ],
        })

        // Pengakuan PPN skema kas prorata pembayaran efektif (termasuk via deposit).
        const cashRows = await tx.execute(sql`
          select coalesce(sum(it.tax_amount), 0) as total
          from invoice_items it
          join finance_tax_codes tc on tc.id = it.tax_code_id and tc.cash_basis = true
          where it.invoice_id = ${body.invoiceId}
        `)
        const cashBasisTaxTotal = toCents(String((cashRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
        if (cashBasisTaxTotal > 0n) {
          await ensureDefaultAccounts(tx, tenant.tenantId)
          const dRows = await tx.execute(sql`
            select id from accounts where tenant_id = ${tenant.tenantId} and code = '2112' and is_active = true limit 1
          `)
          const deferredAccountId = (dRows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
          if (!deferredAccountId) throw new JournalPostingError(400, 'Akun PPN Ditangguhkan (2112) tidak ditemukan/aktif')
          const grandTarget = toCents(String(inv.grand_total)) - toCents(String(inv.credited_amount))
          const paidEffAfter = paidEffBefore + amt
          const targetRecognized = grandTarget > 0n ? divRoundHalfUp(cashBasisTaxTotal * paidEffAfter, grandTarget) : cashBasisTaxTotal
          const cappedTarget = targetRecognized > cashBasisTaxTotal ? cashBasisTaxTotal : targetRecognized
          const alreadyRows = await tx.execute(sql`
            select coalesce(sum(jl.debit), 0) as total
            from journal_lines jl
            join journal_entries je on je.id = jl.journal_entry_id
            where je.tenant_id = ${tenant.tenantId} and je.source_type = 'invoice_cash_tax' and je.source_number = ${String(inv.invoice_number)}
              and jl.account_id = ${deferredAccountId} and je.reversal_of_id is null
          `)
          const alreadyRecognized = toCents(String((alreadyRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
          const recognizeNow = cappedTarget - alreadyRecognized
          if (recognizeNow > 0n) {
            await postJournalEntry(tx, tenant.tenantId, authUser.id, {
              entryDate: allocDate,
              sourceType: 'invoice_cash_tax',
              sourceId: payment.id,
              sourceNumber: String(inv.invoice_number),
              memo: `Pengakuan PPN skema kas ${String(inv.invoice_number)}`,
              lines: [
                { accountId: deferredAccountId, debitCents: recognizeNow, description: `PPN skema kas diakui ${String(inv.invoice_number)}` },
                { accountType: 'tax_payable' as const, creditCents: recognizeNow, description: `PPN skema kas diakui ${String(inv.invoice_number)}` },
              ],
            })
          }
        }

        return { allocation, payment, deposit: updatedDep }
      })
      await recordAudit(c, tenant.tenantId, {
        action: 'finance_deposit.allocate', module: 'finance', recordId: depositId,
        newValues: { invoiceId: body.invoiceId, amount: result.allocation.amount, paymentNumber: result.payment.paymentNumber },
      })
      return c.json({
        allocation: result.allocation,
        payment: result.payment,
        deposit: withRemaining(result.deposit as unknown as Record<string, unknown>),
      }, 201)
    } catch (err) {
      if (err instanceof DepositHttpError) return c.json({ error: err.message }, err.status)
      if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
      if ((err as { code?: string })?.code === '23505') return c.json({ error: 'Jurnal untuk peristiwa ini sudah tercatat' }, 409)
      throw err
    }
  })

  r.delete('/:id', async (c) => {
    const tenant = c.get('tenant')
    const id = c.req.param('id')
    try {
      const deleted = await db.transaction(async (tx) => {
        const rows = await tx.execute(sql`
          select id, allocated_amount from finance_deposits
          where id = ${id} and tenant_id = ${tenant.tenantId}
          for update
        `)
        const existing = (rows as unknown as Array<Record<string, unknown>>)[0]
        if (!existing) throw new DepositHttpError(404, 'Deposit not found')
        if (toCents(String(existing.allocated_amount)) > 0n) {
          throw new DepositHttpError(409, 'Deposit yang sudah dialokasikan tidak dapat dihapus; void pembayaran alokasinya terlebih dahulu')
        }
        const [row] = await tx.delete(financeDeposits)
          .where(and(eq(financeDeposits.id, id), eq(financeDeposits.tenantId, tenant.tenantId)))
          .returning()
        return row
      })
      return c.json({ message: 'Deleted', deposit: deleted })
    } catch (err) {
      if (err instanceof DepositHttpError) return c.json({ error: err.message }, err.status)
      throw err
    }
  })

  return r
})()
export const financeTaxCodesRouter = buildEntityRouter(ENTITIES[2])
export const financePayrollComponentsRouter = buildEntityRouter(ENTITIES[3])
export const financeCompensationsRouter = buildEntityRouter(ENTITIES[4])
export const financeBusinessCasesRouter = buildEntityRouter(ENTITIES[5])
export const financeRisksRouter = buildEntityRouter(ENTITIES[6])
