import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { eq, and, desc, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { bankStatements, bankStatementLines, accounts, journalEntries, reconciliationModels } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { recordAuditTx } from '../../../lib/audit'
import { toCents, fromCents } from '../../../lib/money'
import { ensureDefaultAccounts, postJournalEntry, findEntryBySource, reverseJournalEntry, JournalPostingError } from '../../../lib/journal'
import { parseStatementCsv, StatementCsvError } from '../../../lib/bank-statement-csv'

type Variables = AuthVariables & TenantVariables

// Bank statement import (T-BANK-2). B1: payload lines JSON (parser CSV
// di UI menyusul); B2: jurnal kas memakai akun existing `1001`;
// B3: sisi lawan setiap line masuk akun penampungan `1009` sampai
// matching T-BANK-3; B4 matching belum dibangun di tahap ini.
export const bankStatementsRouter = new Hono<{ Variables: Variables }>()
bankStatementsRouter.use('*', authMiddleware)
bankStatementsRouter.use('*', tenantMiddleware)
bankStatementsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
bankStatementsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const ymdSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal harus format YYYY-MM-DD')
const signedMoney = z.string().regex(/^-?\d+(\.\d{1,2})?$/, 'Nominal harus desimal skala-2 bertanda')

const importLineSchema = z.object({
  date: ymdSchema,
  description: z.string().trim().min(1).max(1000),
  amount: signedMoney,
  reference: z.string().max(100).optional(),
})

const importSchema = z.object({
  statementNumber: z.string().trim().min(1).max(100).optional(),
  bankName: z.string().max(255).optional(),
  accountNumber: z.string().max(100).optional(),
  periodStart: ymdSchema,
  periodEnd: ymdSchema,
  sourceFileName: z.string().max(255).optional(),
  externalRef: z.string().max(100).optional(),
  lines: z.array(importLineSchema).min(1).max(500).optional(),
  csvText: z.string().min(1).max(1000000).optional(),
  columnMapping: z.object({
    date: z.string().optional(),
    description: z.string().optional(),
    amount: z.string().optional(),
    debit: z.string().optional(),
    credit: z.string().optional(),
    reference: z.string().optional(),
  }).optional(),
  dateFormat: z.enum(['auto', 'ymd', 'dmy', 'ymd-compact']).optional(),
})

bankStatementsRouter.post('/import', validate(importSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof importSchema>(c, 'json')!

  if (body.periodEnd < body.periodStart) {
    return c.json({ error: 'Rentang periode statement tidak valid' }, 400)
  }

  let effectiveLines = body.lines ?? []
  if (body.csvText) {
    try {
      effectiveLines = parseStatementCsv(body.csvText, {
        mapping: body.columnMapping,
        dateFormat: body.dateFormat,
      })
    } catch (e) {
      if (e instanceof StatementCsvError) {
        return c.json({ error: e.row ? `Baris ${e.row}: ${e.message}` : e.message }, 400)
      }
      throw e
    }
  }
  if (effectiveLines.length === 0) {
    return c.json({ error: 'lines atau csvText wajib diisi' }, 400)
  }

  for (const line of effectiveLines) {
    if (toCents(line.amount) === 0n) {
      return c.json({ error: 'Nominal baris statement tidak boleh nol' }, 400)
    }
    if (line.date < body.periodStart || line.date > body.periodEnd) {
      return c.json({ error: 'Tanggal baris di luar rentang periode statement' }, 400)
    }
  }

  try {
    const result = await db.transaction(async (tx) => {
      await ensureDefaultAccounts(tx, tenant.tenantId)
      const [suspense] = await tx.select({ id: accounts.id }).from(accounts)
        .where(and(eq(accounts.tenantId, tenant.tenantId), eq(accounts.code, '1009')))
      if (!suspense) throw new Error('Akun penampungan bank 1009 tidak ditemukan')

      const statementNumber = body.statementNumber
        ?? await nextDocumentNumber(tx, tenant.tenantId, 'bank_statement', new Date())

      const [statement] = await tx.insert(bankStatements).values({
        tenantId: tenant.tenantId,
        statementNumber,
        bankName: body.bankName ?? null,
        accountNumber: body.accountNumber ?? null,
        periodStart: body.periodStart,
        periodEnd: body.periodEnd,
        sourceFileName: body.sourceFileName ?? null,
        externalRef: body.externalRef ?? null,
        createdBy: authUser.id,
      }).returning()

      let totalCents = 0n
      const createdLines: Array<typeof bankStatementLines.$inferSelect> = []
      for (const line of effectiveLines) {
        const amountCents = toCents(line.amount)
        totalCents += amountCents
        const abs = amountCents < 0n ? -amountCents : amountCents

        const [row] = await tx.insert(bankStatementLines).values({
          tenantId: tenant.tenantId,
          statementId: statement.id,
          lineDate: line.date,
          description: line.description,
          amount: fromCents(amountCents),
          reference: line.reference ?? null,
        }).returning()

        const entry = await postJournalEntry(tx, tenant.tenantId, authUser.id, {
          entryDate: line.date,
          sourceType: 'bank_statement_line',
          sourceId: row.id,
          sourceNumber: statementNumber,
          memo: line.description,
          lines: amountCents > 0n
            ? [
                { accountType: 'cash', debitCents: abs, description: `Mutasi masuk ${statementNumber}` },
                { accountId: suspense.id, creditCents: abs, description: `Penampungan ${statementNumber}` },
              ]
            : [
                { accountId: suspense.id, debitCents: abs, description: `Penampungan ${statementNumber}` },
                { accountType: 'cash', creditCents: abs, description: `Mutasi keluar ${statementNumber}` },
              ],
        })

        const [updated] = await tx.update(bankStatementLines)
          .set({ journalEntryId: entry.id })
          .where(eq(bankStatementLines.id, row.id))
          .returning()
        createdLines.push(updated)
      }

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'bank_statement.import', module: 'finance', recordId: statement.id,
        newValues: {
          statementNumber, lines: createdLines.length, importSource: body.csvText ? 'csv' : 'json', totalAmount: fromCents(totalCents),
          periodStart: body.periodStart, periodEnd: body.periodEnd,
        },
      }, auditMeta(c))

      return { statement, lines: createdLines }
    })
    return c.json(result, 201)
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Nomor statement sudah pernah diimpor untuk tenant ini' }, 409)
    }
    throw e
  }
})

bankStatementsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(bankStatements)
    .where(eq(bankStatements.tenantId, tenant.tenantId))
    .orderBy(desc(bankStatements.createdAt))
    .limit(50)

  const out = []
  for (const row of rows) {
    const lines = await db.select({ amount: bankStatementLines.amount }).from(bankStatementLines)
      .where(and(
        eq(bankStatementLines.statementId, row.id),
        eq(bankStatementLines.tenantId, tenant.tenantId),
      ))
    const total = lines.reduce((acc, l) => acc + toCents(l.amount), 0n)
    out.push({ ...row, lineCount: lines.length, totalAmount: fromCents(total) })
  }
  return c.json({ statements: out, total: out.length })
})

// ── Model rekonsiliasi ──
const recoModelSchema = z.object({
  name: z.string().min(1).max(255),
  matchText: z.string().max(255).nullable().optional(),
  matchAmount: z.string().regex(/^\d+(\.\d{1,2})?$/).nullable().optional(),
  accountId: z.string().uuid(),
})

bankStatementsRouter.get('/reconciliation-models', async (c) => {
  const tenant = c.get('tenant')
  const rows = await db.select().from(reconciliationModels)
    .where(and(eq(reconciliationModels.tenantId, tenant.tenantId), eq(reconciliationModels.isActive, true)))
    .orderBy(reconciliationModels.name)
  return c.json({ models: rows, total: rows.length })
})

bankStatementsRouter.post('/reconciliation-models', validate(recoModelSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof recoModelSchema>(c, 'json')!
  const [account] = await db.select().from(accounts)
    .where(and(eq(accounts.id, body.accountId), eq(accounts.tenantId, tenant.tenantId))).limit(1)
  if (!account) return c.json({ error: 'Account not found in this tenant' }, 404)
  const [row] = await db.insert(reconciliationModels).values({
    tenantId: tenant.tenantId, name: body.name.trim(),
    matchText: body.matchText ?? null, matchAmount: body.matchAmount ?? null, accountId: body.accountId,
  }).returning()
  return c.json({ model: row }, 201)
})

