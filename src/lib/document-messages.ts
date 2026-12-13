import { documentMessages, type MessageTracking } from '../db/schema/document-messages'

/**
 * Helper tulis pesan chatter. Executor menerima transaksi DB maupun
 * client db langsung (pola sama seperti helper lain di codebase).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Exec = any

export async function insertDocumentMessage(
  exec: Exec,
  input: {
    tenantId: string
    recordType: string
    recordId: string
    authorId: string
    kind: 'message' | 'note' | 'system'
    body: string
    tracking?: MessageTracking | null
  },
) {
  const [row] = await exec.insert(documentMessages).values({
    tenantId: input.tenantId,
    recordType: input.recordType,
    recordId: input.recordId,
    authorId: input.authorId,
    kind: input.kind,
    body: input.body,
    tracking: input.tracking ?? null,
  }).returning()
  return row
}

const QUOTATION_STATUS_LABEL: Record<string, string> = {
  draft: 'Quotation',
  pending_approval: 'Pending Approval',
  sent: 'Quotation Sent',
  accepted: 'Accepted',
  confirmed: 'Sales Order',
  locked: 'Sales Order',
  declined: 'Cancelled',
  expired: 'Expired',
  converted_to_invoice: 'Invoiced',
}

export function quotationStatusLabel(status: string): string {
  return QUOTATION_STATUS_LABEL[status] ?? status
}

/** Pesan sistem tracking perubahan status quotation (gaya Odoo chatter). */
export async function recordQuotationStatusMessage(
  exec: Exec,
  input: { tenantId: string; quotationId: string; authorId: string; oldStatus: string; newStatus: string },
) {
  const newLabel = quotationStatusLabel(input.newStatus)
  const body = input.newStatus === 'confirmed'
    ? 'Quotation confirmed'
    : input.newStatus === 'converted_to_invoice'
      ? 'Quotation converted to invoice'
      : `Status changed to ${newLabel}`
  return insertDocumentMessage(exec, {
    tenantId: input.tenantId,
    recordType: 'quotation',
    recordId: input.quotationId,
    authorId: input.authorId,
    kind: 'system',
    body,
    tracking: {
      field: 'Status',
      old: quotationStatusLabel(input.oldStatus),
      new: newLabel,
    },
  })
}
