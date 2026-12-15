import { Hono } from 'hono'
import { z } from 'zod'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { accounts, analyticAccounts, clients, tenants, vendors, taxPayments, vendorBills, journalEntries, journalLines, users, deferrals, departmentBudgets } from '../../../db/schema'
import { postJournalEntry, ensureDefaultAccounts, JournalPostingError } from '../../../lib/journal'
import { recordAudit } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { validate, getValidated } from '../../../middleware/validate'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { toCents, fromCents, sumCents, divRoundHalfUp } from '../../../lib/money'

type Variables = AuthVariables & TenantVariables

export const reportsRouter = new Hono<{ Variables: Variables }>()
reportsRouter.use('*', authMiddleware)
reportsRouter.use('*', tenantMiddleware)
reportsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

// ── Helpers ────────────────────────────────────────────────────────────────

function ymd(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function isValidYmd(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d
}

/**
 * Awal tahun fiskal yang memuat `dateStr` untuk bulan awal fiskal tertentu
 * (P2-reporting, `tenants.fiscal_year_start_month` 1–12; default 1 = kalender).
 */
function fyStartFor(dateStr: string, startMonth: number): string {
  const year = Number(dateStr.slice(0, 4))
  const month = Number(dateStr.slice(5, 7))
  const fyYear = month >= startMonth ? year : year - 1
  return `${fyYear}-${String(startMonth).padStart(2, '0')}-01`
}

/** Bulan awal fiskal tenant dari konfigurasi; platform scope/aneh → 1. */
async function resolveFiscalMonth(tenantId: string): Promise<number> {
  if (!tenantId || tenantId === '*') return 1
  const row = await db.query.tenants.findFirst({
    where: eq(tenants.id, tenantId),
    columns: { fiscalYearStartMonth: true },
  })
  const m = row?.fiscalYearStartMonth
  return typeof m === 'number' && m >= 1 && m <= 12 ? m : 1
}

const PL_TYPES = ['revenue', 'expense']
const ASSET_TYPES = ['receivable', 'cash', 'inventory', 'fixed_asset', 'accumulated_depreciation']
const LIABILITY_TYPES = ['payable', 'tax_payable']

function resolveRange(c: any, fiscalMonth = 1): { from: string; to: string } | Response {
  const toRaw = c.req.query('to') || c.req.query('asOf') || ymd()
  const fromRaw = c.req.query('from') || fyStartFor(toRaw, fiscalMonth)
  if (!isValidYmd(toRaw) || !isValidYmd(fromRaw)) {
    return c.json({ error: 'Parameter tanggal harus format YYYY-MM-DD yang valid' }, 400)
  }
  if (fromRaw > toRaw) {
    return c.json({ error: 'Rentang tanggal tidak valid (from melewati to)' }, 400)
  }
  return { from: fromRaw, to: toRaw }
}

const ZERO_TB = { initialDebit: '0.00', initialCredit: '0.00', debit: '0.00', credit: '0.00', endingDebit: '0.00', endingCredit: '0.00' }

function isPlatformWild(c: any): boolean {
  const tenant = c.get('tenant') as { tenantId?: string } | undefined
  return tenant?.tenantId === '*'
}

function splitSigned(signedCents: bigint): { debit: string; credit: string } {
  return signedCents >= 0n
    ? { debit: fromCents(signedCents), credit: '0.00' }
    : { debit: '0.00', credit: fromCents(-signedCents) }
}

type AggRow = {
  accountId: string; code: string; name: string; type: string
  initialDebit: string; initialCredit: string; debit: string; credit: string
  analyticAccountId?: string | null
  analyticCode?: string | null
  analyticName?: string | null
}

/** Validasi parameter analitik: ada di tenant → id; tidak ada → Response 404. */
async function resolveAnalyticFilter(c: any, tenantId: string): Promise<string | null | Response> {
  const analyticAccountId = c.req.query('analyticAccountId') || undefined
  if (!analyticAccountId) return null
  const acc = await db.query.analyticAccounts.findFirst({
    where: and(eq(analyticAccounts.id, analyticAccountId), eq(analyticAccounts.tenantId, tenantId)),
    columns: { id: true },
  })
  if (!acc) return c.json({ error: 'Analytic account not found in this tenant' }, 404)
  return analyticAccountId
}

/**
 * Agregasi per akun dalam satu query SQL: saldo awal terpisah BS/PL
 * (BS: semua sebelum `from`; PL: sejak awal tahun fiskal `from`), mutasi
 * periode, dan saldo akhir diturunkan di aplikasi dari string cents.
 */
async function aggregateAccounts(tenantId: string, from: string, to: string, fyStartDate: string, analyticAccountId?: string | null): Promise<AggRow[]> {
  const rows = await db.execute(sql`
    select
      a.id as account_id, a.code, a.name, a.type,
      coalesce(sum(l.debit) filter (
        where je.entry_date < ${from}
          and (a.type not in ('revenue', 'expense') or je.entry_date >= ${fyStartDate})
      ), 0) as initial_debit,
      coalesce(sum(l.credit) filter (
        where je.entry_date < ${from}
          and (a.type not in ('revenue', 'expense') or je.entry_date >= ${fyStartDate})
      ), 0) as initial_credit,
      coalesce(sum(l.debit) filter (where je.entry_date >= ${from} and je.entry_date <= ${to}), 0) as debit,
      coalesce(sum(l.credit) filter (where je.entry_date >= ${from} and je.entry_date <= ${to}), 0) as credit
    from accounts a
    left join journal_lines l on l.account_id = a.id and l.tenant_id = ${tenantId}
      ${analyticAccountId ? sql`and l.analytic_account_id = ${analyticAccountId}` : sql``}
    left join journal_entries je on je.id = l.journal_entry_id and je.tenant_id = ${tenantId}
    where a.tenant_id = ${tenantId}
    group by a.id, a.code, a.name, a.type
    order by a.code
  `)
  return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
    accountId: String(r.account_id),
    code: String(r.code),
    name: String(r.name),
    type: String(r.type),
    initialDebit: String(r.initial_debit),
    initialCredit: String(r.initial_credit),
    debit: String(r.debit),
    credit: String(r.credit),
  }))
}

/** Seperti aggregateAccounts tetapi baris dipecah per dimensi analitik (null = "Tanpa analitik"). */
async function aggregateAccountsGrouped(tenantId: string, from: string, to: string, fyStartDate: string): Promise<AggRow[]> {
  const rows = await db.execute(sql`
    select
      a.id as account_id, a.code, a.name, a.type,
      l.analytic_account_id, aa.code as analytic_code, aa.name as analytic_name,
      coalesce(sum(l.debit) filter (
        where je.entry_date < ${from}
          and (a.type not in ('revenue', 'expense') or je.entry_date >= ${fyStartDate})
      ), 0) as initial_debit,
      coalesce(sum(l.credit) filter (
        where je.entry_date < ${from}
          and (a.type not in ('revenue', 'expense') or je.entry_date >= ${fyStartDate})
      ), 0) as initial_credit,
      coalesce(sum(l.debit) filter (where je.entry_date >= ${from} and je.entry_date <= ${to}), 0) as debit,
      coalesce(sum(l.credit) filter (where je.entry_date >= ${from} and je.entry_date <= ${to}), 0) as credit
    from accounts a
    left join journal_lines l on l.account_id = a.id and l.tenant_id = ${tenantId}
    left join journal_entries je on je.id = l.journal_entry_id and je.tenant_id = ${tenantId}
    left join analytic_accounts aa on aa.id = l.analytic_account_id and aa.tenant_id = ${tenantId}
    where a.tenant_id = ${tenantId}
    group by a.id, a.code, a.name, a.type, l.analytic_account_id, aa.code, aa.name
    order by a.code, aa.code nulls last
  `)
  return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
    accountId: String(r.account_id),
    code: String(r.code),
    name: String(r.name),
    type: String(r.type),
    initialDebit: String(r.initial_debit),
    initialCredit: String(r.initial_credit),
    debit: String(r.debit),
    credit: String(r.credit),
    analyticAccountId: (r.analytic_account_id as string | null) ?? null,
    analyticCode: (r.analytic_code as string | null) ?? null,
    analyticName: (r.analytic_name as string | null) ?? 'Tanpa analitik',
  }))
}

function endingCents(row: AggRow): bigint {
  return (toCents(row.initialDebit) - toCents(row.initialCredit)) + (toCents(row.debit) - toCents(row.credit))
}

// ── Trial Balance ──────────────────────────────────────────────────────────

