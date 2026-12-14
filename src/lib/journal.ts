import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { db } from '../db'
import { accounts, analyticAccounts, journalEntries, journalLines, tenants, type AccountType } from '../db/schema'
import { nextDocumentNumber } from './document-sequences'
import { fromCents, toCents } from './money'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Error posting jurnal berstatus HTTP; dilempar di dalam transaksi pemicu (rollback total). */
export class JournalPostingError extends Error {
  status: 400 | 409
  constructor(status: 400 | 409, message: string) {
    super(message)
    this.status = status
  }
}

const DEFAULT_ACCOUNTS: Array<{ code: string; name: string; type: AccountType }> = [
  { code: '1001', name: 'Kas & Bank', type: 'cash' },
  { code: '1009', name: 'Penampungan Bank', type: 'cash' },
  { code: '1101', name: 'Piutang Usaha', type: 'receivable' },
  { code: '1401', name: 'Persediaan', type: 'inventory' },
  { code: '2101', name: 'PPN Terutang', type: 'tax_payable' },
  { code: '2102', name: 'Hutang Usaha', type: 'payable' },
  { code: '2103', name: 'Hutang Gaji', type: 'payable' },
  { code: '4101', name: 'Pendapatan', type: 'revenue' },
  { code: '6101', name: 'Beban Gaji', type: 'expense' },
  { code: '6102', name: 'Beban Pokok Penjualan', type: 'expense' },
  { code: '9101', name: 'Selisih Kas POS', type: 'expense' },
  { code: '1501', name: 'Aset Tetap', type: 'fixed_asset' },
  { code: '1591', name: 'Akumulasi Penyusutan', type: 'accumulated_depreciation' },
  { code: '6103', name: 'Beban Penyusutan', type: 'expense' },
  { code: '1104', name: 'PPN Masukan', type: 'receivable' },
  { code: '6104', name: 'Beban Operasional', type: 'expense' },
  { code: '6105', name: 'Diskon Penjualan', type: 'expense' },
  { code: '1105', name: 'Beban Ditangguhkan', type: 'receivable' },
  { code: '2105', name: 'Hutang Bank', type: 'payable' },
  { code: '2106', name: 'Pendapatan Ditangguhkan', type: 'payable' },
  { code: '2112', name: 'PPN Ditangguhkan (skema kas)', type: 'tax_payable' },
  { code: '6106', name: 'Beban Bunga', type: 'expense' },
  { code: '6107', name: 'Beban Selisih Kurs', type: 'expense' },
  { code: '4102', name: 'Pendapatan Selisih Kurs', type: 'revenue' },
]

const ACCOUNT_TYPES: AccountType[] = ['receivable', 'cash', 'revenue', 'tax_payable', 'inventory', 'payable', 'expense']

/**
 * Pastikan empat akun default tenant ada. INSERT … ON CONFLICT DO NOTHING lalu
 * re-select oleh pemanggil resolusi — aman untuk posting konkuren pertama.
 */
export async function ensureDefaultAccounts(tx: Tx, tenantId: string): Promise<void> {
  await tx
    .insert(accounts)
    .values(DEFAULT_ACCOUNTS.map((a) => ({ ...a, tenantId })))
    .onConflictDoNothing({ target: [accounts.tenantId, accounts.code] })
}

type AccountRow = { id: string; code: string; name: string; type: string }

/** Resolusi akun per tipe: akun aktif pertama urut kode; gagal total bila suatu tipe tidak ada yang aktif. */
async function resolveAccounts(tx: Tx, tenantId: string): Promise<Record<AccountType, AccountRow>> {
  await ensureDefaultAccounts(tx, tenantId)
  const rows = await tx
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type })
    .from(accounts)
    .where(and(eq(accounts.tenantId, tenantId), eq(accounts.isActive, true)))
    .orderBy(asc(accounts.code))

  const byType = {} as Record<AccountType, AccountRow>
  for (const type of ACCOUNT_TYPES) {
    const found = rows.find((r) => r.type === type)
    if (!found) throw new JournalPostingError(400, `Akun default untuk tipe ${type} tidak ditemukan/aktif`)
    byType[type] = found
  }
  return byType
}