bankStatementsRouter.patch('/reconciliation-models/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; matchText?: string | null; matchAmount?: string | null; accountId?: string; isActive?: boolean }
  const [existing] = await db.select().from(reconciliationModels)
    .where(and(eq(reconciliationModels.id, id), eq(reconciliationModels.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Reconciliation model not found' }, 404)
  const [updated] = await db.update(reconciliationModels).set({
    ...(body.name !== undefined ? { name: String(body.name).slice(0, 255) } : {}),
    ...(body.matchText !== undefined ? { matchText: body.matchText } : {}),
    ...(body.matchAmount !== undefined ? { matchAmount: body.matchAmount } : {}),
    ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
    ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
    updatedAt: new Date(),
  }).where(eq(reconciliationModels.id, id)).returning()
  return c.json({ model: updated })
})

bankStatementsRouter.delete('/reconciliation-models/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [existing] = await db.select().from(reconciliationModels)
    .where(and(eq(reconciliationModels.id, id), eq(reconciliationModels.tenantId, tenant.tenantId))).limit(1)
  if (!existing) return c.json({ error: 'Reconciliation model not found' }, 404)
  await db.update(reconciliationModels).set({ isActive: false, updatedAt: new Date() }).where(eq(reconciliationModels.id, id))
  return c.json({ message: 'Reconciliation model deactivated' })
})

const applyModelSchema = z.object({ modelId: z.string().uuid() })
bankStatementsRouter.post('/:id/lines/:lineId/apply-model', validate(applyModelSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, lineId } = c.req.param()
  const body = getValidated<typeof applyModelSchema>(c, 'json')!
  try {
    const entry = await db.transaction(async (tx) => {
      const [model] = await tx.select().from(reconciliationModels)
        .where(and(eq(reconciliationModels.id, body.modelId), eq(reconciliationModels.tenantId, tenant.tenantId), eq(reconciliationModels.isActive, true))).limit(1)
      if (!model) throw new JournalPostingError(400, 'Reconciliation model not found')
      const lineRows = await tx.execute(sql`
        select id, amount, line_date, journal_entry_id from bank_statement_lines
        where id = ${lineId} and statement_id = ${id} and tenant_id = ${tenant.tenantId}
        for update
      `)
      const line = (lineRows as unknown as Array<Record<string, unknown>>)[0] as { id: string; amount: string; line_date: string; journal_entry_id: string | null } | undefined
      if (!line) throw new JournalPostingError(400, 'Bank statement line not found')
      if (line.journal_entry_id) {
        await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
          originalEntryId: line.journal_entry_id as string,
          sourceType: 'bank_statement_reclassify',
          sourceId: line.id,
          memo: `Reklasifikasi model ${model.name}`,
          entryDate: String(line.line_date).slice(0, 10),
        })
      }
      const amountCents = toCents(line.amount)
      if (amountCents === 0n) throw new JournalPostingError(400, 'Nominal line nol tidak dapat diterapkan model')
      const cashId = await cashAccountId(tx, tenant.tenantId)
      const absCents = amountCents < 0n ? -amountCents : amountCents
      const created = await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: String(line.line_date).slice(0, 10),
        sourceType: 'bank_statement_model',
        sourceId: line.id,
        memo: `Rekonsiliasi model ${model.name}`,
        lines: amountCents > 0n
          ? [
              { accountType: 'cash' as const, debitCents: absCents, description: `Model ${model.name}` },
              { accountId: model.accountId, creditCents: absCents, description: `Model ${model.name}` },
            ]
          : [
              { accountId: model.accountId, debitCents: absCents, description: `Model ${model.name}` },
              { accountType: 'cash' as const, creditCents: absCents, description: `Model ${model.name}` },
            ],
      })
      await tx.update(bankStatementLines).set({
        journalEntryId: created.id, matchedAt: new Date(), matchedBy: authUser.id,
      }).where(eq(bankStatementLines.id, line.id))
      void cashId
      return created
    })
    return c.json({ journalEntry: entry }, 201)
  } catch (err) {
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

const internalTransferSchema = z.object({
  fromAccountId: z.string().uuid(),
  toAccountId: z.string().uuid(),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  date: z.string().optional(),
  memo: z.string().max(500).optional(),
})

bankStatementsRouter.post('/internal-transfer', validate(internalTransferSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof internalTransferSchema>(c, 'json')!
  if (body.fromAccountId === body.toAccountId) return c.json({ error: 'Akun asal dan tujuan harus berbeda' }, 400)
  try {
    const entry = await db.transaction(async (tx) => {
      for (const accId of [body.fromAccountId, body.toAccountId]) {
        const [acc] = await tx.select().from(accounts)
          .where(and(eq(accounts.id, accId), eq(accounts.tenantId, tenant.tenantId))).limit(1)
        if (!acc) throw new JournalPostingError(400, 'Account not found in this tenant')
        if (acc.type !== 'cash') throw new JournalPostingError(400, 'Internal transfer hanya antar akun kas/bank')
      }
      const amountCents = toCents(body.amount)
      if (amountCents <= 0n) throw new JournalPostingError(400, 'Nominal transfer harus lebih besar dari 0')
      const { randomUUID } = await import('node:crypto')
      return postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: (body.date ? new Date(body.date) : new Date()).toISOString().slice(0, 10),
        sourceType: 'bank_internal_transfer',
        sourceId: randomUUID(),
        memo: body.memo ? `Transfer internal — ${body.memo}` : 'Transfer internal antar rekening',
        lines: [
          { accountId: body.toAccountId, debitCents: amountCents, description: 'Transfer masuk' },
          { accountId: body.fromAccountId, creditCents: amountCents, description: 'Transfer keluar' },
        ],
      })
    })
    return c.json({ journalEntry: entry }, 201)
  } catch (err) {
    if (err instanceof JournalPostingError) return c.json({ error: err.message }, err.status)
    throw err
  }
})

bankStatementsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [statement] = await db.select().from(bankStatements)
    .where(and(eq(bankStatements.id, id), eq(bankStatements.tenantId, tenant.tenantId)))
    .limit(1)
  if (!statement) return c.json({ error: 'Bank statement not found' }, 404)

  const lines = await db.select().from(bankStatementLines)
    .where(and(
      eq(bankStatementLines.statementId, id),
      eq(bankStatementLines.tenantId, tenant.tenantId),
    ))
    .orderBy(bankStatementLines.lineDate, bankStatementLines.createdAt)

  return c.json({ statement, lines })
})


type LockedLine = {
  id: string; amount: string; lineDate: string; journalEntryId: string | null
  matchedJournalEntryId: string | null
  matchedClearingEntryId: string | null
}

async function lockStatementLine(tx: Tx, tenantId: string, statementId: string, lineId: string): Promise<LockedLine | null> {
  const rows = await tx.execute(sql`
    select id, amount::text as amount, line_date::text as line_date, journal_entry_id, matched_journal_entry_id, matched_clearing_entry_id
    from bank_statement_lines
    where id = ${lineId} and statement_id = ${statementId} and tenant_id = ${tenantId}
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return {
    id: String(r.id),
    amount: String(r.amount),
    lineDate: String(r.line_date).slice(0, 10),
    journalEntryId: (r.journal_entry_id as string | null) ?? null,
    matchedJournalEntryId: (r.matched_journal_entry_id as string | null) ?? null,
    matchedClearingEntryId: (r.matched_clearing_entry_id as string | null) ?? null,
  }
}

async function cashAccountId(tx: Tx, tenantId: string): Promise<string> {
  await ensureDefaultAccounts(tx, tenantId)
  const [row] = await tx.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.code, '1001')))
  if (!row) throw new Error('Akun kas 1001 tidak ditemukan')
  return row.id
}

async function suspenseAccountId(tx: Tx, tenantId: string): Promise<string> {
  await ensureDefaultAccounts(tx, tenantId)
  const [row] = await tx.select({ id: accounts.id }).from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.code, '1009')))
  if (!row) throw new Error('Akun penampungan bank 1009 tidak ditemukan')
  return row.id
}

async function cashSumsForEntry(tx: Tx, tenantId: string, journalEntryId: string, cashId: string) {
  const rows = await tx.execute(sql`
    select coalesce(sum(debit), 0)::text as debit_sum, coalesce(sum(credit), 0)::text as credit_sum
    from journal_lines
    where tenant_id = ${tenantId} and journal_entry_id = ${journalEntryId} and account_id = ${cashId}
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  return { debit: toCents(String(r?.debit_sum ?? '0')), credit: toCents(String(r?.credit_sum ?? '0')) }
}

const matchSchema = z.object({ journalEntryId: z.string().uuid() })

// Matching (T-BANK-3): tautkan line ke jurnal existing (umumnya
// invoice_payment) dan posting entri pembersih penampungan agar kas
// tidak terhitung ganda antara jurnal pembayaran dan jurnal impor.
bankStatementsRouter.post('/:id/lines/:lineId/match', validate(matchSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, lineId } = c.req.param()
  const body = getValidated<typeof matchSchema>(c, 'json')!

  try {
    const result = await db.transaction(async (tx) => {
      const line = await lockStatementLine(tx, tenant.tenantId, id, lineId)
      if (!line) return { error: 'Bank statement line not found', status: 404 as const }
      if (line.matchedJournalEntryId) {
        return { error: 'Baris statement sudah direkonsiliasi', status: 409 as const }
      }

      const amountCents = toCents(line.amount)
      const abs = amountCents < 0n ? -amountCents : amountCents

      const [entry] = await tx.select().from(journalEntries)
        .where(and(eq(journalEntries.id, body.journalEntryId), eq(journalEntries.tenantId, tenant.tenantId)))
        .limit(1)
      if (!entry) return { error: 'Journal entry not found', status: 404 as const }
      if (entry.reversalOfId) return { error: 'Jurnal reversal tidak dapat direkonsiliasi', status: 400 as const }
      if (entry.id === line.journalEntryId) {
        return { error: 'Baris tidak dapat direkonsiliasi ke jurnal impornya sendiri', status: 400 as const }
      }
      if (entry.sourceType === 'bank_statement_line' || entry.sourceType === 'bank_statement_match') {
        return { error: 'Jurnal statement/matching tidak dapat menjadi target rekonsiliasi', status: 400 as const }
      }

      const cashId = await cashAccountId(tx, tenant.tenantId)
      const sums = await cashSumsForEntry(tx, tenant.tenantId, entry.id, cashId)
      const inflow = amountCents > 0n
      const directionOk = inflow
        ? sums.debit === abs && sums.credit === 0n
        : sums.credit === abs && sums.debit === 0n
      if (!directionOk) {
        const hasCash = sums.debit > 0n || sums.credit > 0n
        return {
          error: hasCash
            ? `Nominal/arahan mutasi kas jurnal tidak cocok dengan baris (baris ${fromCents(abs)}, jurnal debit kas ${fromCents(sums.debit)} kredit kas ${fromCents(sums.credit)})`
            : 'Jurnal tidak memiliki mutasi kas',
          status: 400 as const,
        }
      }

      const suspenseId = await suspenseAccountId(tx, tenant.tenantId)
      // sourceId UUID baru per matching: unique (tenant, source_type,
      // source_id) jurnal melarang entri pembersih kedua untuk line
      // yang sama sesudah unmatch; ID tersimpan di kolom line.
      const clearing = await postJournalEntry(tx, tenant.tenantId, authUser.id, {
        entryDate: line.lineDate,
        sourceType: 'bank_statement_match',
        sourceId: randomUUID(),
        sourceNumber: entry.journalNumber,
        lines: inflow
          ? [
              { accountId: suspenseId, debitCents: abs, description: `Rekonsiliasi ${entry.journalNumber}` },
              { accountType: 'cash', creditCents: abs, description: `Rekonsiliasi ${entry.journalNumber}` },
            ]
          : [
              { accountType: 'cash', debitCents: abs, description: `Rekonsiliasi ${entry.journalNumber}` },
              { accountId: suspenseId, creditCents: abs, description: `Rekonsiliasi ${entry.journalNumber}` },
            ],
      })

      const [updated] = await tx.update(bankStatementLines)
        .set({
          matchedJournalEntryId: entry.id,
          matchedClearingEntryId: clearing.id,
          matchedAt: new Date(),
          matchedBy: authUser.id,
        })
        .where(eq(bankStatementLines.id, line.id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'bank_statement.match', module: 'finance', recordId: line.id,
        newValues: {
          statementId: id, journalEntryId: entry.id,
          clearingJournalEntryId: clearing.id, amount: line.amount,
        },
      }, auditMeta(c))

      return { line: updated, clearingJournalEntryId: clearing.id }
    })

    if ('error' in result) return c.json({ error: result.error }, result.status)
    return c.json(result, 200)
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Jurnal sudah direkonsiliasi ke baris statement lain' }, 409)
    }
    throw e
  }
})

