/**
 * Backfill hash chain jurnal yang sudah ada (data inalterability).
 * Menghitung prev_hash/entry_hash per tenant berurutan nomor jurnal.
 * Aman dijalankan ulang: hanya mengisi baris yang entry_hash-nya null.
 */
import { createHash } from 'node:crypto'
import { asc, eq, isNull } from 'drizzle-orm'
import { db } from '../src/db'
import { journalEntries, journalLines } from '../src/db/schema'
import { toCents } from '../src/lib/money'

async function main() {
  const tenants = await db.select({ tenantId: journalEntries.tenantId }).from(journalEntries)
  const tenantIds = [...new Set(tenants.map((t) => t.tenantId))]
  let total = 0
  for (const tenantId of tenantIds) {
    const entries = await db.select().from(journalEntries)
      .where(eq(journalEntries.tenantId, tenantId))
      .orderBy(asc(journalEntries.journalNumber))
    let prevHash = 'GENESIS'
    for (const entry of entries) {
      if (entry.entryHash) {
        prevHash = entry.entryHash
        continue
      }
      const lines = await db.select().from(journalLines).where(eq(journalLines.journalEntryId, entry.id))
      const canonical = lines.map((l) =>
        `${l.accountId}:${toCents(String(l.debit))}:${toCents(String(l.credit))}:${l.description ?? ''}:${l.clientId ?? ''}:${l.taxCodeId ?? ''}:${l.analyticAccountId ?? ''}`,
      ).sort()
      const entryHash = createHash('sha256').update([
        prevHash, tenantId, entry.journalNumber, String(entry.entryDate).slice(0, 10), entry.sourceType, entry.sourceId,
        entry.memo ?? '', canonical.join(';'),
      ].join('|')).digest('hex')
      await db.update(journalEntries)
        .set({ prevHash, entryHash })
        .where(eq(journalEntries.id, entry.id))
      prevHash = entryHash
      total++
    }
  }
  console.log(`backfilled ${total} journal entries across ${tenantIds.length} tenants`)
  process.exit(0)
}

main().catch((err) => { console.error(err); process.exit(1) })
void isNull