export interface JournalLineInput {
  accountType?: AccountType
  accountId?: string
  debitCents?: bigint
  creditCents?: bigint
  clientId?: string | null
  taxCodeId?: string | null
  analyticAccountId?: string | null
  description?: string | null
}

/**
 * Resolusi dimensi analitik tunggal dari nama departemen sumber (PR):
 * akun analitik aktif tenant dengan nama sama (trim, case-insensitive);
 * tidak ditemukan / nama kosong → null ("Tanpa analitik" pada laporan).
 */
export async function resolveAnalyticAccountId(tx: Tx, tenantId: string, departmentName: string | null | undefined): Promise<string | null> {
  const target = (departmentName ?? '').trim().toLowerCase()
  if (!target) return null
  const rows = await tx
    .select({ id: analyticAccounts.id, name: analyticAccounts.name })
    .from(analyticAccounts)
    .where(and(eq(analyticAccounts.tenantId, tenantId), eq(analyticAccounts.isActive, true)))
  const found = rows.find((r) => r.name.trim().toLowerCase() === target)
  return found?.id ?? null
}

export interface PostEntryInput {
  entryDate: string // YYYY-MM-DD
  sourceType: string
  sourceId: string
  sourceNumber?: string | null
  memo?: string | null
  reversalOfId?: string | null
  lines: JournalLineInput[]
}

/** Entri non-reversal untuk satu peristiwa sumber, bila sudah pernah diposting. */
export async function findEntryBySource(tx: Tx, tenantId: string, sourceType: string, sourceId: string) {
  const [row] = await tx
    .select()
    .from(journalEntries)
    .where(and(
      eq(journalEntries.tenantId, tenantId),
      eq(journalEntries.sourceType, sourceType),
      eq(journalEntries.sourceId, sourceId),
      isNull(journalEntries.reversalOfId),
    ))
    .limit(1)
  return row ?? null
}

/**
 * Posting satu entri seimbang. Semua nominal dalam cents BigInt; setiap line
 * tepat satu sisi > 0 dan Σ debit = Σ kredit. Nomor JE dari sequence dalam
 * transaksi yang sama sehingga ikut rollback bila posting gagal.
 */