bankStatementsRouter.post('/:id/lines/:lineId/unmatch', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, lineId } = c.req.param()

  const result = await db.transaction(async (tx) => {
    const line = await lockStatementLine(tx, tenant.tenantId, id, lineId)
    if (!line) return { error: 'Bank statement line not found', status: 404 as const }
    if (!line.matchedJournalEntryId) {
      return { error: 'Baris statement belum direkonsiliasi', status: 409 as const }
    }

    const clearing = line.matchedClearingEntryId
      ? ((await tx.select().from(journalEntries)
          .where(and(eq(journalEntries.id, line.matchedClearingEntryId), eq(journalEntries.tenantId, tenant.tenantId)))
          .limit(1))[0] ?? null)
      : await findEntryBySource(tx, tenant.tenantId, 'bank_statement_match', line.id)
    if (clearing) {
      await reverseJournalEntry(tx, tenant.tenantId, authUser.id, {
        originalEntryId: clearing.id,
        sourceType: 'bank_statement_unmatch',
        sourceId: line.id,
        entryDate: line.lineDate,
        memo: 'Batal rekonsiliasi baris statement',
      })
    }

    const [updated] = await tx.update(bankStatementLines)
      .set({ matchedJournalEntryId: null, matchedClearingEntryId: null, matchedAt: null, matchedBy: null })
      .where(eq(bankStatementLines.id, line.id))
      .returning()

    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'bank_statement.unmatch', module: 'finance', recordId: line.id,
      oldValues: { matchedJournalEntryId: line.matchedJournalEntryId },
      newValues: { clearingJournalEntryId: clearing?.id ?? null },
    }, auditMeta(c))

    return { line: updated }
  })

  if ('error' in result) return c.json({ error: result.error }, result.status)
  return c.json(result, 200)
})

