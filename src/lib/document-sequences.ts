import { sql } from 'drizzle-orm'
import { db } from '../db'
import { documentSequences } from '../db/schema'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type DocType = 'invoice' | 'quotation' | 'payment' | 'journal' | 'purchase_request' | 'purchase_order' | 'goods_receipt' | 'pos_sale' | 'partner_contract' | 'pos_session' | 'stock_picking' | 'bank_statement' | 'rfq' | 'vendor_bill' | 'vendor_bill_payment' | 'credit_note' | 'tax_payment' | 'down_payment'

const PREFIX: Record<DocType, string> = {
  invoice: 'INV',
  quotation: 'QUO',
  payment: 'PAY',
  journal: 'JE',
  purchase_request: 'PR',
  purchase_order: 'PO',
  goods_receipt: 'GR',
  pos_sale: 'POS',
  partner_contract: 'CTR',
  pos_session: 'SES',
  stock_picking: 'PICK',
  bank_statement: 'BST',
  rfq: 'RFQ',
  vendor_bill: 'BILL',
  vendor_bill_payment: 'BPAY',
  credit_note: 'CN',
  tax_payment: 'TAX',
  down_payment: 'DP',
}

export function currentPeriod(date: Date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

/**
 * Alokasikan nomor dokumen berikutnya untuk tenant pada periode berjalan.
 * WAJIB dipanggil di dalam transaksi pembuatan dokumen (increment sequence
 * ikut rollback bila transaksi gagal). Format: PREFIX-YYYY-MM-NNN.
 */
export async function nextDocumentNumber(
  tx: Tx,
  tenantId: string,
  docType: DocType,
  date: Date = new Date(),
): Promise<string> {
  const period = currentPeriod(date)
  const [row] = await tx
    .insert(documentSequences)
    .values({ tenantId, docType, period, lastNumber: 1 })
    .onConflictDoUpdate({
      target: [documentSequences.tenantId, documentSequences.docType, documentSequences.period],
      set: {
        lastNumber: sql`${documentSequences.lastNumber} + 1`,
        updatedAt: new Date(),
      },
    })
    .returning({ lastNumber: documentSequences.lastNumber })

  return `${PREFIX[docType]}-${period}-${String(row.lastNumber).padStart(3, '0')}`
}