export async function postJournalEntry(tx: Tx, tenantId: string, userId: string, input: PostEntryInput) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.entryDate)) {
    throw new JournalPostingError(400, 'entryDate harus format YYYY-MM-DD')
  }
  if (input.lines.length === 0) throw new JournalPostingError(400, 'Jurnal minimal satu baris')

  let totalDebit = 0n
  let totalCredit = 0n
  for (const line of input.lines) {
    const debit = line.debitCents ?? 0n
    const credit = line.creditCents ?? 0n
    if (debit < 0n || credit < 0n) throw new JournalPostingError(400, 'Nominal jurnal tidak boleh negatif')
    if ((debit > 0n) === (credit > 0n)) throw new JournalPostingError(400, 'Setiap baris jurnal harus tepat satu sisi (debit atau kredit)')
    totalDebit += debit
    totalCredit += credit
  }
  if (totalDebit !== totalCredit || totalDebit === 0n) {
    throw new JournalPostingError(400, 'Jurnal tidak seimbang')
  }

  // Kunci periode (lock date ala Odoo): entri pada/tidak melewati lock ditolak.
  const [tenantRow] = await tx.select({ lockDate: tenants.lockDate }).from(tenants).where(eq(tenants.id, tenantId)).limit(1)
  if (tenantRow?.lockDate && input.entryDate <= String(tenantRow.lockDate).slice(0, 10)) {
    throw new JournalPostingError(400, `Periode terkunci sampai ${String(tenantRow.lockDate).slice(0, 10)} (lock date)`)
  }

  // Hash chain data-inalterability: serialisasi posting per tenant.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${tenantId}))`)

  const resolved = await resolveAccounts(tx, tenantId)
  const entryDateObj = new Date(`${input.entryDate}T00:00:00`)
  const journalNumber = await nextDocumentNumber(tx, tenantId, 'journal', entryDateObj)

  const [prevEntry] = await tx.select({ entryHash: journalEntries.entryHash }).from(journalEntries)
    .where(eq(journalEntries.tenantId, tenantId))
    .orderBy(desc(journalEntries.journalNumber)).limit(1)
  const prevHash = prevEntry?.entryHash ?? 'GENESIS'
  const canonicalLines = input.lines.map((line) => {
    const accountId = line.accountId ?? resolved[line.accountType as AccountType].id
    return `${accountId}:${line.debitCents ?? 0n}:${line.creditCents ?? 0n}:${line.description ?? ''}:${line.clientId ?? ''}:${line.taxCodeId ?? ''}:${line.analyticAccountId ?? ''}`
  }).sort()
  const entryHash = createHash('sha256').update([
    prevHash, tenantId, journalNumber, input.entryDate, input.sourceType, input.sourceId,
    input.memo ?? '', canonicalLines.join(';'),
  ].join('|')).digest('hex')

  const [entry] = await tx
    .insert(journalEntries)
    .values({
      tenantId,
      journalNumber,
      entryDate: input.entryDate,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceNumber: input.sourceNumber ?? null,
      reversalOfId: input.reversalOfId ?? null,
      memo: input.memo ?? null,
      prevHash,
      entryHash,
      createdBy: userId,
    })
    .returning()

  await tx.insert(journalLines).values(
    input.lines.map((line) => ({
      tenantId,
      journalEntryId: entry.id,
      accountId: line.accountId ?? resolved[line.accountType as AccountType].id,
      clientId: line.clientId ?? null,
      taxCodeId: line.taxCodeId ?? null,
      analyticAccountId: line.analyticAccountId ?? null,
      debit: fromCents(line.debitCents ?? 0n),
      credit: fromCents(line.creditCents ?? 0n),
      description: line.description ?? null,
    })),
  )

  return entry
}

/**
 * Reversal penuh sebuah entri: buat entri lawan (debit↔kredit per line persis)
 * lalu tandai entri asal. Mengembalikan null bila entri asal tidak ada
 * (mis. peristiwa sebelum P2) — pemanggil memutuskan melewati posting.
 */
export async function reverseJournalEntry(
  tx: Tx,
  tenantId: string,
  userId: string,
  input: {
    originalEntryId: string
    sourceType: string
    sourceId: string
    sourceNumber?: string | null
    entryDate: string
    memo?: string | null
  },
) {
  const [original] = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.tenantId, tenantId), eq(journalEntries.id, input.originalEntryId)))
    .limit(1)
  if (!original) return null
  if (original.reversedById) throw new JournalPostingError(409, 'Entri jurnal sudah di-reversal')

  const lines = await tx.select().from(journalLines).where(eq(journalLines.journalEntryId, original.id))
  const reversal = await postJournalEntry(tx, tenantId, userId, {
    entryDate: input.entryDate,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    sourceNumber: input.sourceNumber ?? original.sourceNumber,
    memo: input.memo ?? null,
    reversalOfId: original.id,
    lines: lines.map((l) => ({
      accountId: l.accountId,
      debitCents: toCents(l.credit),
      creditCents: toCents(l.debit),
      clientId: l.clientId,
      taxCodeId: l.taxCodeId,
      analyticAccountId: l.analyticAccountId,
      description: l.description,
    })),
  })

  const [claimed] = await tx
    .update(journalEntries)
    .set({ reversedById: reversal.id, updatedAt: new Date() })
    .where(and(eq(journalEntries.tenantId, tenantId), eq(journalEntries.id, original.id), isNull(journalEntries.reversedById)))
    .returning({ id: journalEntries.id })
  if (!claimed) throw new JournalPostingError(409, 'Entri jurnal sudah di-reversal')

  return reversal
}