bankStatementsRouter.get('/:id/lines/:lineId/suggestions', async (c) => {
  const tenant = c.get('tenant')
  const { id, lineId } = c.req.param()

  const [line] = await db.select().from(bankStatementLines)
    .where(and(
      eq(bankStatementLines.id, lineId),
      eq(bankStatementLines.statementId, id),
      eq(bankStatementLines.tenantId, tenant.tenantId),
    ))
    .limit(1)
  if (!line) return c.json({ error: 'Bank statement line not found' }, 404)
  if (line.matchedJournalEntryId) return c.json({ suggestions: [] })

  const amountCents = toCents(line.amount)
  const abs = amountCents < 0n ? -amountCents : amountCents
  const inflow = amountCents > 0n

  const cashId = await cashAccountId(db as unknown as Tx, tenant.tenantId)
  const rows = await db.execute(sql`
    select je.id, je.journal_number, je.entry_date::text as entry_date, je.source_type, je.source_number
    from journal_entries je
    join journal_lines jl on jl.journal_entry_id = je.id and jl.account_id = ${cashId}
    where je.tenant_id = ${tenant.tenantId}
      and je.reversal_of_id is null
      and je.source_type not in ('bank_statement_line', 'bank_statement_match', 'bank_statement_unmatch')
      and je.id not in (select matched_journal_entry_id from bank_statement_lines where matched_journal_entry_id is not null)
    group by je.id
    having ${inflow ? sql`sum(jl.debit) = ${fromCents(abs)}::numeric and sum(jl.credit) = 0` : sql`sum(jl.credit) = ${fromCents(abs)}::numeric and sum(jl.debit) = 0`}
    order by abs(je.entry_date - ${line.lineDate}::date), je.entry_date desc
    limit 10
  `)

  const models = await db.select().from(reconciliationModels)
    .where(and(eq(reconciliationModels.tenantId, tenant.tenantId), eq(reconciliationModels.isActive, true)))
  const modelSuggestions = models.filter((m) => {
    const textOk = !m.matchText || String(line.description ?? '').toLowerCase().includes(m.matchText.toLowerCase())
    const amtOk = !m.matchAmount || toCents(String(m.matchAmount)) === abs
    return textOk && amtOk
  }).map((m) => ({
    modelId: m.id, modelName: m.name, accountId: m.accountId,
    matchText: m.matchText, matchAmount: m.matchAmount != null ? String(m.matchAmount) : null,
  }))

  return c.json({
    modelSuggestions,
    suggestions: (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
      journalEntryId: String(r.id),
      journalNumber: String(r.journal_number),
      entryDate: String(r.entry_date).slice(0, 10),
      sourceType: String(r.source_type),
      sourceNumber: (r.source_number as string | null) ?? null,
    })),
  })
})

export default bankStatementsRouter
