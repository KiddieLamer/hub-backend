import { toCents, fromCents } from './money'

/**
 * Parser CSV mutasi bank (T-BANK-2/B5). Bank Indonesia umumnya
 * mengekspor CSV dengan pemisah `;`, desimal koma (1.234,56), tanggal
 * DD/MM/YYYY, dan kolom debit/kredit terpisah. Parser ini menerima
 * varian-varian tersebut plus CSV polos koma/DD-MM-YYYY. Format file
 * nyata pertama (B5) belum diberikan — bentuk sampel di test adalah
 * pola umum bank lokal; pemetaan kolom dapat dioverride pemanggil.
 */

export interface ParsedStatementLine {
  date: string // YYYY-MM-DD
  description: string
  amount: string // skala-2 bertanda
  reference?: string
}

export interface StatementColumnMapping {
  date?: string
  description?: string
  amount?: string
  debit?: string
  credit?: string
  reference?: string
}

export class StatementCsvError extends Error {
  row?: number
  constructor(message: string, row?: number) {
    super(message)
    this.row = row
  }
}

const HEADER_ALIASES = {
  date: ['tanggal', 'date', 'tgl', 'posting date', 'transaction date', 'value date', 'trans date'],
  description: ['keterangan', 'uraian', 'description', 'desc', 'remark', 'transaction description', 'nama', 'counterparty', 'keterangan transaksi'],
  amount: ['jumlah', 'nominal', 'amount', 'mutasi', 'nilai', 'transaction amount', 'amt'],
  debit: ['debit', 'db', 'pengeluaran', 'mutasi debit', 'debit amount'],
  credit: ['kredit', 'credit', 'cr', 'pemasukan', 'mutasi kredit', 'credit amount'],
  reference: ['referensi', 'reference', 'ref', 'no referensi', 'nomor referensi', 'transaction id', 'id', 'ref no'],
} as const

type FieldKey = keyof typeof HEADER_ALIASES

function splitCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++ } else { inQuotes = false }
      } else {
        cur += ch
      }
    } else if (ch === '"' && cur.trim() === '') {
      inQuotes = true
      cur = ''
    } else if (ch === delimiter) {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out.map((c) => c.trim())
}

function detectDelimiter(headerLine: string): string {
  const candidates = [';', ',', '\t']
  let best = ','
  let bestCount = -1
  for (const d of candidates) {
    const count = headerLine.split(d).length - 1
    if (count > bestCount) { best = d; bestCount = count }
  }
  return best
}

function normalizeHeader(h: string): string {
  return h.trim().replace(/^"|"$/g, '').toLowerCase()
}

function parseDateCell(raw: string, hint: string | undefined, row: number): string {
  const v = raw.trim()
  const modes: Array<() => string | null> = []

  const ymdDash = () => {
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v)
    return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null
  }
  const dmy = () => {
    const m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(v)
    return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null
  }
  const compact = () => {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(v)
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null
  }

  if (hint === 'ymd') modes.push(ymdDash)
  else if (hint === 'dmy') modes.push(dmy)
  else if (hint === 'ymd-compact') modes.push(compact)
  else modes.push(ymdDash, dmy, compact)

  for (const fn of modes) {
    const ymd = fn()
    if (!ymd) continue
    const [y, mo, d] = ymd.split('-').map(Number)
    const dt = new Date(Date.UTC(y, mo - 1, d))
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) return ymd
  }
  throw new StatementCsvError(`Tanggal tidak dikenali: "${raw}"`, row)
}