reportsRouter.get('/trial-balance', async (c) => {
  const tenant = c.get('tenant')
  const fyMonth = await resolveFiscalMonth(tenant.tenantId)
  const range = resolveRange(c, fyMonth)
  if (range instanceof Response) return range
  const includeZero = c.req.query('includeZero') === 'true'

  if (isPlatformWild(c)) {
    return c.json({ from: range.from, to: range.to, rows: [], totals: ZERO_TB })
  }

  const analyticAccountId = await resolveAnalyticFilter(c, tenant.tenantId)
  if (analyticAccountId instanceof Response) return analyticAccountId
  const groupByAnalytic = c.req.query('groupByAnalytic') === 'true'

  const fystart = fyStartFor(range.from, fyMonth)
  const rowsRaw = groupByAnalytic && !analyticAccountId
    ? await aggregateAccountsGrouped(tenant.tenantId, range.from, range.to, fystart)
    : await aggregateAccounts(tenant.tenantId, range.from, range.to, fystart, analyticAccountId)

  const rows = rowsRaw
    .map((r) => {
      const init = splitSigned(toCents(r.initialDebit) - toCents(r.initialCredit))
      const ending = splitSigned(endingCents(r))
      return {
        accountId: r.accountId,
        code: r.code,
        name: r.name,
        type: r.type,
        analyticAccountId: r.analyticAccountId ?? null,
        analyticCode: r.analyticCode ?? null,
        analyticName: r.analyticName ?? null,
        initialDebit: init.debit,
        initialCredit: init.credit,
        debit: r.debit,
        credit: r.credit,
        endingDebit: ending.debit,
        endingCredit: ending.credit,
      }
    })
    .filter((r) =>
      includeZero ||
      [r.initialDebit, r.initialCredit, r.debit, r.credit, r.endingDebit, r.endingCredit].some((v) => toCents(v) !== 0n),
    )

  const totals = {
    initialDebit: fromCents(sumCents(rowsRaw.map((r) => toCents(r.initialDebit)))),
    initialCredit: fromCents(sumCents(rowsRaw.map((r) => toCents(r.initialCredit)))),
    debit: fromCents(sumCents(rowsRaw.map((r) => toCents(r.debit)))),
    credit: fromCents(sumCents(rowsRaw.map((r) => toCents(r.credit)))),
    endingDebit: fromCents(sumCents(rows.map((r) => toCents(r.endingDebit)))),
    endingCredit: fromCents(sumCents(rows.map((r) => toCents(r.endingCredit)))),
  }
  // ending totals dari baris yang ditampilkan; debit/credit/initial dari semua akun
  // (akun nol tidak berkontribusi) — samakan dengan menghitung ulang dari rowsRaw:
  totals.endingDebit = fromCents(sumCents(rowsRaw.map((r) => {
    const e = endingCents(r)
    return e > 0n ? e : 0n
  })))
  totals.endingCredit = fromCents(sumCents(rowsRaw.map((r) => {
    const e = endingCents(r)
    return e < 0n ? -e : 0n
  })))

  return c.json({ from: range.from, to: range.to, rows, totals })
})

// ── General Ledger ─────────────────────────────────────────────────────────

reportsRouter.get('/general-ledger', async (c) => {
  const tenant = c.get('tenant')
  const fyMonth = await resolveFiscalMonth(tenant.tenantId)
  const range = resolveRange(c, fyMonth)
  if (range instanceof Response) return range

  if (isPlatformWild(c)) {
    return c.json({ from: range.from, to: range.to, accounts: [] })
  }

  const accountId = c.req.query('accountId') || undefined
  const clientId = c.req.query('clientId') || undefined

  if (accountId) {
    const acc = await db.query.accounts.findFirst({
      where: and(eq(accounts.id, accountId), eq(accounts.tenantId, tenant.tenantId)),
      columns: { id: true },
    })
    if (!acc) return c.json({ error: 'Account not found in this tenant' }, 404)
  }
  if (clientId) {
    const client = await db.query.clients.findFirst({
      where: and(eq(clients.id, clientId), eq(clients.tenantId, tenant.tenantId)),
      columns: { id: true },
    })
    if (!client) return c.json({ error: 'Client not found in this tenant' }, 404)
  }

  const analyticAccountId = await resolveAnalyticFilter(c, tenant.tenantId)
  if (analyticAccountId instanceof Response) return analyticAccountId

  const fystart = fyStartFor(range.from, fyMonth)
  const agg = await aggregateAccounts(tenant.tenantId, range.from, range.to, fystart, analyticAccountId)
  const openingByAccount = new Map<string, bigint>()
  for (const a of agg) {
    openingByAccount.set(a.accountId, toCents(a.initialDebit) - toCents(a.initialCredit))
  }

  // Kondisi memakai alias raw SQL (l/je) — eq() Drizzle menghasilkan nama
  // tabel penuh yang tidak terlihat setelah alias di Postgres.
  const conditions = [
    sql`l.tenant_id = ${tenant.tenantId}`,
    sql`je.entry_date >= ${range.from}`,
    sql`je.entry_date <= ${range.to}`,
  ]
  if (accountId) conditions.push(sql`l.account_id = ${accountId}`)
  if (clientId) conditions.push(sql`l.client_id = ${clientId}`)
  if (analyticAccountId) conditions.push(sql`l.analytic_account_id = ${analyticAccountId}`)

  const lineRows = await db.execute(sql`
    select
      l.account_id,
      l.id as line_id,
      je.entry_date,
      je.journal_number,
      je.source_number,
      l.description,
      l.debit,
      l.credit,
      sum(l.debit - l.credit) over (
        partition by l.account_id
        order by je.entry_date, je.journal_number, l.id
      ) as running_period
    from journal_lines l
    join journal_entries je on je.id = l.journal_entry_id and je.tenant_id = ${tenant.tenantId}
    join accounts a on a.id = l.account_id and a.tenant_id = ${tenant.tenantId}
    where ${sql.join(conditions, sql` and `)}
    order by a.code, je.entry_date, je.journal_number, l.id
  `)

  type GlLine = {
    id: string; entryDate: string; journalNumber: string; sourceNumber: string | null
    description: string | null; debit: string; credit: string; balance: string
  }
  const linesByAccount = new Map<string, GlLine[]>()
  for (const raw of lineRows as unknown as Array<Record<string, unknown>>) {
    const accId = String(raw.account_id)
    const opening = openingByAccount.get(accId) ?? 0n
    const line: GlLine = {
      id: String(raw.line_id),
      entryDate: String(raw.entry_date).slice(0, 10),
      journalNumber: String(raw.journal_number),
      sourceNumber: (raw.source_number as string | null) ?? null,
      description: (raw.description as string | null) ?? null,
      debit: String(raw.debit),
      credit: String(raw.credit),
      balance: fromCents(opening + toCents(String(raw.running_period))),
    }
    const arr = linesByAccount.get(accId) ?? []
    arr.push(line)
    linesByAccount.set(accId, arr)
  }

  const accountsOut = agg
    .filter((a) => !accountId || a.accountId === accountId)
    .map((a) => {
      const opening = openingByAccount.get(a.accountId) ?? 0n
      const lines = linesByAccount.get(a.accountId) ?? []
      const closing = lines.length > 0 ? toCents(lines[lines.length - 1].balance) : opening
      return {
        accountId: a.accountId,
        code: a.code,
        name: a.name,
        type: a.type,
        openingBalance: fromCents(opening),
        closingBalance: fromCents(closing),
        lines,
      }
    })
    .filter((a) => a.lines.length > 0 || (a.openingBalance !== '0.00' && a.openingBalance !== '-0.00'))

  return c.json({ from: range.from, to: range.to, accounts: accountsOut })
})

// ── Balance Sheet ──────────────────────────────────────────────────────────

reportsRouter.get('/balance-sheet', async (c) => {
  const tenant = c.get('tenant')
  const asOfRaw = c.req.query('asOf') || ymd()
  if (!isValidYmd(asOfRaw)) {
    return c.json({ error: 'Parameter asOf harus format YYYY-MM-DD yang valid' }, 400)
  }
  const asOf = asOfRaw
  const includeZero = c.req.query('includeZero') === 'true'

  if (isPlatformWild(c)) {
    return c.json({
      asOf,
      assets: [], liabilities: [], equity: [],
      retainedEarnings: '0.00', currentYearEarnings: '0.00',
      totalAssets: '0.00', totalLiabilities: '0.00', totalEquity: '0.00',
      balanced: true, unclassified: [],
    })
  }

  const fyMonth = await resolveFiscalMonth(tenant.tenantId)
  const fystart = fyStartFor(asOf, fyMonth)
  // Saldo akhir per akun s.d. asOf (semua tanggal, tanpa batas bawah).
  const rowsRaw = await aggregateAccounts(tenant.tenantId, '0001-01-01', asOf, fystart)

  const assets: Array<{ accountId: string; code: string; name: string; amount: string }> = []
  const liabilities: Array<{ accountId: string; code: string; name: string; amount: string }> = []
  const unclassified: Array<{ accountId: string; code: string; name: string; type: string; endingBalance: string }> = []
  let retainedCents = 0n
  let currentCents = 0n

  const plRows = rowsRaw.filter((r) => PL_TYPES.includes(r.type))
  if (plRows.length > 0) {
    const plAgg = await db.execute(sql`
      select
        coalesce(sum(l.credit - l.debit) filter (where je.entry_date < ${fystart}), 0) as retained,
        coalesce(sum(l.credit - l.debit) filter (where je.entry_date >= ${fystart} and je.entry_date <= ${asOf}), 0) as current_year
      from journal_lines l
      join journal_entries je on je.id = l.journal_entry_id and je.tenant_id = ${tenant.tenantId}
      join accounts a on a.id = l.account_id and a.tenant_id = ${tenant.tenantId}
      where a.tenant_id = ${tenant.tenantId} and a.type in ('revenue', 'expense')
    `)
    const plRow = (plAgg as unknown as Array<Record<string, unknown>>)[0]
    retainedCents = toCents(String(plRow.retained))
    currentCents = toCents(String(plRow.current_year))
  }

  for (const r of rowsRaw) {
    const ending = endingCents(r)
    if (PL_TYPES.includes(r.type)) continue
    if (ASSET_TYPES.includes(r.type)) {
      if (includeZero || ending !== 0n) assets.push({ accountId: r.accountId, code: r.code, name: r.name, amount: fromCents(ending) })
    } else if (LIABILITY_TYPES.includes(r.type)) {
      if (includeZero || ending !== 0n) liabilities.push({ accountId: r.accountId, code: r.code, name: r.name, amount: fromCents(-ending) })
    } else if (ending !== 0n) {
      unclassified.push({ accountId: r.accountId, code: r.code, name: r.name, type: r.type, endingBalance: fromCents(ending) })
    }
  }

  const totalAssetsCents = sumCents(assets.map((a) => toCents(a.amount)))
  const totalLiabilitiesCents = sumCents(liabilities.map((a) => toCents(a.amount)))
  const equityCents = retainedCents + currentCents
  const balanced = totalAssetsCents === totalLiabilitiesCents + equityCents && unclassified.length === 0

  return c.json({
    asOf,
    assets,
    liabilities,
    equity: [
      { key: 'retained_earnings', label: 'Laba tahun sebelumnya', amount: fromCents(retainedCents) },
      { key: 'current_year_earnings', label: 'Laba tahun berjalan', amount: fromCents(currentCents) },
    ],
    retainedEarnings: fromCents(retainedCents),
    currentYearEarnings: fromCents(currentCents),
    totalAssets: fromCents(totalAssetsCents),
    totalLiabilities: fromCents(totalLiabilitiesCents),
    totalEquity: fromCents(equityCents),
    balanced,
    unclassified,
  })
})

