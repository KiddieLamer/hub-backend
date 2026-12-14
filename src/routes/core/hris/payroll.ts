import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { eq, and, desc, isNull, sql, SQL, count } from 'drizzle-orm'
import { db } from '../../../db'
import { payrollProfiles, payrolls, payrollItems, payrollWorkEntries, payrollAttachments, tenantMembers, users, hrContracts, attendances, leaveRequests, leaveTypes, overtimeRequests } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAuditTx } from '../../../lib/audit'
import { fromCents, toCents } from '../../../lib/money'
import { postJournalEntry, reverseJournalEntry, findEntryBySource, JournalPostingError } from '../../../lib/journal'

type Variables = AuthVariables & TenantVariables

const payrollRouter = new Hono<{ Variables: Variables }>()
payrollRouter.use('*', authMiddleware)
payrollRouter.use('*', tenantMiddleware)
payrollRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
payrollRouter.use('*', requireModuleAccess('hris:read', 'hris:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class PayrollError extends Error {
  status: 400 | 403 | 404 | 409
  constructor(status: 400 | 403 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: Context) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

function isPrivileged(c: Context): boolean {
  const user = c.get('user') as { platformRole?: string }
  const tenant = c.get('tenant') as { tenantRole?: string }
  return user?.platformRole === 'hub-admin' || tenant?.tenantRole === 'owner' || tenant?.tenantRole === 'admin'
}

/** Nominal masuk sebagai string skala-2 (tanpa float di jalur hitung). */
const moneyString = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Nominal harus desimal skala-2')

function computeNetCents(basic: string, allowances: string, deductions: string): bigint {
  return toCents(basic) + toCents(allowances) - toCents(deductions)
}

type LockedPayroll = {
  id: string; userId: string; periodMonth: number; periodYear: number
  basicSalary: string; totalAllowances: string; totalDeductions: string; netSalary: string; status: string
}

async function lockPayrollRow(tx: Tx, tenantId: string, id: string): Promise<LockedPayroll | null> {
  const rows = await tx.execute(sql`
    select id, user_id, period_month, period_year, basic_salary, total_allowances,
           total_deductions, net_salary, status
    from payrolls
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return {
    id: String(r.id), userId: String(r.user_id),
    periodMonth: Number(r.period_month), periodYear: Number(r.period_year),
    basicSalary: String(r.basic_salary), totalAllowances: String(r.total_allowances),
    totalDeductions: String(r.total_deductions), netSalary: String(r.net_salary),
    status: String(r.status),
  }
}

function todayWIB(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date())
}

/**
 * Jurnal payroll saat paid (P2-hris-audit): Dr Beban Gaji (gross) /
 * Cr Kas (net) / Cr Hutang Gaji (deductions), dalam transaksi yang sama —
 * kegagalan posting membatalkan transisi paid secara atomik. Baris nol
 * dilewati karena postJournalEntry mensyaratkan tepat satu sisi > 0.
 */
async function postPayrollJournal(tx: Tx, tenantId: string, userId: string, row: LockedPayroll) {
  const grossCents = toCents(row.basicSalary) + toCents(row.totalAllowances)
  if (grossCents <= 0n) return
  const netCents = toCents(row.netSalary)
  const deductionCents = toCents(row.totalDeductions)
  const periodLabel = `${row.periodYear}-${String(row.periodMonth).padStart(2, '0')}`

  // Hutang gaji wajib ke akun 2103 secara eksplisit — resolusi per tipe akan
  // memilih Hutang Usaha (2102) yang lebih dulu urut kode. Akun 2103 tidak
  // aktif/tidak ada → gagalkan posting agar paid ikut rollback.
  let salaryPayableId: string | undefined
  if (deductionCents > 0n) {
    const { ensureDefaultAccounts } = await import('../../../lib/journal')
    await ensureDefaultAccounts(tx, tenantId)
    const rows = await tx.execute(sql`
      select id from accounts
      where tenant_id = ${tenantId} and code = '2103' and is_active = true
      limit 1
    `)
    salaryPayableId = (rows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
    if (!salaryPayableId) throw new JournalPostingError(400, 'Akun Hutang Gaji (2103) tidak ditemukan/aktif')
  }

  await postJournalEntry(tx, tenantId, userId, {
    entryDate: todayWIB(),
    sourceType: 'payroll_paid',
    sourceId: row.id,
    sourceNumber: `PAYROLL-${periodLabel}`,
    memo: `Gaji ${periodLabel}`,
    lines: [
      { accountType: 'expense', debitCents: grossCents, description: `Beban gaji ${periodLabel}` },
      ...(netCents > 0n ? [{ accountType: 'cash' as const, creditCents: netCents, description: `Gaji ${periodLabel}` }] : []),
      ...(deductionCents > 0n ? [{ accountId: salaryPayableId as string, creditCents: deductionCents, description: `Potongan gaji ${periodLabel}` }] : []),
    ],
  })
}

const payrollProfileSchema = z.object({
  basicSalary: moneyString,
  bankName: z.string().max(50).optional(),
  bankAccountNumber: z.string().max(50).optional(),
  ptkpStatus: z.string().max(10).default('TK/0'),
  npwpNumber: z.string().max(50).optional(),
  bpjsTkNumber: z.string().max(50).optional(),
  bpjsKesNumber: z.string().max(50).optional(),
  isBpjsTkActive: z.boolean().default(true),
  isBpjsKesActive: z.boolean().default(true),
})

// Payroll Profile
payrollRouter.get('/profile', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const profile = await db.query.payrollProfiles.findFirst({
    where: and(eq(payrollProfiles.tenantId, tenant.tenantId), eq(payrollProfiles.userId, authUser.id), isNull(payrollProfiles.deletedAt)),
  })
  return c.json({ profile })
})

payrollRouter.post('/profile', validate(payrollProfileSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof payrollProfileSchema>(c, 'json')!

  const saved = await db.transaction(async (tx) => {
    const existing = await tx.query.payrollProfiles.findFirst({
      where: and(eq(payrollProfiles.tenantId, tenant.tenantId), eq(payrollProfiles.userId, authUser.id), isNull(payrollProfiles.deletedAt)),
    })
    const values = {
      basicSalary: body.basicSalary,
      bankName: body.bankName,
      bankAccountNumber: body.bankAccountNumber,
      ptkpStatus: body.ptkpStatus,
      npwpNumber: body.npwpNumber,
      bpjsTkNumber: body.bpjsTkNumber,
      bpjsKesNumber: body.bpjsKesNumber,
      isBpjsTkActive: body.isBpjsTkActive,
      isBpjsKesActive: body.isBpjsKesActive,
    }
    // Payload audit tanpa data rekening.
    const auditValues = { basicSalary: body.basicSalary, ptkpStatus: body.ptkpStatus }
    if (existing) {
      const [updated] = await tx.update(payrollProfiles)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(payrollProfiles.id, existing.id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll_profile.upsert', module: 'hris', recordId: existing.id, newValues: auditValues,
      }, auditMeta(c))
      return updated
    }
    const [profile] = await tx.insert(payrollProfiles).values({
      tenantId: tenant.tenantId,
      userId: authUser.id,
      ...values,
    }).returning()
    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'payroll_profile.upsert', module: 'hris', recordId: profile.id, newValues: auditValues,
    }, auditMeta(c))
    return profile
  })

  return c.json({ profile: saved })
})

/** Resolusi wage Q8: eksplisit > kontrak open > profil. Null bila tidak ada sumber. */
async function resolveWage(tx: Tx, tenantId: string, userId: string, explicit?: string): Promise<string | null> {
  if (explicit) return explicit
  const contract = await tx.query.hrContracts.findFirst({
    where: and(
      eq(hrContracts.tenantId, tenantId),
      eq(hrContracts.userId, userId),
      eq(hrContracts.status, 'open'),
      isNull(hrContracts.deletedAt),
    ),
    columns: { wageBasic: true },
  })
  if (contract) return String(contract.wageBasic)
  const profile = await tx.query.payrollProfiles.findFirst({
    where: and(
      eq(payrollProfiles.tenantId, tenantId),
      eq(payrollProfiles.userId, userId),
      isNull(payrollProfiles.deletedAt),
    ),
    columns: { basicSalary: true },
  })
  return profile ? String(profile.basicSalary) : null
}

function ymdOf(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

function workingDaysBetween(startYmd: string, endYmd: string): number {
  const parse = (v: string) => {
    const [y, m, d] = v.slice(0, 10).split('-').map(Number)
    return Date.UTC(y, (m || 1) - 1, d || 1)
  }
  let ms = parse(startYmd)
  const end = parse(endYmd)
  let count = 0
  while (ms <= end) {
    const day = new Date(ms).getUTCDay()
    if (day >= 1 && day <= 5) count += 1
    ms += 86_400_000
  }
  return count
}

class SkipGenerate extends Error {
  constructor(message: string) { super(message) }
}

const createPayrollSchema = z.object({
  periodMonth: z.number().int().min(1).max(12),
  periodYear: z.number().int().min(2000),
  // Q8: kontrak kerja menjadi sumber wage bila basicSalary tidak dikirim.
  basicSalary: moneyString.optional(),
  totalAllowances: moneyString.default('0.00'),
  totalDeductions: moneyString.default('0.00'),
  // P1: admin/owner boleh membuat untuk karyawan lain (divalidasi membership).
  userId: z.string().uuid().optional(),
})

payrollRouter.post('/', validate(createPayrollSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createPayrollSchema>(c, 'json')!

  const targetUserId = body.userId ?? authUser.id
  if (targetUserId !== authUser.id && !isPrivileged(c)) {
    return c.json({ error: 'Hanya admin yang dapat membuat payroll untuk karyawan lain' }, 403)
  }

  try {
    const payroll = await db.transaction(async (tx) => {
      if (targetUserId !== authUser.id) {
        const member = await tx.query.tenantMembers.findFirst({
          where: and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, targetUserId)),
          columns: { userId: true },
        })
        if (!member) throw new PayrollError(404, 'User not found in this tenant')
      }

      // Resolusi wage (Q8): body > kontrak open > profil. Snapshot disimpan
      // ke kolom payroll saat draft dibuat.
      const basicSalary = await resolveWage(tx, tenant.tenantId, targetUserId, body.basicSalary)
      if (!basicSalary) {
        throw new PayrollError(400, 'basicSalary wajib diisi atau kontrak open/profil payroll tidak ditemukan')
      }

      const netCents = computeNetCents(basicSalary, body.totalAllowances, body.totalDeductions)
      if (netCents < 0n) throw new PayrollError(400, 'Deductions melebihi basic salary + allowances')

      const [row] = await tx.insert(payrolls).values({
        tenantId: tenant.tenantId,
        userId: targetUserId,
        periodMonth: body.periodMonth,
        periodYear: body.periodYear,
        basicSalary,
        totalAllowances: body.totalAllowances,
        totalDeductions: body.totalDeductions,
        netSalary: fromCents(netCents),
        status: 'draft',
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.create', module: 'hris', recordId: row.id,
        newValues: {
          userId: targetUserId, periodMonth: body.periodMonth, periodYear: body.periodYear,
          basicSalary: body.basicSalary, totalAllowances: body.totalAllowances,
          totalDeductions: body.totalDeductions, netSalary: fromCents(netCents), status: 'draft',
        },
      }, auditMeta(c))
      return row
    })
    return c.json({ payroll }, 201)
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Payroll untuk user dan periode ini sudah ada' }, 409)
    }
    throw e
  }
})

const generatePayrollSchema = z.object({
  periodMonth: z.number().int().min(1).max(12),
  periodYear: z.number().int().min(2000),
  userId: z.string().uuid().optional(),
})

/**
 * Generate payslip draft + work entries dari data periode (padanan
 * Work Entries Odoo): kehadiran dari attendances, cuti disetujui
 * dari leave_requests (dibelah berbayar/tidak), lembur disetujui
 * dari overtime_requests. Komponen lembur & potongan cuti tak
 * berbayar otomatis menjadi item payslip.
 */
payrollRouter.post('/generate', validate(generatePayrollSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof generatePayrollSchema>(c, 'json')!

  if (!body.userId && !isPrivileged(c)) {
    return c.json({ error: 'Hanya admin yang dapat men-generate payroll seluruh karyawan' }, 403)
  }
  if (body.userId && body.userId !== authUser.id && !isPrivileged(c)) {
    return c.json({ error: 'Hanya admin yang dapat membuat payroll untuk karyawan lain' }, 403)
  }

  const pad = (n: number) => String(n).padStart(2, '0')
  const periodStart = `${body.periodYear}-${pad(body.periodMonth)}-01`
  const periodEnd = ymdOf(Date.UTC(body.periodYear, body.periodMonth, 0))
  const workingDaysInMonth = workingDaysBetween(periodStart, periodEnd)

  let targetIds: string[] = []
  if (body.userId) {
    targetIds = [body.userId]
  } else {
    const [contractUsers, profileUsers] = await Promise.all([
      db.select({ userId: hrContracts.userId }).from(hrContracts)
        .where(and(eq(hrContracts.tenantId, tenant.tenantId), eq(hrContracts.status, 'open'), isNull(hrContracts.deletedAt))),
      db.select({ userId: payrollProfiles.userId }).from(payrollProfiles)
        .where(and(eq(payrollProfiles.tenantId, tenant.tenantId), isNull(payrollProfiles.deletedAt))),
    ])
    targetIds = [...new Set([...contractUsers, ...profileUsers].map((r) => String(r.userId)))]
  }

  const created: Array<{ userId: string; payrollId: string; workEntries: number; items: number }> = []
  const skipped: Array<{ userId: string; reason: string }> = []

  for (const targetUserId of targetIds) {
    try {
      const result = await db.transaction(async (tx) => {
        const member = await tx.query.tenantMembers.findFirst({
          where: and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, targetUserId)),
          columns: { userId: true },
        })
        if (!member && targetUserId !== authUser.id) throw new SkipGenerate('bukan member tenant')

        const existing = await tx.query.payrolls.findFirst({
          where: and(eq(payrolls.tenantId, tenant.tenantId), eq(payrolls.userId, targetUserId), eq(payrolls.periodMonth, body.periodMonth), eq(payrolls.periodYear, body.periodYear), isNull(payrolls.deletedAt)),
          columns: { id: true },
        })
        if (existing) throw new SkipGenerate('payroll periode ini sudah ada')

        const basicSalary = await resolveWage(tx, tenant.tenantId, targetUserId)
        if (!basicSalary) throw new SkipGenerate('tidak ada sumber wage (kontrak open/profil)')

        const [payroll] = await tx.insert(payrolls).values({
          tenantId: tenant.tenantId, userId: targetUserId,
          periodMonth: body.periodMonth, periodYear: body.periodYear,
          basicSalary, totalAllowances: '0.00', totalDeductions: '0.00', netSalary: basicSalary,
          status: 'draft',
        }).returning()

        const entries: Array<typeof payrollWorkEntries.$inferInsert> = []
        const attRows = await tx.select({ d: attendances.attendanceDate }).from(attendances)
          .where(and(eq(attendances.tenantId, tenant.tenantId), eq(attendances.userId, targetUserId), sql`${attendances.attendanceDate} between ${periodStart} and ${periodEnd}`, sql`${attendances.checkInTime} is not null`, isNull(attendances.deletedAt)))
        for (const r of attRows) {
          entries.push({ tenantId: tenant.tenantId, payrollId: payroll.id, userId: targetUserId, workType: 'attendance', workDate: String(r.d).slice(0, 10), durationDays: '1.00', durationHours: '0.00' })
        }

        const leaveRows = await tx.select({
          startDate: leaveRequests.startDate, endDate: leaveRequests.endDate, isPaid: leaveTypes.isPaid,
        }).from(leaveRequests)
          .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
          .where(and(eq(leaveRequests.tenantId, tenant.tenantId), eq(leaveRequests.userId, targetUserId), eq(leaveRequests.status, 'approved'), isNull(leaveRequests.deletedAt), sql`${leaveRequests.startDate} <= ${periodEnd}`, sql`${leaveRequests.endDate} >= ${periodStart}`))
        let unpaidDays = 0
        for (const lr of leaveRows) {
          const from = String(lr.startDate).slice(0, 10) < periodStart ? periodStart : String(lr.startDate).slice(0, 10)
          const to = String(lr.endDate).slice(0, 10) > periodEnd ? periodEnd : String(lr.endDate).slice(0, 10)
          const days = workingDaysBetween(from, to)
          if (days <= 0) continue
          entries.push({ tenantId: tenant.tenantId, payrollId: payroll.id, userId: targetUserId, workType: lr.isPaid ? 'leave_paid' : 'leave_unpaid', workDate: from, durationDays: String(days), durationHours: '0.00' })
          if (!lr.isPaid) unpaidDays += days
        }

        const otRows = await tx.select().from(overtimeRequests)
          .where(and(eq(overtimeRequests.tenantId, tenant.tenantId), eq(overtimeRequests.userId, targetUserId), eq(overtimeRequests.status, 'approved'), sql`${overtimeRequests.overtimeDate} between ${periodStart} and ${periodEnd}`, isNull(overtimeRequests.deletedAt)))
        const basicCents = toCents(basicSalary)
        let overtimeCents = 0n
        let overtimeHours = 0
        for (const ot of otRows) {
          const hours = Number(ot.totalHours)
          overtimeHours += hours
          const amt = ot.amount != null
            ? toCents(ot.amount)
            : BigInt(Math.round((Number(basicCents) / 173) * hours * Number(ot.multiplierRate ?? '1.5')))
          overtimeCents += amt
          entries.push({ tenantId: tenant.tenantId, payrollId: payroll.id, userId: targetUserId, workType: 'overtime', workDate: String(ot.overtimeDate).slice(0, 10), durationDays: '0.00', durationHours: String(hours.toFixed(2)), amount: fromCents(amt) })
        }

        if (entries.length > 0) {
          await tx.insert(payrollWorkEntries).values(entries)
        }

        const allowanceCents = overtimeCents
        let deductionCents = 0n
        if (unpaidDays > 0 && workingDaysInMonth > 0) {
          deductionCents = BigInt(Math.round((Number(basicCents) / workingDaysInMonth) * unpaidDays))
        }
        const itemsToInsert: Array<typeof payrollItems.$inferInsert> = []
        if (allowanceCents > 0n) {
          itemsToInsert.push({ tenantId: tenant.tenantId, payrollId: payroll.id, itemType: 'allowance', itemName: `Lembur (${Number(overtimeHours.toFixed(2))} jam)`, amount: fromCents(allowanceCents), source: 'work_entry' })
        }
        if (deductionCents > 0n) {
          itemsToInsert.push({ tenantId: tenant.tenantId, payrollId: payroll.id, itemType: 'deduction', itemName: 'Potongan cuti tidak berbayar', amount: fromCents(deductionCents), source: 'work_entry' })
        }
        if (itemsToInsert.length > 0) {
          await tx.insert(payrollItems).values(itemsToInsert)
        }

        const netCents = computeNetCents(basicSalary, fromCents(allowanceCents), fromCents(deductionCents))
        if (netCents < 0n) throw new SkipGenerate('potongan melebihi gaji')
        await tx.update(payrolls)
          .set({ totalAllowances: fromCents(allowanceCents), totalDeductions: fromCents(deductionCents), netSalary: fromCents(netCents) })
          .where(eq(payrolls.id, payroll.id))

        await recordAuditTx(tx, tenant.tenantId, authUser.id, {
          action: 'payroll.generate', module: 'hris', recordId: payroll.id,
          newValues: { userId: targetUserId, periodMonth: body.periodMonth, periodYear: body.periodYear, workEntries: entries.length, items: itemsToInsert.length, netSalary: fromCents(netCents) },
        }, auditMeta(c))
        return { userId: targetUserId, payrollId: payroll.id, workEntries: entries.length, items: itemsToInsert.length }
      })
      created.push(result)
    } catch (e) {
      if (e instanceof SkipGenerate) skipped.push({ userId: targetUserId, reason: e.message })
      else throw e
    }
  }

  return c.json({ created, skipped, periodMonth: body.periodMonth, periodYear: body.periodYear })
})

function canAccessPayroll(c: Context, row: { userId: string }): boolean {
  const authUser = c.get('user') as { id: string }
  return row.userId === authUser.id || isPrivileged(c)
}

const workEntrySchema = z.object({
  workType: z.enum(['attendance', 'leave_paid', 'leave_unpaid', 'overtime']),
  workDate: z.string().min(10).max(10),
  durationDays: z.number().min(0).default(0),
  durationHours: z.number().min(0).default(0),
  amount: moneyString.optional(),
})

payrollRouter.post('/:id/work-entries', validate(workEntrySchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof workEntrySchema>(c, 'json')!
  try {
    const entryCreated = await db.transaction(async (tx) => {
      const row = await lockPayrollRow(tx, tenant.tenantId, id)
      if (!row || !canAccessPayroll(c, row)) throw new PayrollError(404, 'Payroll not found')
      if (row.status !== 'draft') throw new PayrollError(409, 'Work entry hanya dapat diubah pada payslip draft')
      const [entry] = await tx.insert(payrollWorkEntries).values({
        tenantId: tenant.tenantId, payrollId: id, userId: row.userId,
        workType: body.workType, workDate: body.workDate.slice(0, 10),
        durationDays: String(body.durationDays), durationHours: String(body.durationHours),
        amount: body.amount ?? null,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.work_entry_create', module: 'hris', recordId: entry.id,
        newValues: { payrollId: id, workType: body.workType, workDate: body.workDate },
      }, auditMeta(c))
      return entry
    })
    return c.json({ workEntry: entryCreated }, 201)
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

payrollRouter.delete('/work-entries/:entryId', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { entryId } = c.req.param()
  try {
    await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, payroll_id, user_id from payroll_work_entries
        where id = ${entryId} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const entry = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
      if (!entry) throw new PayrollError(404, 'Work entry not found')
      const row = await lockPayrollRow(tx, tenant.tenantId, String(entry.payroll_id))
      if (!row || !canAccessPayroll(c, row)) throw new PayrollError(404, 'Payroll not found')
      if (row.status !== 'draft') throw new PayrollError(409, 'Work entry hanya dapat dihapus pada payslip draft')
      await tx.delete(payrollWorkEntries).where(eq(payrollWorkEntries.id, entryId))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.work_entry_delete', module: 'hris', recordId: entryId,
        oldValues: { payrollId: String(entry.payroll_id) },
      }, auditMeta(c))
    })
    return c.json({ message: 'Work entry deleted' })
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

/**
 * Compute payslip (padanan tombol Compute Odoo): hitung ulang
 * komponen otomatis dari work entries + attachments aktif.
 * Item manual (source='manual') tidak disentuh.
 */
payrollRouter.post('/:id/compute', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  try {
    const result = await db.transaction(async (tx) => {
      const row = await lockPayrollRow(tx, tenant.tenantId, id)
      if (!row || !canAccessPayroll(c, row)) throw new PayrollError(404, 'Payroll not found')
      if (row.status !== 'draft') throw new PayrollError(409, 'Compute hanya dapat dijalankan pada payslip draft')

      const entries = await tx.select().from(payrollWorkEntries)
        .where(and(eq(payrollWorkEntries.payrollId, id), eq(payrollWorkEntries.tenantId, tenant.tenantId)))
      await tx.delete(payrollItems).where(and(eq(payrollItems.payrollId, id), sql`${payrollItems.source} in ('work_entry', 'attachment')`))

      const basicCents = toCents(row.basicSalary)
      let overtimeCents = 0n
      let overtimeHours = 0
      let unpaidDays = 0
      for (const e of entries) {
        if (e.workType === 'overtime') {
          overtimeHours += Number(e.durationHours)
          overtimeCents += e.amount != null
            ? toCents(e.amount)
            : BigInt(Math.round((Number(basicCents) / 173) * Number(e.durationHours) * 1.5))
        } else if (e.workType === 'leave_unpaid') {
          unpaidDays += Number(e.durationDays)
        }
      }

      const autoItems: Array<typeof payrollItems.$inferInsert> = []
      if (overtimeCents > 0n) {
        autoItems.push({ tenantId: tenant.tenantId, payrollId: id, itemType: 'allowance', itemName: `Lembur (${Number(overtimeHours.toFixed(2))} jam)`, amount: fromCents(overtimeCents), source: 'work_entry' })
      }
      const monthStart = `${row.periodYear}-${String(row.periodMonth).padStart(2, '0')}-01`
      const monthEnd = ymdOf(Date.UTC(row.periodYear, row.periodMonth, 0))
      const workingDaysInMonth = workingDaysBetween(monthStart, monthEnd)
      if (unpaidDays > 0 && workingDaysInMonth > 0) {
        const ded = BigInt(Math.round((Number(basicCents) / workingDaysInMonth) * unpaidDays))
        if (ded > 0n) autoItems.push({ tenantId: tenant.tenantId, payrollId: id, itemType: 'deduction', itemName: 'Potongan cuti tidak berbayar', amount: fromCents(ded), source: 'work_entry' })
      }

      const atts = await tx.select().from(payrollAttachments)
        .where(and(eq(payrollAttachments.tenantId, tenant.tenantId), eq(payrollAttachments.userId, row.userId), eq(payrollAttachments.status, 'active'), isNull(payrollAttachments.deletedAt), sql`${payrollAttachments.startDate} <= ${monthEnd}`))
      for (const att of atts) {
        const installment = toCents(att.installmentAmount)
        const remaining = toCents(att.remainingAmount)
        const due = installment < remaining ? installment : remaining
        if (due > 0n) {
          autoItems.push({ tenantId: tenant.tenantId, payrollId: id, itemType: 'deduction', itemName: `Pinjaman — ${att.name}`, amount: fromCents(due), source: 'attachment', attachmentId: att.id })
        }
      }

      if (autoItems.length > 0) {
        await tx.insert(payrollItems).values(autoItems)
      }

      const manualItems = await tx.select().from(payrollItems)
        .where(and(eq(payrollItems.payrollId, id), eq(payrollItems.tenantId, tenant.tenantId), eq(payrollItems.source, 'manual'), isNull(payrollItems.deletedAt)))
      const sumByType = (t: string) => manualItems.filter((i) => i.itemType === t).reduce((acc, i) => acc + toCents(i.amount), 0n)
      const allowanceCents = sumByType('allowance') + overtimeCents
      const deductionCents = sumByType('deduction')
        + autoItems.filter((i) => i.itemType === 'deduction').reduce((acc, i) => acc + toCents(i.amount), 0n)
      const netCents = computeNetCents(row.basicSalary, fromCents(allowanceCents), fromCents(deductionCents))
      if (netCents < 0n) throw new PayrollError(400, 'Potongan melebihi gaji pada hitung ulang')

      const [updated] = await tx.update(payrolls)
        .set({ totalAllowances: fromCents(allowanceCents), totalDeductions: fromCents(deductionCents), netSalary: fromCents(netCents), updatedAt: new Date() })
        .where(eq(payrolls.id, id))
        .returning()
      const allItems = await tx.query.payrollItems.findMany({
        where: and(eq(payrollItems.payrollId, id), eq(payrollItems.tenantId, tenant.tenantId), isNull(payrollItems.deletedAt)),
      })
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.compute', module: 'hris', recordId: id,
        newValues: { workEntries: entries.length, autoItems: autoItems.length, netSalary: fromCents(netCents) },
      }, auditMeta(c))
      return { payroll: updated, items: allItems, workEntries: entries }
    })
    return c.json(result)
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const attachmentSchema = z.object({
  userId: z.string().uuid(),
  name: z.string().min(1).max(255),
  totalAmount: moneyString,
  installmentAmount: moneyString,
  startDate: z.string().min(10).max(10),
  notes: z.string().max(500).optional(),
})

payrollRouter.get('/attachments', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const targetUserId = c.req.query('userId') || authUser.id
  if (targetUserId !== authUser.id && !isPrivileged(c)) {
    return c.json({ error: 'Attachments karyawan lain hanya untuk admin' }, 403)
  }
  const data = await db.query.payrollAttachments.findMany({
    where: and(eq(payrollAttachments.tenantId, tenant.tenantId), eq(payrollAttachments.userId, targetUserId), isNull(payrollAttachments.deletedAt)),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
  })
  return c.json({ attachments: data })
})

payrollRouter.post('/attachments', validate(attachmentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof attachmentSchema>(c, 'json')!
  if (body.userId !== authUser.id && !isPrivileged(c)) {
    return c.json({ error: 'Hanya admin yang dapat membuat attachment untuk karyawan lain' }, 403)
  }
  try {
    const saved = await db.transaction(async (tx) => {
      if (body.userId !== authUser.id) {
        const member = await tx.query.tenantMembers.findFirst({
          where: and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, body.userId)),
          columns: { userId: true },
        })
        if (!member) throw new PayrollError(404, 'User not found in this tenant')
      }
      const [row] = await tx.insert(payrollAttachments).values({
        tenantId: tenant.tenantId, userId: body.userId, name: body.name,
        totalAmount: body.totalAmount, installmentAmount: body.installmentAmount,
        remainingAmount: body.totalAmount, startDate: body.startDate.slice(0, 10),
        notes: body.notes ?? null, createdBy: authUser.id,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.attachment_create', module: 'hris', recordId: row.id,
        newValues: { userId: body.userId, name: body.name, totalAmount: body.totalAmount, installmentAmount: body.installmentAmount },
      }, auditMeta(c))
      return row
    })
    return c.json({ attachment: saved }, 201)
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

payrollRouter.patch('/attachments/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const [att] = await db.select().from(payrollAttachments)
    .where(and(eq(payrollAttachments.id, id), eq(payrollAttachments.tenantId, tenant.tenantId), isNull(payrollAttachments.deletedAt)))
    .limit(1)
  if (!att) return c.json({ error: 'Attachment not found' }, 404)
  if (att.userId !== authUser.id && !isPrivileged(c)) return c.json({ error: 'Attachment not found' }, 404)
  const [updated] = await db.update(payrollAttachments)
    .set({ status: 'cancelled', updatedAt: new Date() })
    .where(eq(payrollAttachments.id, id))
    .returning()
  return c.json({ attachment: updated })
})

const patchPayrollSchema = z.object({
  basicSalary: moneyString.optional(),
  totalAllowances: moneyString.optional(),
  totalDeductions: moneyString.optional(),
  status: z.enum(['processed', 'paid']).optional(),
})

const TRANSITIONS: Record<string, string[]> = {
  draft: ['processed'],
  processed: ['paid'],
}

payrollRouter.patch('/:id', validate(patchPayrollSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof patchPayrollSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockPayrollRow(tx, tenant.tenantId, id)
      if (!row) throw new PayrollError(404, 'Payroll not found')

      const hasNominal = body.basicSalary !== undefined || body.totalAllowances !== undefined || body.totalDeductions !== undefined
      const targetStatus = body.status && body.status !== row.status ? body.status : row.status

      if (targetStatus !== row.status) {
        if (!(TRANSITIONS[row.status] ?? []).includes(targetStatus)) {
          throw new PayrollError(409, `Transisi ${row.status} ke ${targetStatus} tidak diizinkan`)
        }
      }
      if (hasNominal && row.status !== 'draft') {
        throw new PayrollError(409, 'Nominal payroll hanya dapat diubah pada status draft')
      }
      if (row.status === 'paid') {
        throw new PayrollError(409, 'Payroll berstatus paid tidak dapat diubah')
      }

      const basic = body.basicSalary ?? row.basicSalary
      const allowances = body.totalAllowances ?? row.totalAllowances
      const deductions = body.totalDeductions ?? row.totalDeductions
      const netCents = computeNetCents(basic, allowances, deductions)
      if (netCents < 0n) throw new PayrollError(400, 'Deductions melebihi basic salary + allowances')

      const now = new Date()
      const [out] = await tx.update(payrolls)
        .set({
          basicSalary: basic,
          totalAllowances: allowances,
          totalDeductions: deductions,
          netSalary: fromCents(netCents),
          status: targetStatus,
          ...(targetStatus === 'processed' && row.status === 'draft' ? { approvedBy: authUser.id } : {}),
          ...(targetStatus === 'paid' ? { paidAt: now } : {}),
          updatedAt: now,
        })
        .where(eq(payrolls.id, id))
        .returning()

      // Salary attachments: sisa pinjaman berkurang sebesar potongan periode ini.
      const applyAttachmentPayments = async (sign: 1 | -1) => {
        const attItems = await tx.select().from(payrollItems)
          .where(and(eq(payrollItems.payrollId, id), eq(payrollItems.source, 'attachment')))
        for (const it of attItems) {
          if (!it.attachmentId) continue
          const amt = toCents(it.amount)
          const [att] = await tx.select().from(payrollAttachments)
            .where(and(eq(payrollAttachments.id, it.attachmentId), eq(payrollAttachments.tenantId, tenant.tenantId)))
            .limit(1)
          if (!att) continue
          const remaining = toCents(att.remainingAmount) + (sign === 1 ? -amt : amt)
          await tx.update(payrollAttachments)
            .set({
              remainingAmount: fromCents(remaining < 0n ? 0n : remaining),
              status: att.status === 'cancelled' ? 'cancelled' : remaining <= 0n ? 'completed' : 'active',
              updatedAt: new Date(),
            })
            .where(eq(payrollAttachments.id, att.id))
        }
      }

      let action = 'payroll.update'
      if (targetStatus === 'paid' && row.status === 'processed') {
        await postPayrollJournal(tx, tenant.tenantId, authUser.id, {
          ...row, basicSalary: basic, totalAllowances: allowances, totalDeductions: deductions, netSalary: fromCents(netCents),
        })
        await applyAttachmentPayments(1)
        action = 'payroll.pay'
      } else if (targetStatus === 'processed' && row.status === 'draft') {
        action = 'payroll.process'
      }

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action, module: 'hris', recordId: id,
        oldValues: { status: row.status, netSalary: row.netSalary },
        newValues: {
          status: targetStatus, basicSalary: basic, totalAllowances: allowances,
          totalDeductions: deductions, netSalary: fromCents(netCents),
        },
      }, auditMeta(c))
      return out
    })
    return c.json({ payroll: updated })
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    if (e instanceof JournalPostingError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const voidPayrollSchema = z.object({
  reason: z.string().trim().min(1).max(500),
})

payrollRouter.post('/:id/void', validate(voidPayrollSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof voidPayrollSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, status, voided_at from payrolls
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const row = (rows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; status: string; voided_at: string | null }
        | undefined
      if (!row) throw new PayrollError(404, 'Payroll not found')
      if (row.voided_at || row.status === 'void') throw new PayrollError(409, 'Payroll sudah di-void')
      if (row.status !== 'paid') {
        throw new PayrollError(409, `Hanya payroll berstatus paid yang dapat di-void (status saat ini: ${row.status})`)
      }

      const [out] = await tx.update(payrolls)
        .set({ status: 'void', voidedAt: new Date(), voidedBy: authUser.id, voidReason: body.reason, updatedAt: new Date() })
        .where(eq(payrolls.id, id))
        .returning()

      const entry = await findEntryBySource(tx, tenant.tenantId, 'payroll_paid', id)
      if (entry) {
        await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
          originalEntryId: entry.id,
          sourceType: 'payroll_void',
          sourceId: id,
          entryDate: todayWIB(),
          memo: body.reason,
        })
      }

      // Pulihkan sisa pinjaman yang terpotong pada payroll yang di-void ini.
      const attItems = await tx.select().from(payrollItems)
        .where(and(eq(payrollItems.payrollId, id), eq(payrollItems.source, 'attachment')))
      for (const it of attItems) {
        if (!it.attachmentId) continue
        const [att] = await tx.select().from(payrollAttachments)
          .where(and(eq(payrollAttachments.id, it.attachmentId), eq(payrollAttachments.tenantId, tenant.tenantId)))
          .limit(1)
        if (!att) continue
        const remaining = toCents(att.remainingAmount) + toCents(it.amount)
        await tx.update(payrollAttachments)
          .set({ remainingAmount: fromCents(remaining), status: att.status === 'completed' ? 'active' : att.status, updatedAt: new Date() })
          .where(eq(payrollAttachments.id, att.id))
      }

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.void', module: 'hris', recordId: id,
        oldValues: { status: 'paid' },
        newValues: { status: 'void', voidReason: body.reason },
      }, auditMeta(c))
      return out
    })
    return c.json({ payroll: updated })
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    if (e instanceof JournalPostingError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

payrollRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockPayrollRow(tx, tenant.tenantId, id)
      if (!row) throw new PayrollError(404, 'Payroll not found')
      if (row.status !== 'draft') {
        throw new PayrollError(409, `Payroll berstatus ${row.status} tidak dapat dihapus`)
      }
      await tx.update(payrolls)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(payrolls.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.delete', module: 'hris', recordId: id,
        oldValues: { status: row.status, netSalary: row.netSalary },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Payroll deleted' })
})

// ── Payroll items (P1-hris-audit) ───────────────────────────────────────────
// Kontrak recompute: bila item ditulis, total allowances/deductions payroll
// dihitung ulang dari item aktif bertipe 'allowance'/'deduction' saja;
// tipe lain informatif untuk slip. Basic salary tetap dari header payroll.

const payrollItemSchema = z.object({
  itemType: z.string().trim().min(1).max(20),
  itemName: z.string().trim().min(1).max(100),
  amount: moneyString,
})

async function recomputePayrollFromItems(tx: Tx, tenantId: string, row: LockedPayroll): Promise<{ allowances: bigint; deductions: bigint; net: bigint }> {
  const items = await tx.select().from(payrollItems).where(and(
    eq(payrollItems.payrollId, row.id),
    eq(payrollItems.tenantId, tenantId),
    isNull(payrollItems.deletedAt),
  ))
  let allowances = 0n
  let deductions = 0n
  for (const it of items) {
    if (it.itemType === 'allowance') allowances += toCents(it.amount)
    else if (it.itemType === 'deduction') deductions += toCents(it.amount)
  }
  const net = toCents(row.basicSalary) + allowances - deductions
  if (net < 0n) throw new PayrollError(400, 'Deductions melebihi basic salary + allowances')
  await tx.update(payrolls)
    .set({ totalAllowances: fromCents(allowances), totalDeductions: fromCents(deductions), netSalary: fromCents(net), updatedAt: new Date() })
    .where(eq(payrolls.id, row.id))
  return { allowances, deductions, net }
}

async function lockDraftPayroll(tx: Tx, tenantId: string, payrollId: string): Promise<LockedPayroll> {
  const row = await lockPayrollRow(tx, tenantId, payrollId)
  if (!row) throw new PayrollError(404, 'Payroll not found')
  if (row.status !== 'draft') throw new PayrollError(409, `Item hanya dapat diubah pada payroll draft (status: ${row.status})`)
  return row
}

payrollRouter.post('/:id/items', validate(payrollItemSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof payrollItemSchema>(c, 'json')!

  try {
    const saved = await db.transaction(async (tx) => {
      const row = await lockDraftPayroll(tx, tenant.tenantId, id)
      const [item] = await tx.insert(payrollItems).values({
        tenantId: tenant.tenantId,
        payrollId: id,
        itemType: body.itemType,
        itemName: body.itemName,
        amount: body.amount,
      }).returning()
      const totals = await recomputePayrollFromItems(tx, tenant.tenantId, row)
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.item_create', module: 'hris', recordId: item.id,
        newValues: { payrollId: id, itemType: body.itemType, itemName: body.itemName, amount: body.amount, netSalary: fromCents(totals.net) },
      }, auditMeta(c))
      return item
    })
    return c.json({ payrollItem: saved }, 201)
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

payrollRouter.patch('/:id/items/:itemId', validate(payrollItemSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, itemId } = c.req.param()
  const body = getValidated<typeof payrollItemSchema>(c, 'json')!

  try {
    const saved = await db.transaction(async (tx) => {
      const row = await lockDraftPayroll(tx, tenant.tenantId, id)
      const [existing] = await tx.select().from(payrollItems).where(and(
        eq(payrollItems.id, itemId),
        eq(payrollItems.payrollId, id),
        eq(payrollItems.tenantId, tenant.tenantId),
        isNull(payrollItems.deletedAt),
      )).limit(1)
      if (!existing) throw new PayrollError(404, 'Payroll item not found')
      const [item] = await tx.update(payrollItems)
        .set({ ...body })
        .where(eq(payrollItems.id, itemId))
        .returning()
      const totals = await recomputePayrollFromItems(tx, tenant.tenantId, row)
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.item_update', module: 'hris', recordId: item.id,
        newValues: { payrollId: id, itemType: item.itemType, amount: item.amount, netSalary: fromCents(totals.net) },
      }, auditMeta(c))
      return item
    })
    return c.json({ payrollItem: saved })
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

payrollRouter.delete('/:id/items/:itemId', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, itemId } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockDraftPayroll(tx, tenant.tenantId, id)
      const [existing] = await tx.select().from(payrollItems).where(and(
        eq(payrollItems.id, itemId),
        eq(payrollItems.payrollId, id),
        eq(payrollItems.tenantId, tenant.tenantId),
        isNull(payrollItems.deletedAt),
      )).limit(1)
      if (!existing) throw new PayrollError(404, 'Payroll item not found')
      await tx.update(payrollItems)
        .set({ deletedAt: new Date() })
        .where(eq(payrollItems.id, itemId))
      const totals = await recomputePayrollFromItems(tx, tenant.tenantId, row)
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'payroll.item_delete', module: 'hris', recordId: itemId,
        oldValues: { payrollId: id, itemType: existing.itemType, amount: existing.amount },
        newValues: { netSalary: fromCents(totals.net) },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof PayrollError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Payroll item deleted' })
})

// Payroll
payrollRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { month, year } = c.req.query()
  const pagination = parsePagination(c)

  const conditions: SQL[] = [eq(payrolls.tenantId, tenant.tenantId), eq(payrolls.userId, authUser.id), isNull(payrolls.deletedAt)]
  if (month) conditions.push(eq(payrolls.periodMonth, parseInt(month)))
  if (year) conditions.push(eq(payrolls.periodYear, parseInt(year)))

  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.payrolls.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.periodYear), desc(fields.periodMonth)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(payrolls).where(where),
  ])

  return c.json(paginated('payrolls', data, Number(total), pagination))
})

// Daftar payroll SELURUH tenant (owner/admin/hub-admin saja) — dipakai
// halaman "Payroll Run" di window Finance. Wajib terdaftar sebelum /:id.
payrollRouter.get('/all', async (c) => {
  const tenant = c.get('tenant') as { tenantId: string; tenantRole?: string }
  const user = c.get('user')
  const isAdmin =
    user?.platformRole === 'hub-admin' ||
    tenant.tenantRole === 'owner' ||
    tenant.tenantRole === 'admin'
  if (!isAdmin) return c.json({ error: 'Hanya admin yang dapat melihat payroll tenant' }, 403)

  const { month, year } = c.req.query()
  const conditions: SQL[] = [eq(payrolls.tenantId, tenant.tenantId), isNull(payrolls.deletedAt)]
  if (month) conditions.push(eq(payrolls.periodMonth, Number(month)))
  if (year) conditions.push(eq(payrolls.periodYear, Number(year)))
  const where = and(...conditions)

  const rows = await db
    .select({
      id: payrolls.id,
      userId: payrolls.userId,
      fullName: users.fullName,
      periodMonth: payrolls.periodMonth,
      periodYear: payrolls.periodYear,
      basicSalary: payrolls.basicSalary,
      totalAllowances: payrolls.totalAllowances,
      totalDeductions: payrolls.totalDeductions,
      netSalary: payrolls.netSalary,
      status: payrolls.status,
      paidAt: payrolls.paidAt,
      voidedAt: payrolls.voidedAt,
    })
    .from(payrolls)
    .leftJoin(users, eq(users.id, payrolls.userId))
    .where(where)
    .orderBy(desc(payrolls.netSalary))

  return c.json({ payrolls: rows, total: rows.length })
})

payrollRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const payroll = await db.query.payrolls.findFirst({
    where: and(eq(payrolls.id, id), eq(payrolls.tenantId, tenant.tenantId), isNull(payrolls.deletedAt)),
  })

  if (!payroll) {
    return c.json({ error: 'Payroll not found' }, 404)
  }
  // Detail payroll orang lain hanya untuk admin tenant (anti-enumerasi: 404).
  if (payroll.userId !== authUser.id && !isPrivileged(c)) {
    return c.json({ error: 'Payroll not found' }, 404)
  }

  const items = await db.query.payrollItems.findMany({
    where: and(
      eq(payrollItems.payrollId, id),
      eq(payrollItems.tenantId, tenant.tenantId),
      isNull(payrollItems.deletedAt),
    ),
  })

  const workEntries = await db.query.payrollWorkEntries.findMany({
    where: and(eq(payrollWorkEntries.payrollId, id), eq(payrollWorkEntries.tenantId, tenant.tenantId)),
    orderBy: (fields, { asc }) => [asc(fields.workDate)],
  })

  return c.json({ payroll, items, workEntries })
})

export default payrollRouter