export function parseAmountCell(raw: string): string {
  let v = raw.trim().replace(/^(Rp|IDR|\$)\s*/i, '').replace(/\s+/g, '')
  if (v.startsWith('(') && v.endsWith(')')) v = `-${v.slice(1, -1)}`
  const hasDot = v.includes('.')
  const hasComma = v.includes(',')
  if (hasDot && hasComma) {
    // Gaya Indonesia: 1.234,56
    v = v.replace(/\./g, '').replace(',', '.')
  } else if (hasComma) {
    // 1234,56 atau 1,234 (ribuan gaya EN) — bedakan dari jumlah desimal:
    const parts = v.split(',')
    if (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3 && !v.startsWith('-')) {
      v = v.replace(',', '')
    } else {
      v = v.replace(',', '.')
    }
  }
  if (!/^-?\d+(\.\d{1,2})?$/.test(v)) {
    throw new Error(`Nominal tidak dikenali: "${raw}"`)
  }
  return fromCents(toCents(v))
}

export function parseStatementCsv(
  csvText: string,
  opts?: { mapping?: StatementColumnMapping; dateFormat?: 'auto' | 'ymd' | 'dmy' | 'ymd-compact' },
): ParsedStatementLine[] {
  const text = csvText.replace(/^\uFEFF/, '')
  const rawLines = text.split(/\r\n|\n|\r/).filter((l) => l.trim() !== '')
  if (rawLines.length < 2) {
    throw new StatementCsvError('CSV statement minimal berisi header dan satu baris data')
  }

  const delimiter = detectDelimiter(rawLines[0])
  const headers = splitCsvLine(rawLines[0], delimiter).map(normalizeHeader)

  const resolveColumn = (key: FieldKey): number => {
    const override = opts?.mapping?.[key]
    if (override) {
      const idx = headers.indexOf(normalizeHeader(override))
      if (idx >= 0) return idx
    }
    for (const alias of HEADER_ALIASES[key]) {
      const idx = headers.indexOf(alias)
      if (idx >= 0) return idx
    }
    return -1
  }

  const colDate = resolveColumn('date')
  const colDesc = resolveColumn('description')
  const colAmount = resolveColumn('amount')
  const colDebit = resolveColumn('debit')
  const colCredit = resolveColumn('credit')
  const colRef = resolveColumn('reference')

  if (colDate < 0 || colDesc < 0 || (colAmount < 0 && (colDebit < 0 || colCredit < 0))) {
    throw new StatementCsvError(
      `Header CSV tidak dikenali (kolom ditemukan: ${headers.join(', ')}). ` +
      'Wajib ada kolom tanggal, keterangan, dan jumlah atau debit/kredit.',
    )
  }

  const out: ParsedStatementLine[] = []
  for (let i = 1; i < rawLines.length; i++) {
    const rowNum = i + 1
    const cells = splitCsvLine(rawLines[i], delimiter)
    const dateCell = (cells[colDate] ?? '').trim()
    if (dateCell === '') continue // baris ringkasan/saldo tanpa tanggal dilewati

    if (out.length >= 500) throw new StatementCsvError('Baris statement melebihi batas 500', rowNum)

    const date = parseDateCell(dateCell, opts?.dateFormat === 'auto' ? undefined : opts?.dateFormat, rowNum)

    let amount: string
    try {
      if (colAmount >= 0) {
        amount = parseAmountCell(cells[colAmount] ?? '')
      } else {
        const debitRaw = colDebit >= 0 ? (cells[colDebit] ?? '').trim() : ''
        const creditRaw = colCredit >= 0 ? (cells[colCredit] ?? '').trim() : ''
        const debit = debitRaw === '' ? 0n : toCents(parseAmountCell(debitRaw))
        const credit = creditRaw === '' ? 0n : toCents(parseAmountCell(creditRaw))
        amount = fromCents(credit - debit)
      }
    } catch (e) {
      throw new StatementCsvError(e instanceof Error ? e.message : 'Nominal tidak valid', rowNum)
    }

    const description = (cells[colDesc] ?? '').trim()
    const reference = colRef >= 0 ? (cells[colRef] ?? '').trim() : ''
    out.push({
      date,
      description: description || reference || 'Mutasi bank',
      amount,
      ...(reference ? { reference } : {}),
    })
  }

  if (out.length === 0) throw new StatementCsvError('Tidak ada baris data yang dapat dibaca dari CSV')
  return out
}