// ── Profit & Loss ──────────────────────────────────────────────────────────

reportsRouter.get('/profit-loss', async (c) => {
  const tenant = c.get('tenant')
  const fyMonth = await resolveFiscalMonth(tenant.tenantId)
  const range = resolveRange(c, fyMonth)
  if (range instanceof Response) return range
  const includeZero = c.req.query('includeZero') === 'true'

  if (isPlatformWild(c)) {
    return c.json({ from: range.from, to: range.to, revenues: [], expenses: [], totalRevenue: '0.00', totalExpense: '0.00', netProfit: '0.00' })
  }

  const analyticAccountId = await resolveAnalyticFilter(c, tenant.tenantId)
  if (analyticAccountId instanceof Response) return analyticAccountId

  const fystart = fyStartFor(range.from, fyMonth)
  const rowsRaw = await aggregateAccounts(tenant.tenantId, range.from, range.to, fystart, analyticAccountId)

  const revenues: Array<{ accountId: string; code: string; name: string; amount: string }> = []
  const expenses: Array<{ accountId: string; code: string; name: string; amount: string }> = []
  let totalRevenueCents = 0n
  let totalExpenseCents = 0n

  for (const r of rowsRaw) {
    if (r.type === 'revenue') {
      const net = toCents(r.credit) - toCents(r.debit)
      totalRevenueCents += net
      if (includeZero || net !== 0n) revenues.push({ accountId: r.accountId, code: r.code, name: r.name, amount: fromCents(net) })
    } else if (r.type === 'expense') {
      const net = toCents(r.debit) - toCents(r.credit)
      totalExpenseCents += net
      if (includeZero || net !== 0n) expenses.push({ accountId: r.accountId, code: r.code, name: r.name, amount: fromCents(net) })
    }
  }

  return c.json({
    from: range.from,
    to: range.to,
    revenues,
    expenses,
    totalRevenue: fromCents(totalRevenueCents),
    totalExpense: fromCents(totalExpenseCents),
    netProfit: fromCents(totalRevenueCents - totalExpenseCents),
  })
})

// ── Partner Statement (P1-reporting) ───────────────────────────────────────

reportsRouter.get('/partner-statement', async (c) => {
  const tenant = c.get('tenant')
  const clientId = c.req.query('clientId') || undefined
  const asOfRaw = c.req.query('asOf') || ymd()
  if (!isValidYmd(asOfRaw)) {
    return c.json({ error: 'Parameter asOf harus format YYYY-MM-DD yang valid' }, 400)
  }
  if (!clientId) return c.json({ error: 'Parameter clientId wajib diisi' }, 400)
  const asOf = asOfRaw

  const emptyStatement = {
    clientId,
    asOf,
    journal: { openingBalance: '0.00', lines: [] as unknown[], closingBalance: '0.00' },
    openItems: {
      items: [] as unknown[],
      buckets: { current: '0.00', b1_30: '0.00', b31_60: '0.00', b61_90: '0.00', b_over_90: '0.00' },
      totalRemaining: '0.00',
    },
  }
  if (isPlatformWild(c)) return c.json(emptyStatement)

  const client = await db.query.clients.findFirst({
    where: and(eq(clients.id, clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
    columns: { id: true, name: true },
  })
  if (!client) return c.json({ error: 'Client not found in this tenant' }, 404)

  const fyMonth = await resolveFiscalMonth(tenant.tenantId)
  const fystart = fyStartFor(asOf, fyMonth)

  // (1) Activity jurnal piutang client: saldo awal sebelum fy_start(asOf)
  // (aturan BS §1.1) + mutasi tahun fiskal berjalan dengan saldo berjalan.
  const openingRows = await db.execute(sql`
    select coalesce(sum(l.debit - l.credit) filter (where je.entry_date < ${fystart}), 0) as opening
    from journal_lines l
    join journal_entries je on je.id = l.journal_entry_id and je.tenant_id = ${tenant.tenantId}
    join accounts a on a.id = l.account_id and a.tenant_id = ${tenant.tenantId}
    where l.tenant_id = ${tenant.tenantId} and l.client_id = ${clientId} and a.type = 'receivable'
  `)
  const openingCents = toCents(String((openingRows as unknown as Array<Record<string, unknown>>)[0]?.opening ?? '0.00'))

  const lineRows = await db.execute(sql`
    select
      l.id as line_id,
      je.entry_date,
      je.journal_number,
      je.source_number,
      l.description,
      l.debit,
      l.credit,
      sum(l.debit - l.credit) over (
        order by je.entry_date, je.journal_number, l.id
      ) as running_period
    from journal_lines l
    join journal_entries je on je.id = l.journal_entry_id and je.tenant_id = ${tenant.tenantId}
    join accounts a on a.id = l.account_id and a.tenant_id = ${tenant.tenantId}
    where l.tenant_id = ${tenant.tenantId} and l.client_id = ${clientId} and a.type = 'receivable'
      and je.entry_date >= ${fystart} and je.entry_date <= ${asOf}
    order by je.entry_date, je.journal_number, l.id
  `)
  const lines = (lineRows as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.line_id),
    entryDate: String(r.entry_date).slice(0, 10),
    journalNumber: String(r.journal_number),
    sourceNumber: (r.source_number as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    debit: String(r.debit),
    credit: String(r.credit),
    balance: fromCents(openingCents + toCents(String(r.running_period))),
  }))
  const closingCents = lines.length > 0 ? toCents(lines[lines.length - 1].balance) : openingCents

  // (2) Open items operasional as-of: invoice belum terhapus dan bukan
  // draft/cancelled; sisa = grandTotal − pembayaran non-void ≤ asOf.
  const itemRows = await db.execute(sql`
    select
      i.id as invoice_id,
      i.invoice_number,
      i.issue_date,
      i.due_date,
      i.grand_total,
      coalesce((
        select sum(p.amount) from payments_received p
        where p.invoice_id = i.id and p.tenant_id = ${tenant.tenantId}
          and p.voided_at is null and p.payment_date::date <= ${asOf}
      ), 0) as paid_amount
    from invoices i
    where i.tenant_id = ${tenant.tenantId} and i.client_id = ${clientId}
      and i.deleted_at is null
      and i.status not in ('draft', 'cancelled')
      and i.issue_date <= ${asOf}
    order by i.due_date, i.invoice_number
  `)

  const bucketOf = (dueDate: string): 'current' | 'b1_30' | 'b31_60' | 'b61_90' | 'b_over_90' => {
    const days = Math.floor((Date.parse(asOf) - Date.parse(dueDate)) / 86_400_000)
    if (days <= 0) return 'current'
    if (days <= 30) return 'b1_30'
    if (days <= 60) return 'b31_60'
    if (days <= 90) return 'b61_90'
    return 'b_over_90'
  }

  const bucketCents = { current: 0n, b1_30: 0n, b31_60: 0n, b61_90: 0n, b_over_90: 0n }
  const items: Array<{
    invoiceId: string; invoiceNumber: string; issueDate: string; dueDate: string
    grandTotal: string; paidAmount: string; remaining: string; bucket: keyof typeof bucketCents
  }> = []
  for (const r of itemRows as unknown as Array<Record<string, unknown>>) {
    const remaining = toCents(String(r.grand_total)) - toCents(String(r.paid_amount))
    if (remaining <= 0n) continue
    const bucket = bucketOf(String(r.due_date).slice(0, 10))
    bucketCents[bucket] += remaining
    items.push({
      invoiceId: String(r.invoice_id),
      invoiceNumber: String(r.invoice_number),
      issueDate: String(r.issue_date).slice(0, 10),
      dueDate: String(r.due_date).slice(0, 10),
      grandTotal: String(r.grand_total),
      paidAmount: String(r.paid_amount),
      remaining: fromCents(remaining),
      bucket,
    })
  }
  const totalRemainingCents = sumCents(Object.values(bucketCents))

  return c.json({
    clientId,
    clientName: client.name,
    asOf,
    journal: {
      openingBalance: fromCents(openingCents),
      lines,
      closingBalance: fromCents(closingCents),
    },
    openItems: {
      items,
      buckets: {
        current: fromCents(bucketCents.current),
        b1_30: fromCents(bucketCents.b1_30),
        b31_60: fromCents(bucketCents.b31_60),
        b61_90: fromCents(bucketCents.b61_90),
        b_over_90: fromCents(bucketCents.b_over_90),
      },
      totalRemaining: fromCents(totalRemainingCents),
    },
  })
})

