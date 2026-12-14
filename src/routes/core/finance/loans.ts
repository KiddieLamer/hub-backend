import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, asc, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { loans, loanInstallments, accounts } from '../../../db/schema'
import { toCents, fromCents, divRoundHalfUp } from '../../../lib/money'
import { recordAudit } from '../../../lib/audit'
import { postJournalEntry, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

function httpError(status: 400 | 404 | 409, message: string) {
  const e = new Error(message) as Error & { status: number }
  e.status = status
  return e
}

export const loansRouter = new Hono<{ Variables: Variables }>()
loansRouter.use('*', authMiddleware)
loansRouter.use('*', tenantMiddleware)
loansRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*' && c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
  await next()
})
loansRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

const createLoanSchema = z.object({
  name: z.string().min(1).max(255),
  principal: z.string().regex(/^\d+(\.\d{1,2})?$/),
  annualRate: z.number().min(0).max(1000),
  termMonths: z.number().int().min(1).max(600),
  startDate: z.string().min(10).max(10),
  bankAccountId: z.string().uuid(),
  loanAccountId: z.string().uuid().nullable().optional(),
})

async function resolveAccountByCode(tx: Tx, tenantId: string, code: string): Promise<string> {
  await ensureDefaultAccounts(tx, tenantId)
  const rows = await tx.execute(sql`
    select id from accounts where tenant_id = ${tenantId} and code = ${code} and is_active = true limit 1
  `)
  const id = (rows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
  if (!id) throw new JournalPostingError(400, `Akun ${code} tidak ditemukan/aktif`)
  return id
}

function buildSchedule(principalCents: bigint, annualRate: number, termMonths: number, startDate: string) {
  const monthlyRate = annualRate / 1200
  const principalFloat = Number(principalCents) / 100
  const monthlyPaymentFloat = monthlyRate > 0
    ? (principalFloat * monthlyRate) / (1 - Math.pow(1 + monthlyRate, -termMonths))
    : principalFloat / termMonths
  let balanceCents = principalCents
  const rows: Array<{ dueDate: string; principalAmount: string; interestAmount: string; totalAmount: string }> = []
  const start = new Date(`${startDate}T00:00:00Z`)
  for (let i = 1; i <= termMonths; i++) {
    const interestCents = BigInt(Math.round(Number(balanceCents) * monthlyRate))
    const isLast = i === termMonths
    const principalPart = isLast ? balanceCents : BigInt(Math.round(monthlyPaymentFloat * 100)) - interestCents
    const principalCapped = principalPart > balanceCents ? balanceCents : principalPart
    const total = principalCapped + interestCents
    balanceCents -= principalCapped
    const due = new Date(start)
    due.setUTCMonth(due.getUTCMonth() + i)
    rows.push({
      dueDate: due.toISOString().slice(0, 10),
      principalAmount: fromCents(principalCapped),
      interestAmount: fromCents(interestCents),
      totalAmount: fromCents(total),
    })
  }
  return rows
}

loansRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(loans)
    .where(and(eq(loans.tenantId, tenant.tenantId), sql`${loans.deletedAt} is null`))
  const out = []
  for (const loan of rows) {
    const insts = await db.select().from(loanInstallments).where(eq(loanInstallments.loanId, loan.id))
    const outstandingPrincipal = insts.reduce((a, i) => a + toCents(i.principalAmount) - (toCents(i.paidAmount) > toCents(i.interestAmount) ? toCents(i.paidAmount) - toCents(i.interestAmount) : 0n), 0n)
    const nextDue = insts.find((i) => toCents(i.paidAmount) < toCents(i.totalAmount))
    out.push({
      ...loan,
      outstandingPrincipal: fromCents(outstandingPrincipal < 0n ? 0n : outstandingPrincipal),
      nextDueDate: nextDue?.dueDate ?? null,
      installmentsPaid: insts.filter((i) => toCents(i.paidAmount) >= toCents(i.totalAmount)).length,
      installmentsTotal: insts.length,
    })
  }
  return c.json({ loans: out, total: out.length })
})

loansRouter.post('/', validate(createLoanSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createLoanSchema>(c, 'json')!
  try {
    const saved = await db.transaction(async (tx) => {
      const [bank] = await tx.select().from(accounts)
        .where(and(eq(accounts.id, body.bankAccountId), eq(accounts.tenantId, tenant.tenantId))).limit(1)
      if (!bank) throw httpError(404, 'Bank account not found in this tenant')
      let loanAccountId: string | null = body.loanAccountId ?? null
      if (loanAccountId) {
        const [acc] = await tx.select().from(accounts)
          .where(and(eq(accounts.id, loanAccountId), eq(accounts.tenantId, tenant.tenantId))).limit(1)
        if (!acc) throw httpError(404, 'Loan account not found in this tenant')
      }
      const [row] = await tx.insert(loans).values({
        tenantId: tenant.tenantId,
        name: body.name.trim(),
        principal: body.principal,
        annualRate: String(body.annualRate),
        termMonths: body.termMonths,
        startDate: body.startDate,
        bankAccountId: body.bankAccountId,
        loanAccountId,
        createdBy: authUser.id,
      }).returning()
      const schedule = buildSchedule(toCents(body.principal), body.annualRate, body.termMonths, body.startDate)
      await tx.insert(loanInstallments).values(schedule.map((s) => ({
        tenantId: tenant.tenantId, loanId: row.id, ...s, paidAmount: '0.00',
      })))
      return row
    })
    await recordAudit(c, tenant.tenantId, { action: 'loan.create', module: 'finance', recordId: saved.id, newValues: { name: saved.name, principal: saved.principal } })
    return c.json({ loan: saved }, 201)
  } catch (err) {
    const e = err as { status?: number; message?: string }
    if (e.status) return c.json({ error: e.message }, e.status as 400 | 404 | 409)
    throw err
  }
})

loansRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [loan] = await db.select().from(loans)
    .where(and(eq(loans.id, id), eq(loans.tenantId, tenant.tenantId), sql`${loans.deletedAt} is null`)).limit(1)
  if (!loan) return c.json({ error: 'Loan not found' }, 404)
  const installments = await db.select().from(loanInstallments)
    .where(eq(loanInstallments.loanId, id)).orderBy(asc(loanInstallments.dueDate))
  return c.json({ loan, installments })
})

const disburseSchema = z.object({ date: z.string().optional() })
loansRouter.post('/:id/disburse', validate(disburseSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof disburseSchema>(c, 'json')!
  try {
    const loan = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, disbursed_at, principal, bank_account_id, loan_account_id from loans
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const found = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
      if (!found) throw httpError(404, 'Loan not found')
      if (found.disbursed_at) throw httpError(409, 'Pinjaman sudah dicairkan')
      const principalCents = toCents(String(found.principal))
      const loanAccountId = (found.loan_account_id as string | null) ?? await resolveAccountByCode(tx, tenant.tenantId, '2105')
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: (body.date ? new Date(body.date) : new Date()).toISOString().slice(0, 10),
        sourceType: 'loan_disbursement',
        sourceId: id,
        memo: 'Pencairan pinjaman bank',
        lines: [
          { accountId: String(found.bank_account_id), debitCents: principalCents, description: 'Pencairan pinjaman' },
          { accountId: loanAccountId, creditCents: principalCents, description: 'Hutang pinjaman bank' },
        ],
      })
      const [out] = await tx.update(loans).set({ disbursedAt: new Date(), loanAccountId, updatedAt: new Date() }).where(eq(loans.id, id)).returning()
      return out
    })
    return c.json({ loan })
  } catch (err) {
    const e = err as { status?: number; message?: string }
    if (e.status) return c.json({ error: e.message }, e.status as 400 | 404 | 409)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const payInstallmentSchema = z.object({ date: z.string().optional(), method: z.string().max(50).optional() })
loansRouter.post('/:id/installments/:instId/pay', validate(payInstallmentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, instId } = c.req.param()
  const body = getValidated<typeof payInstallmentSchema>(c, 'json')!
  try {
    const result = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, disbursed_at, bank_account_id, loan_account_id from loans
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const loan = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
      if (!loan) throw httpError(404, 'Loan not found')
      if (!loan.disbursed_at) throw httpError(409, 'Pinjaman belum dicairkan')
      const [inst] = await tx.select().from(loanInstallments)
        .where(and(eq(loanInstallments.id, instId), eq(loanInstallments.loanId, id))).limit(1)
      if (!inst) throw httpError(404, 'Installment not found')
      if (toCents(inst.paidAmount) >= toCents(inst.totalAmount)) throw httpError(409, 'Cicilan sudah lunas')
      const loanAccountId = (loan.loan_account_id as string | null) ?? await resolveAccountByCode(tx, tenant.tenantId, '2105')
      const interestAccountId = await resolveAccountByCode(tx, tenant.tenantId, '6106')
      const principalCents = toCents(inst.principalAmount)
      const interestCents = toCents(inst.interestAmount)
      const totalCents = toCents(inst.totalAmount)
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: (body.date ? new Date(body.date) : new Date()).toISOString().slice(0, 10),
        sourceType: 'loan_installment_payment',
        sourceId: inst.id,
        memo: `Cicilan pinjaman ${String(inst.dueDate).slice(0, 10)}`,
        lines: [
          ...(principalCents > 0n ? [{ accountId: loanAccountId, debitCents: principalCents, description: 'Pokok pinjaman' }] : []),
          ...(interestCents > 0n ? [{ accountId: interestAccountId, debitCents: interestCents, description: 'Bunga pinjaman' }] : []),
          { accountId: String(loan.bank_account_id), creditCents: totalCents, description: 'Pembayaran cicilan pinjaman' },
        ],
      })
      const [updated] = await tx.update(loanInstallments)
        .set({ paidAmount: inst.totalAmount, paidAt: new Date() })
        .where(eq(loanInstallments.id, instId)).returning()
      return updated
    })
    return c.json({ installment: result })
  } catch (err) {
    const e = err as { status?: number; message?: string }
    if (e.status) return c.json({ error: e.message }, e.status as 400 | 404 | 409)
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

loansRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [existing] = await db.select().from(loans)
    .where(and(eq(loans.id, id), eq(loans.tenantId, tenant.tenantId), sql`${loans.deletedAt} is null`)).limit(1)
  if (!existing) return c.json({ error: 'Loan not found' }, 404)
  if (existing.disbursedAt) return c.json({ error: 'Pinjaman yang sudah dicairkan tidak dapat dihapus' }, 409)
  await db.update(loans).set({ deletedAt: new Date() }).where(eq(loans.id, id))
  return c.json({ message: 'Loan deleted' })
})