// ── Rekonsiliasi ringan / tie-out (P2-reporting) ───────────────────────────

reportsRouter.get('/reconcile-tieout', async (c) => {
  const tenant = c.get('tenant')
  const asOfRaw = c.req.query('asOf') || ymd()
  if (!isValidYmd(asOfRaw)) {
    return c.json({ error: 'Parameter asOf harus format YYYY-MM-DD yang valid' }, 400)
  }
  const asOf = asOfRaw
  const tid = tenant.tenantId

  if (isPlatformWild(c)) {
    return c.json({ asOf, fiscalYearStartMonth: 1, rows: [], balanced: true })
  }

  const fyMonth = await resolveFiscalMonth(tid)

  // Sisi jurnal: saldo per tipe akun s.d. asOf (debit − credit mentah).
  const journalRows = await db.execute(sql`
    select a.type, coalesce(sum(l.debit - l.credit) filter (where je.entry_date <= ${asOf}), 0) as balance
    from accounts a
    left join journal_lines l on l.account_id = a.id and l.tenant_id = ${tid}
    left join journal_entries je on je.id = l.journal_entry_id and je.tenant_id = ${tid}
    where a.tenant_id = ${tid} and a.type in ('receivable', 'cash', 'inventory', 'payable')
    group by a.type
  `)
  const journalByType = new Map<string, bigint>()
  for (const r of journalRows as unknown as Array<Record<string, unknown>>) {
    journalByType.set(String(r.type), toCents(String(r.balance)))
  }

  // Sisi operasional piutang: invoice terbit (bukan draft/cancelled/deleted),
  // sisa as-of dari pembayaran non-void — konsisten Partner Statement §2.6.
  const receivableRows = await db.execute(sql`
    select coalesce(sum(i.grand_total - coalesce((
      select sum(p.amount) from payments_received p
      where p.invoice_id = i.id and p.tenant_id = ${tid}
        and p.voided_at is null and p.payment_date::date <= ${asOf}
    ), 0)), 0) as total
    from invoices i
    where i.tenant_id = ${tid} and i.deleted_at is null
      and i.status not in ('draft', 'cancelled') and i.issue_date <= ${asOf}
  `)
  const receivableOperational = toCents(String((receivableRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))

  // Sisi operasional kas: pembayaran masuk non-void dikurangi gaji terbayar
  // (P2-hris-audit), ditambah penjualan POS posted (P2-c), s.d. asOf — payroll
  // void berstatus 'void' sehingga otomatis keluar, sebanding jurnalnya.
  const cashRows = await db.execute(sql`
    select
      coalesce((select sum(amount) from payments_received
        where tenant_id = ${tid} and voided_at is null and payment_date::date <= ${asOf}), 0)
      - coalesce((select sum(net_salary) from payrolls
        where tenant_id = ${tid} and status = 'paid' and voided_at is null
          and paid_at::date <= ${asOf}), 0)
      + coalesce((select sum(total) from pos_sales
        where tenant_id = ${tid} and status = 'posted' and sold_at::date <= ${asOf}), 0) as total
  `)
  const cashOperational = toCents(String((cashRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))

  // Sisi operasional persediaan & hutang: nilai GR yang memposting stok
  // (status != returned) — quantity_received × unit_cost baris PO.
  const grRows = await db.execute(sql`
    select coalesce(sum(gl.quantity_received * pl.unit_cost), 0) as total
    from goods_receipt_lines gl
    join goods_receipts g on g.id = gl.gr_id and g.tenant_id = ${tid}
    join po_lines pl on pl.id = gl.po_line_id and pl.tenant_id = ${tid}
    where gl.tenant_id = ${tid} and g.status <> 'returned' and g.received_date::date <= ${asOf}
  `)
  const grOperational = toCents(String((grRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))

  // Relief persediaan dari penjualan POS (P2-c): biaya snapshot baris POS
  // posted s.d. asOf mengurangi operasional persediaan agar sebanding jurnal.
  const cogsRows = await db.execute(sql`
    select coalesce(sum(l.unit_cost * l.quantity), 0) as total
    from pos_sale_lines l
    join pos_sales ps on ps.id = l.pos_sale_id and ps.tenant_id = ${tid}
    where l.tenant_id = ${tid} and ps.status = 'posted' and ps.sold_at::date <= ${asOf}
  `)
  const cogsOperational = toCents(String((cogsRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))

  const pairs: Array<{ key: string; label: string; journalCents: bigint; operationalCents: bigint }> = [
    { key: 'receivable', label: 'Piutang Usaha', journalCents: journalByType.get('receivable') ?? 0n, operationalCents: receivableOperational },
    { key: 'cash', label: 'Kas & Bank', journalCents: journalByType.get('cash') ?? 0n, operationalCents: cashOperational },
    { key: 'inventory', label: 'Persediaan', journalCents: journalByType.get('inventory') ?? 0n, operationalCents: grOperational - cogsOperational },
    // Hutang disajikan positif dari sisi kredit jurnal agar sebanding operasional.
    { key: 'payable', label: 'Hutang Usaha', journalCents: -(journalByType.get('payable') ?? 0n), operationalCents: grOperational },
  ]

  // Hutang operasional juga mencakup hutang gaji: potongan payroll paid
  // non-void s.d. asOf belum terselesaikan ke pihak ketiga mana pun.
  const salaryPayableRows = await db.execute(sql`
    select coalesce(sum(total_deductions), 0) as total from payrolls
    where tenant_id = ${tid} and status = 'paid' and voided_at is null
      and paid_at::date <= ${asOf}
  `)
  const salaryPayable = toCents(String((salaryPayableRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
  for (const p of pairs) {
    if (p.key === 'payable') p.operationalCents += salaryPayable
  }

  const rows = pairs.map((p) => {
    const difference = p.journalCents - p.operationalCents
    return {
      key: p.key,
      label: p.label,
      journalAmount: fromCents(p.journalCents),
      operationalAmount: fromCents(p.operationalCents),
      difference: fromCents(difference),
      balanced: difference === 0n,
    }
  })

  return c.json({
    asOf,
    fiscalYearStartMonth: fyMonth,
    rows,
    balanced: rows.every((r) => r.balanced),
  })
})

function agingBucket(daysOverdue: number): string {
  if (daysOverdue <= 0) return 'current'
  if (daysOverdue <= 30) return 'd1_30'
  if (daysOverdue <= 60) return 'd31_60'
  if (daysOverdue <= 90) return 'd61_90'
  return 'over_90'
}

/**
 * Aging piutang per pelanggan (ala Odoo Aged Receivable): sisa
 * tagihan per bucket umur dari jatuh tempo. Bila invoice memakai
 * cicilan termin, yang di-bucket adalah sisa tiap cicilan.
 */
reportsRouter.get('/aged-receivables', async (c) => {
  const tenant = c.get('tenant')
  const asOf = c.req.query('asOf') ?? new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return c.json({ error: 'Parameter asOf harus YYYY-MM-DD' }, 400)

  const rows = await db.execute(sql`
    with open_invoices as (
      select i.id, i.client_id, i.invoice_number, i.due_date,
             (i.grand_total - i.credited_amount) as target,
             coalesce((select sum(amount + discount_amount) from payments_received p where p.invoice_id = i.id and p.voided_at is null), 0) as paid_eff
      from invoices i
      where i.tenant_id = ${tenant.tenantId} and i.invoice_type in ('invoice', 'down_payment')
        and i.status in ('sent', 'partially_paid', 'overdue', 'paid')
        and i.deleted_at is null
    ),
    sources as (
      select o.client_id, o.invoice_number, inst.due_date,
             (inst.amount - inst.paid_amount) as remaining
      from open_invoices o
      join invoice_installments inst on inst.invoice_id = o.id
      where (inst.amount - inst.paid_amount) > 0
      union all
      select o.client_id, o.invoice_number, o.due_date, (o.target - o.paid_eff) as remaining
      from open_invoices o
      where not exists (select 1 from invoice_installments inst where inst.invoice_id = o.id)
        and (o.target - o.paid_eff) > 0
    )
    select client_id, invoice_number, due_date, remaining from sources
    order by client_id, due_date
  `)
  const items = rows as unknown as Array<Record<string, unknown>>
  const byClient = new Map<string, any>()
  const bucketTotals: Record<string, bigint> = { current: 0n, d1_30: 0n, d31_60: 0n, d61_90: 0n, over_90: 0n }
  const asOfMs = new Date(`${asOf}T00:00:00Z`).getTime()
  for (const r of items) {
    const clientId = String(r.client_id)
    const dueMs = new Date(`${String(r.due_date).slice(0, 10)}T00:00:00Z`).getTime()
    const days = Math.floor((asOfMs - dueMs) / 86400000)
    const bucket = agingBucket(days)
    const remaining = toCents(String(r.remaining))
    bucketTotals[bucket] += remaining
    const entry = byClient.get(clientId) ?? {
      clientId, total: 0n, buckets: { current: 0n, d1_30: 0n, d31_60: 0n, d61_90: 0n, over_90: 0n }, invoices: [] as any[],
    }
    entry.buckets[bucket] += remaining
    entry.total += remaining
    entry.invoices.push({ invoiceNumber: String(r.invoice_number), dueDate: String(r.due_date).slice(0, 10), remaining: fromCents(remaining), bucket, daysOverdue: Math.max(0, days) })
    byClient.set(clientId, entry)
  }
  const clients = [...byClient.values()].map((e) => ({
    clientId: e.clientId,
    total: fromCents(e.total),
    buckets: Object.fromEntries(Object.entries(e.buckets).map(([k, v]) => [k, fromCents(v as bigint)])),
    invoices: e.invoices,
  })).sort((a, b) => Number(b.total.replace(/[^\d.-]/g, '')) - Number(a.total.replace(/[^\d.-]/g, '')))
  const grand = Object.values(bucketTotals).reduce((a, b) => a + b, 0n)
  return c.json({
    asOf,
    clients,
    totals: {
      total: fromCents(grand),
      buckets: Object.fromEntries(Object.entries(bucketTotals).map(([k, v]) => [k, fromCents(v)])),
    },
  })
})

/** Aging hutang per vendor dari vendor bills yang sudah diposting. */
reportsRouter.get('/aged-payables', async (c) => {
  const tenant = c.get('tenant')
  const asOf = c.req.query('asOf') ?? new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return c.json({ error: 'Parameter asOf harus YYYY-MM-DD' }, 400)
  const rows = await db.execute(sql`
    select b.vendor_id, b.bill_number, b.due_date,
           (b.grand_total - b.withholding_amount - b.amount_paid) as remaining
    from vendor_bills b
    where b.tenant_id = ${tenant.tenantId}
      and b.status in ('posted', 'partially_paid')
      and b.deleted_at is null
      and (b.grand_total - b.withholding_amount - b.amount_paid) > 0
    order by b.vendor_id, b.due_date
  `)
  const items = rows as unknown as Array<Record<string, unknown>>
  const byVendor = new Map<string, any>()
  const bucketTotals: Record<string, bigint> = { current: 0n, d1_30: 0n, d31_60: 0n, d61_90: 0n, over_90: 0n }
  const asOfMs = new Date(`${asOf}T00:00:00Z`).getTime()
  for (const r of items) {
    const vendorId = String(r.vendor_id)
    const dueMs = new Date(`${String(r.due_date).slice(0, 10)}T00:00:00Z`).getTime()
    const days = Math.floor((asOfMs - dueMs) / 86400000)
    const bucket = agingBucket(days)
    const remaining = toCents(String(r.remaining))
    bucketTotals[bucket] += remaining
    const entry = byVendor.get(vendorId) ?? {
      vendorId, total: 0n, buckets: { current: 0n, d1_30: 0n, d31_60: 0n, d61_90: 0n, over_90: 0n }, bills: [] as any[],
    }
    entry.buckets[bucket] += remaining
    entry.total += remaining
    entry.bills.push({ billNumber: String(r.bill_number), dueDate: String(r.due_date).slice(0, 10), remaining: fromCents(remaining), bucket, daysOverdue: Math.max(0, days) })
    byVendor.set(vendorId, entry)
  }
  const vendors = [...byVendor.values()].map((e) => ({
    vendorId: e.vendorId,
    total: fromCents(e.total),
    buckets: Object.fromEntries(Object.entries(e.buckets).map(([k, v]) => [k, fromCents(v as bigint)])),
    bills: e.bills,
  }))
  const grand = Object.values(bucketTotals).reduce((a, b) => a + b, 0n)
  return c.json({
    asOf,
    vendors,
    totals: {
      total: fromCents(grand),
      buckets: Object.fromEntries(Object.entries(bucketTotals).map(([k, v]) => [k, fromCents(v)])),
    },
  })
})

// ── Tax return per periode (PPN terutang ala Odoo VAT report) ──
async function taxNetForRange(tenantId: string, fromYmd: string | null, toYmdExclusive: string | null) {
  const outRows = await db.execute(sql`
    select coalesce(sum(it.tax_amount), 0) as total
    from invoice_items it
    join invoices i on i.id = it.invoice_id
    where i.tenant_id = ${tenantId} and i.status not in ('draft', 'cancelled')
      ${fromYmd ? sql`and i.issue_date >= ${fromYmd}` : sql``}
      ${toYmdExclusive ? sql`and i.issue_date < ${toYmdExclusive}` : sql``}
  `)
  const posRows = await db.execute(sql`
    select coalesce(sum(tax_amount - refunded_tax_amount), 0) as total
    from pos_sales
    where tenant_id = ${tenantId} and status in ('posted', 'partially_refunded', 'refunded')
      ${fromYmd ? sql`and sold_at >= ${fromYmd}::timestamp` : sql``}
      ${toYmdExclusive ? sql`and sold_at < ${toYmdExclusive}::timestamp` : sql``}
  `)
  const inRows = await db.execute(sql`
    select coalesce(sum(bl.tax_amount), 0) as total
    from vendor_bill_lines bl
    join vendor_bills b on b.id = bl.bill_id
    where b.tenant_id = ${tenantId} and b.status not in ('draft', 'cancelled')
      ${fromYmd ? sql`and b.bill_date >= ${fromYmd}` : sql``}
      ${toYmdExclusive ? sql`and b.bill_date < ${toYmdExclusive}` : sql``}
  `)
  const output = toCents(String((outRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
    + toCents(String((posRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
  const input = toCents(String((inRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
  return { output, input, net: output - input }
}

function periodBounds(period: string): { start: string; endExclusive: string } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(period)
  if (!m) return null
  const y = Number(m[1]); const mo = Number(m[2])
  if (mo < 1 || mo > 12) return null
  const start = `${m[1]}-${m[2]}-01`
  const endExclusive = mo === 12 ? `${y + 1}-01-01` : `${m[1]}-${String(mo + 1).padStart(2, '0')}-01`
  return { start, endExclusive }
}

reportsRouter.get('/tax-return', async (c) => {
  const tenant = c.get('tenant')
  const period = c.req.query('period') ?? new Date().toISOString().slice(0, 7)
  const bounds = periodBounds(period)
  if (!bounds) return c.json({ error: 'Parameter period harus YYYY-MM' }, 400)

  const current = await taxNetForRange(tenant.tenantId, bounds.start, bounds.endExclusive)
  const prior = await taxNetForRange(tenant.tenantId, null, bounds.start)
  const priorPayRows = await db.execute(sql`
    select coalesce(sum(amount), 0) as total from tax_payments
    where tenant_id = ${tenant.tenantId} and period < ${period}
  `)
  const priorPayments = toCents(String((priorPayRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
  const currentPayRows = await db.execute(sql`
    select coalesce(sum(amount), 0) as total from tax_payments
    where tenant_id = ${tenant.tenantId} and period = ${period}
  `)
  const currentPayments = toCents(String((currentPayRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
  const whRows = await db.execute(sql`
    select coalesce(sum(withholding_amount), 0) as total from vendor_bills
    where tenant_id = ${tenant.tenantId} and status not in ('draft', 'cancelled')
      and bill_date >= ${bounds.start} and bill_date < ${bounds.endExclusive}
  `)
  const withholding = toCents(String((whRows as unknown as Array<Record<string, unknown>>)[0]?.total ?? '0.00'))
  const carryoverIn = prior.net - priorPayments
  const payableNow = carryoverIn + current.net - currentPayments
  return c.json({
    period,
    outputTax: fromCents(current.output),
    inputTax: fromCents(current.input),
    netPeriod: fromCents(current.net),
    withholdingCollected: fromCents(withholding),
    carryoverIn: fromCents(carryoverIn),
    paymentsCurrentPeriod: fromCents(currentPayments),
    payableNow: fromCents(payableNow),
    carryoverOut: payableNow < 0n ? fromCents(-payableNow) : '0.00',
  })
})

reportsRouter.get('/tax-return/export', async (c) => {
  const tenant = c.get('tenant')
  const period = c.req.query('period') ?? new Date().toISOString().slice(0, 7)
  const bounds = periodBounds(period)
  if (!bounds) return c.json({ error: 'Parameter period harus YYYY-MM' }, 400)
  const rows = await db.execute(sql`
    select i.invoice_number, i.issue_date, cl.tax_id, cl.name as client_name,
           (i.subtotal - i.discount_amount) as dpp, i.tax_amount as ppn
    from invoices i
    left join clients cl on cl.id = i.client_id
    where i.tenant_id = ${tenant.tenantId} and i.invoice_type in ('invoice', 'down_payment')
      and i.status not in ('draft', 'cancelled')
      and i.issue_date >= ${bounds.start} and i.issue_date < ${bounds.endExclusive}
    order by i.issue_date, i.invoice_number
  `)
  const items = rows as unknown as Array<Record<string, unknown>>
  const esc = (v: unknown) => {
    const s = String(v ?? '')
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const csv = [
    'Faktur,Tanggal,NPWP,Nama,DPP,PPN',
    ...items.map((r) => [r.invoice_number, String(r.issue_date).slice(0, 10), r.tax_id ?? '', r.client_name ?? '', r.dpp, r.ppn].map(esc).join(',')),
  ].join('\n')
  c.header('Content-Type', 'text/csv; charset=utf-8')
  c.header('Content-Disposition', `attachment; filename="tax-return-${period}.csv"`)
  return c.text(csv)
})

reportsRouter.get('/withholding-certificates', async (c) => {
  const tenant = c.get('tenant')
  const period = c.req.query('period') ?? new Date().toISOString().slice(0, 7)
  const bounds = periodBounds(period)
  if (!bounds) return c.json({ error: 'Parameter period harus YYYY-MM' }, 400)
  const rows = await db.execute(sql`
    select b.bill_number, b.bill_date, b.withholding_rate, b.withholding_amount, v.company_name as vendor_name
    from vendor_bills b
    left join vendors v on v.id = b.vendor_id
    where b.tenant_id = ${tenant.tenantId} and b.status not in ('draft', 'cancelled')
      and b.withholding_amount > 0
      and b.bill_date >= ${bounds.start} and b.bill_date < ${bounds.endExclusive}
    order by b.bill_date, b.bill_number
  `)
  const items = rows as unknown as Array<Record<string, unknown>>
  const total = items.reduce((a, r) => a + toCents(String(r.withholding_amount)), 0n)
  return c.json({
    period,
    certificates: items.map((r) => ({
      billNumber: String(r.bill_number),
      billDate: String(r.bill_date).slice(0, 10),
      vendorName: r.vendor_name != null ? String(r.vendor_name) : null,
      withholdingRate: r.withholding_rate != null ? String(r.withholding_rate) : null,
      withholdingAmount: String(r.withholding_amount),
    })),
    totalWithheld: fromCents(total),
  })
})

const taxPaymentSchema = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  paymentDate: z.string().optional(),
  method: z.enum(['bank_transfer', 'payment_gateway', 'cheque', 'cash']).default('bank_transfer'),
  reference: z.string().max(100).optional(),
})

reportsRouter.post('/tax-payments', validate(taxPaymentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof taxPaymentSchema>(c, 'json')!
  if (!periodBounds(body.period)) return c.json({ error: 'Format period harus YYYY-MM' }, 400)
  try {
    const saved = await db.transaction(async (tx) => {
      await ensureDefaultAccounts(tx, tenant.tenantId)
      const amountCents = toCents(body.amount)
      if (amountCents <= 0n) throw new JournalPostingError(400, 'Nominal setoran pajak harus lebih besar dari 0')
      const [row] = await tx.insert(taxPayments).values({
        tenantId: tenant.tenantId,
        period: body.period,
        amount: fromCents(amountCents),
        paymentDate: body.paymentDate ?? ymd(),
        method: body.method,
        reference: body.reference ?? null,
        createdBy: authUser.id,
      }).returning()
      const payDate = body.paymentDate ?? ymd()
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: String(payDate).slice(0, 10),
        sourceType: 'tax_payment',
        sourceId: row.id,
        memo: `Setoran PPN periode ${body.period}`,
        lines: [
          { accountType: 'tax_payable', debitCents: amountCents, description: `Setoran PPN ${body.period}` },
          body.method === 'cash'
            ? { accountType: 'cash' as const, creditCents: amountCents, description: `Setoran PPN ${body.period}` }
            : { accountType: 'cash' as const, creditCents: amountCents, description: `Setoran PPN ${body.period}` },
        ],
      })
      return row
    })
    await recordAudit(c, tenant.tenantId, { action: 'tax_payment.create', module: 'finance', recordId: saved.id, newValues: { period: saved.period, amount: saved.amount } })
    return c.json({ taxPayment: saved }, 201)
  } catch (err) {
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

/** Follow-up: daftar tunggakan jatuh tempo untuk ditagih/dibayar. */
reportsRouter.get('/follow-up', async (c) => {
  const tenant = c.get('tenant')
  const asOf = c.req.query('asOf') ?? new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return c.json({ error: 'Parameter asOf harus YYYY-MM-DD' }, 400)

  const invRows = await db.execute(sql`
    select i.id, i.invoice_number, i.due_date, i.client_id, cl.name as client_name,
           cl.pic_email, cl.pic_phone, cl.billing_email,
           (i.grand_total - i.credited_amount - coalesce((select sum(amount + discount_amount) from payments_received p where p.invoice_id = i.id and p.voided_at is null), 0)) as remaining
    from invoices i
    left join clients cl on cl.id = i.client_id
    where i.tenant_id = ${tenant.tenantId} and i.invoice_type in ('invoice', 'down_payment')
      and i.status in ('sent', 'partially_paid', 'overdue')
      and i.due_date < ${asOf}
      and i.deleted_at is null
    order by i.due_date asc
  `)
  const billRows = await db.execute(sql`
    select b.id, b.bill_number, b.due_date, b.vendor_id, v.company_name as vendor_name,
           (b.grand_total - b.withholding_amount - b.amount_paid) as remaining
    from vendor_bills b
    left join vendors v on v.id = b.vendor_id
    where b.tenant_id = ${tenant.tenantId}
      and b.status in ('posted', 'partially_paid')
      and b.due_date < ${asOf}
      and b.deleted_at is null
    order by b.due_date asc
  `)
  const asOfMs = new Date(`${asOf}T00:00:00Z`).getTime()
  const daysOverdue = (due: string) => Math.max(0, Math.floor((asOfMs - new Date(`${due.slice(0, 10)}T00:00:00Z`).getTime()) / 86400000))
  const invoices = (invRows as unknown as Array<Record<string, unknown>>)
    .filter((r) => toCents(String(r.remaining)) > 0n)
    .map((r) => ({
      id: String(r.id), invoiceNumber: String(r.invoice_number), dueDate: String(r.due_date).slice(0, 10),
      clientId: r.client_id != null ? String(r.client_id) : null,
      clientName: r.client_name != null ? String(r.client_name) : null,
      email: (r.billing_email as string | null) ?? (r.pic_email as string | null) ?? null,
      phone: (r.pic_phone as string | null) ?? null,
      remaining: String(r.remaining),
      daysOverdue: daysOverdue(String(r.due_date)),
    }))
  const bills = (billRows as unknown as Array<Record<string, unknown>>)
    .filter((r) => toCents(String(r.remaining)) > 0n)
    .map((r) => ({
      id: String(r.id), billNumber: String(r.bill_number), dueDate: String(r.due_date).slice(0, 10),
      vendorId: String(r.vendor_id), vendorName: r.vendor_name != null ? String(r.vendor_name) : null,
      remaining: String(r.remaining),
      daysOverdue: daysOverdue(String(r.due_date)),
    }))
  return c.json({
    asOf,
    invoices,
    bills,
    totals: {
      invoicesRemaining: fromCents(invoices.reduce((a, i) => a + toCents(i.remaining), 0n)),
      billsRemaining: fromCents(bills.reduce((a, b) => a + toCents(b.remaining), 0n)),
      count: invoices.length + bills.length,
    },
  })
})

// ── Journal audit & verifikasi hash chain (data inalterability) ──
reportsRouter.get('/journal-audit', async (c) => {
  const tenant = c.get('tenant')
  const from = c.req.query('from') ?? null
  const to = c.req.query('to') ?? null
  const sourceType = c.req.query('sourceType') ?? null
  const rows = await db.execute(sql`
    select je.id, je.journal_number, je.entry_date::text as entry_date, je.source_type, je.source_number,
           je.memo, je.reversal_of_id, je.reversed_by_id, u.full_name as created_by_name,
           coalesce(sum(jl.debit), 0) as total_debit, count(jl.id)::int as line_count
    from journal_entries je
    left join users u on u.id = je.created_by
    left join journal_lines jl on jl.journal_entry_id = je.id
    where je.tenant_id = ${tenant.tenantId}
      ${from ? sql`and je.entry_date >= ${from}` : sql``}
      ${to ? sql`and je.entry_date <= ${to}` : sql``}
      ${sourceType ? sql`and je.source_type = ${sourceType}` : sql``}
    group by je.id, u.full_name
    order by je.journal_number desc
    limit 500
  `)
  return c.json({
    entries: (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id), journalNumber: String(r.journal_number), entryDate: String(r.entry_date).slice(0, 10),
      sourceType: String(r.source_type), sourceNumber: (r.source_number as string | null) ?? null,
      memo: (r.memo as string | null) ?? null,
      isReversal: r.reversal_of_id != null,
      reversed: r.reversed_by_id != null,
      createdByName: (r.created_by_name as string | null) ?? null,
      totalDebit: String(r.total_debit), lineCount: Number(r.line_count ?? 0),
    })),
  })
})

reportsRouter.get('/hash-chain/verify', async (c) => {
  const tenant = c.get('tenant')
  const { createHash } = await import('node:crypto')
  const entries = await db.select().from(journalEntries)
    .where(eq(journalEntries.tenantId, tenant.tenantId))
    .orderBy(asc(journalEntries.journalNumber))
  const linesByEntry = await db.select().from(journalLines).where(eq(journalLines.tenantId, tenant.tenantId))
  const linesMap = new Map<string, typeof linesByEntry>()
  for (const l of linesByEntry) {
    const arr = linesMap.get(l.journalEntryId) ?? []
    arr.push(l)
    linesMap.set(l.journalEntryId, arr)
  }
  let prevHash = 'GENESIS'
  let checked = 0
  for (const e of entries) {
    const lines = (linesMap.get(e.id) ?? []).map((l) => `${l.accountId}:${toCents(String(l.debit))}:${toCents(String(l.credit))}:${l.description ?? ''}:${l.clientId ?? ''}:${l.taxCodeId ?? ''}:${l.analyticAccountId ?? ''}`).sort()
    const expected = createHash('sha256').update([
      prevHash, tenant.tenantId, e.journalNumber, String(e.entryDate).slice(0, 10), e.sourceType, e.sourceId,
      e.memo ?? '', lines.join(';'),
    ].join('|')).digest('hex')
    const storedPrev = (e as any).prevHash as string | null
    const storedHash = (e as any).entryHash as string | null
    if (storedHash !== null && (storedPrev !== prevHash || storedHash !== expected)) {
      return c.json({ ok: false, checked, brokenAt: e.journalNumber })
    }
    if (storedHash === null) {
      return c.json({ ok: false, checked, brokenAt: e.journalNumber, reason: 'entry_hash kosong (backfill belum dijalankan)' })
    }
    prevHash = expected
    checked++
  }
  return c.json({ ok: true, checked })
})

// ── Laporan manajemen ──
reportsRouter.get('/executive-summary', async (c) => {
  const tenant = c.get('tenant')
  const asOf = c.req.query('asOf') ?? new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return c.json({ error: 'Parameter asOf harus YYYY-MM-DD' }, 400)
  const monthStart = `${asOf.slice(0, 7)}-01`
  const cashRows = await db.execute(sql`
    select coalesce(sum(jl.debit - jl.credit), 0) as balance
    from journal_lines jl
    join journal_entries je on je.id = jl.journal_entry_id
    join accounts a on a.id = jl.account_id
    where je.tenant_id = ${tenant.tenantId} and a.type = 'cash' and je.entry_date <= ${asOf}
  `)
  const arRows = await db.execute(sql`
    select
      coalesce(sum(i.grand_total - i.credited_amount - coalesce((select sum(amount + discount_amount) from payments_received p where p.invoice_id = i.id and p.voided_at is null), 0)) filter (where i.status in ('sent','partially_paid','overdue')), 0) as open_amount,
      coalesce(sum(i.grand_total - i.credited_amount - coalesce((select sum(amount + discount_amount) from payments_received p where p.invoice_id = i.id and p.voided_at is null), 0)) filter (where i.status in ('sent','partially_paid','overdue') and i.due_date < ${asOf}), 0) as overdue_amount
    from invoices i
    where i.tenant_id = ${tenant.tenantId} and i.invoice_type in ('invoice', 'down_payment') and i.deleted_at is null
  `)
  const apRows = await db.execute(sql`
    select
      coalesce(sum(b.grand_total - b.withholding_amount - b.amount_paid) filter (where b.status in ('posted','partially_paid')), 0) as open_amount,
      coalesce(sum(b.grand_total - b.withholding_amount - b.amount_paid) filter (where b.status in ('posted','partially_paid') and b.due_date < ${asOf}), 0) as overdue_amount
    from vendor_bills b
    where b.tenant_id = ${tenant.tenantId} and b.deleted_at is null
  `)
  const mtdRows = await db.execute(sql`
    select a.type,
           coalesce(sum(jl.credit - jl.debit), 0) as net_credit
    from journal_lines jl
    join journal_entries je on je.id = jl.journal_entry_id
    join accounts a on a.id = jl.account_id
    where je.tenant_id = ${tenant.tenantId}
      and je.entry_date >= ${monthStart} and je.entry_date <= ${asOf}
      and a.type in ('revenue', 'expense')
    group by a.type
  `)
  const cash = String((cashRows as unknown as Array<Record<string, unknown>>)[0]?.balance ?? '0.00')
  const ar = (arRows as unknown as Array<Record<string, unknown>>)[0] ?? {}
  const ap = (apRows as unknown as Array<Record<string, unknown>>)[0] ?? {}
  let revenueMtd = 0n
  let expenseMtd = 0n
  for (const r of mtdRows as unknown as Array<Record<string, unknown>>) {
    if (r.type === 'revenue') revenueMtd = toCents(String(r.net_credit))
    if (r.type === 'expense') expenseMtd = -toCents(String(r.net_credit))
  }
  return c.json({
    asOf,
    cashBalance: cash,
    receivablesOpen: String(ar.open_amount ?? '0.00'),
    receivablesOverdue: String(ar.overdue_amount ?? '0.00'),
    payablesOpen: String(ap.open_amount ?? '0.00'),
    payablesOverdue: String(ap.overdue_amount ?? '0.00'),
    revenueMtd: fromCents(revenueMtd),
    expenseMtd: fromCents(expenseMtd),
    netMtd: fromCents(revenueMtd - expenseMtd),
  })
})

reportsRouter.get('/invoice-analysis', async (c) => {
  const tenant = c.get('tenant')
  const from = c.req.query('from') ?? null
  const to = c.req.query('to') ?? null
  const groupBy = c.req.query('groupBy') ?? 'client'
  if (!['client', 'month', 'status'].includes(groupBy)) return c.json({ error: 'groupBy harus client|month|status' }, 400)
  const groupExpr = groupBy === 'client' ? sql`i.client_id` : groupBy === 'month' ? sql`to_char(i.issue_date, 'YYYY-MM')` : sql`i.status`
  const rows = await db.execute(sql`
    select ${groupExpr} as grp,
           count(*)::int as invoice_count,
           coalesce(sum(i.grand_total), 0) as grand_total,
           coalesce(sum(i.amount_paid), 0) as amount_paid
    from invoices i
    where i.tenant_id = ${tenant.tenantId} and i.invoice_type in ('invoice', 'down_payment') and i.deleted_at is null
      ${from ? sql`and i.issue_date >= ${from}` : sql``}
      ${to ? sql`and i.issue_date <= ${to}` : sql``}
    group by grp
    order by grand_total desc
  `)
  const clientNames = new Map<string, string>()
  if (groupBy === 'client') {
    const clientRows = await db.execute(sql`select id, name from clients where tenant_id = ${tenant.tenantId}`)
    for (const r of clientRows as unknown as Array<Record<string, unknown>>) clientNames.set(String(r.id), String(r.name))
  }
  return c.json({
    groupBy,
    rows: (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
      key: r.grp != null ? String(r.grp) : null,
      label: groupBy === 'client' ? (clientNames.get(String(r.grp)) ?? '—') : (r.grp != null ? String(r.grp) : '—'),
      invoiceCount: Number(r.invoice_count ?? 0),
      grandTotal: String(r.grand_total),
      amountPaid: String(r.amount_paid),
    })),
  })
})

reportsRouter.get('/product-margins', async (c) => {
  const tenant = c.get('tenant')
  const from = c.req.query('from') ?? null
  const to = c.req.query('to') ?? null
  const rows = await db.execute(sql`
    with rev as (
      select coalesce(it.catalog_item_id, '00000000-0000-0000-0000-000000000000'::uuid) as item_id, it.item_name,
             sum(it.amount) as revenue, 0 as cost
      from invoice_items it
      join invoices i on i.id = it.invoice_id
      where i.tenant_id = ${tenant.tenantId} and i.invoice_type in ('invoice', 'down_payment') and i.status not in ('draft', 'cancelled')
        ${from ? sql`and i.issue_date >= ${from}` : sql``}
        ${to ? sql`and i.issue_date <= ${to}` : sql``}
      group by coalesce(it.catalog_item_id, '00000000-0000-0000-0000-000000000000'::uuid), it.item_name
    ),
    posrev as (
      select coalesce(psl.catalog_item_id, '00000000-0000-0000-0000-000000000000'::uuid) as item_id, ci.name as item_name,
             sum(psl.unit_price * psl.quantity - psl.discount_amount) as revenue,
             sum(psl.unit_cost * psl.quantity) as cost
      from pos_sale_lines psl
      join pos_sales ps on ps.id = psl.pos_sale_id
      left join catalog_items ci on ci.id = psl.catalog_item_id
      where ps.tenant_id = ${tenant.tenantId} and ps.status in ('posted', 'partially_refunded')
        ${from ? sql`and ps.sold_at >= ${from}::timestamp` : sql``}
        ${to ? sql`and ps.sold_at < (${to}::date + 1)` : sql``}
      group by coalesce(psl.catalog_item_id, '00000000-0000-0000-0000-000000000000'::uuid), ci.name
    )
    select coalesce(r.item_id, p.item_id) as item_id,
           coalesce(r.item_name, p.item_name, 'Item') as item_name,
           coalesce(r.revenue, 0) + coalesce(p.revenue, 0) as revenue,
           coalesce(r.cost, 0) + coalesce(p.cost, 0) as cost
    from rev r
    full outer join posrev p on p.item_id = r.item_id
    order by revenue desc
    limit 200
  `)
  return c.json({
    rows: (rows as unknown as Array<Record<string, unknown>>).map((r) => {
      const revenue = toCents(String(r.revenue))
      const cost = toCents(String(r.cost))
      const margin = revenue - cost
      return {
        itemId: String(r.item_id),
        itemName: String(r.item_name),
        revenue: fromCents(revenue),
        cost: fromCents(cost),
        margin: fromCents(margin),
        marginPct: revenue > 0n ? String(Number((margin * 10000n) / revenue) / 100) : '0',
      }
    }),
  })
})

reportsRouter.get('/budget-vs-actual', async (c) => {
  const tenant = c.get('tenant')
  const year = Number(c.req.query('year') ?? new Date().getFullYear())
  const month = Number(c.req.query('month') ?? (new Date().getMonth() + 1))
  if (!Number.isInteger(year) || month < 1 || month > 12) return c.json({ error: 'Parameter year/month tidak valid' }, 400)
  const start = `${year}-${String(month).padStart(2, '0')}-01`
  const endExclusive = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`
  const budgets = await db.select().from(departmentBudgets)
    .where(and(eq(departmentBudgets.tenantId, tenant.tenantId), eq(departmentBudgets.periodYear, year), eq(departmentBudgets.periodMonth, month)))
  const actualRows = await db.execute(sql`
    select aa.name as department, coalesce(sum(jl.debit - jl.credit), 0) as actual
    from journal_lines jl
    join journal_entries je on je.id = jl.journal_entry_id
    join accounts a on a.id = jl.account_id
    join analytic_accounts aa on aa.id = jl.analytic_account_id
    where je.tenant_id = ${tenant.tenantId} and a.type = 'expense'
      and je.entry_date >= ${start} and je.entry_date < ${endExclusive}
    group by aa.name
  `)
  const actualByDept = new Map<string, bigint>()
  for (const r of actualRows as unknown as Array<Record<string, unknown>>) {
    actualByDept.set(String(r.department), toCents(String(r.actual)))
  }
  const rows = budgets.map((b) => {
    const allocated = toCents(b.allocatedBudget)
    const actual = actualByDept.get(b.department) ?? 0n
    return {
      id: b.id, department: b.department,
      allocatedBudget: fromCents(allocated),
      actual: fromCents(actual),
      remaining: fromCents(allocated - actual),
      pctUsed: allocated > 0n ? String(Number((actual * 10000n) / allocated) / 100) : '0',
    }
  })
  const totals = rows.reduce((a, r) => ({
    allocated: a.allocated + toCents(r.allocatedBudget),
    actual: a.actual + toCents(r.actual),
  }), { allocated: 0n, actual: 0n })
  return c.json({
    year, month, rows,
    totals: { allocatedBudget: fromCents(totals.allocated), actual: fromCents(totals.actual) },
  })
})

// ── Deferrals (pendapatan/beban ditangguhkan) ──
const deferralSchema = z.object({
  kind: z.enum(['revenue', 'expense']),
  name: z.string().min(1).max(255),
  accountCode: z.string().min(1).max(20),
  totalAmount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  months: z.number().int().min(1).max(600),
  clientId: z.string().uuid().nullable().optional(),
})

async function resolveAccountByCodeForReport(tx: any, tenantId: string, code: string): Promise<string> {
  const { ensureDefaultAccounts } = await import('../../../lib/journal')
  await ensureDefaultAccounts(tx, tenantId)
  const rows = await tx.execute(sql`
    select id from accounts where tenant_id = ${tenantId} and code = ${code} and is_active = true limit 1
  `)
  const id = (rows as unknown as Array<Record<string, unknown>>)[0]?.id as string | undefined
  if (!id) throw new JournalPostingError(400, `Akun ${code} tidak ditemukan/aktif`)
  return id
}

reportsRouter.get('/deferrals', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(deferrals)
    .where(and(eq(deferrals.tenantId, tenant.tenantId), eq(deferrals.isActive, true)))
    .orderBy(desc(deferrals.createdAt))
  return c.json({ deferrals: rows, total: rows.length })
})

reportsRouter.post('/deferrals', validate(deferralSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof deferralSchema>(c, 'json')!
  try {
    const saved = await db.transaction(async (tx) => {
      const accountId = await resolveAccountByCodeForReport(tx, tenant.tenantId, body.accountCode)
      const totalCents = toCents(body.totalAmount)
      if (totalCents <= 0n) throw new JournalPostingError(400, 'Nominal deferral harus lebih besar dari 0')
      const [row] = await tx.insert(deferrals).values({
        tenantId: tenant.tenantId, kind: body.kind, name: body.name.trim(),
        accountCode: body.accountCode, totalAmount: fromCents(totalCents),
        recognizedAmount: '0.00', startDate: body.startDate, months: body.months,
        clientId: body.clientId ?? null, createdBy: authUser.id,
      }).returning()
      const deferredAccountId = await resolveAccountByCodeForReport(tx, tenant.tenantId, body.kind === 'revenue' ? '2106' : '1105')
      await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: body.startDate,
        sourceType: 'deferral_initial',
        sourceId: row.id,
        memo: `Deferral ${body.name} (${body.kind})`,
        lines: body.kind === 'revenue'
          ? [
              { accountType: 'receivable' as const, debitCents: totalCents, clientId: body.clientId ?? undefined, description: `Deferral ${body.name}` },
              { accountId: deferredAccountId, creditCents: totalCents, description: `Pendapatan ditangguhkan ${body.name}` },
            ]
          : [
              { accountId: deferredAccountId, debitCents: totalCents, description: `Beban ditangguhkan ${body.name}` },
              { accountType: 'payable' as const, creditCents: totalCents, description: `Deferral ${body.name}` },
            ],
      })
      void accountId
      return row
    })
    return c.json({ deferral: saved }, 201)
  } catch (err) {
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const deferralRunSchema = z.object({ throughDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
reportsRouter.post('/deferrals/run', validate(deferralRunSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof deferralRunSchema>(c, 'json')!
  try {
    const results = await db.transaction(async (tx) => {
      const rows = await tx.select().from(deferrals)
        .where(and(eq(deferrals.tenantId, tenant.tenantId), eq(deferrals.isActive, true)))
      const out: Array<{ id: string; name: string; recognizedNow: string }> = []
      for (const d of rows) {
        const start = new Date(`${String(d.startDate).slice(0, 10)}T00:00:00Z`)
        const through = new Date(`${body.throughDate}T00:00:00Z`)
        let elapsed = (through.getUTCFullYear() - start.getUTCFullYear()) * 12 + (through.getUTCMonth() - start.getUTCMonth()) + 1
        if (through.getTime() < start.getTime()) elapsed = 0
        if (elapsed > d.months) elapsed = d.months
        if (elapsed < 0) elapsed = 0
        const totalCents = toCents(d.totalAmount)
        const target = elapsed >= d.months ? totalCents : divRoundHalfUp(totalCents * BigInt(elapsed), BigInt(d.months))
        const already = toCents(d.recognizedAmount)
        const delta = target - already
        if (delta <= 0n) continue
        const targetAccountId = await resolveAccountByCodeForReport(tx, tenant.tenantId, d.accountCode)
        const deferredAccountId = await resolveAccountByCodeForReport(tx, tenant.tenantId, d.kind === 'revenue' ? '2106' : '1105')
        await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: body.throughDate,
          sourceType: 'deferral_recognition',
          sourceId: d.id,
          memo: `Pengakuan deferral ${d.name}`,
          lines: d.kind === 'revenue'
            ? [
                { accountId: deferredAccountId, debitCents: delta, description: `Pengakuan pendapatan ditangguhkan ${d.name}` },
                { accountId: targetAccountId, creditCents: delta, description: `Pendapatan ${d.name}` },
              ]
            : [
                { accountId: targetAccountId, debitCents: delta, description: `Beban ${d.name}` },
                { accountId: deferredAccountId, creditCents: delta, description: `Pengakuan beban ditangguhkan ${d.name}` },
              ],
        })
        await tx.update(deferrals).set({ recognizedAmount: fromCents(target), updatedAt: new Date() }).where(eq(deferrals.id, d.id))
        out.push({ id: d.id, name: d.name, recognizedNow: fromCents(delta) })
      }
      return out
    })
    return c.json({ posted: results, count: results.length })
  } catch (err) {
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})
