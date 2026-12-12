import type { Context } from 'hono'
import { db } from '../db'
import { systemAuditLogs } from '../db/schema'

export interface AuditEntry {
  /** Short verb describing the mutation, e.g. 'role.update', 'user.suspend'. */
  action: string
  /** Module scope, e.g. 'umas', 'tenants', 'compliance'. */
  module: string
  /** Primary key of the affected record, if any. */
  recordId?: string | null
  /** Snapshot before the change. */
  oldValues?: Record<string, unknown> | null
  /** Snapshot after the change. */
  newValues?: Record<string, unknown> | null
}

/**
 * Tulis baris audit tanpa Context Hono — untuk aksi yang berjalan di luar
 * siklus request (mis. balasan AI yang diproses di background).
 */
export async function recordAuditRow(
  tenantId: string,
  userId: string | null,
  entry: AuditEntry,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<void> {
  try {
    await db.insert(systemAuditLogs).values({
      tenantId,
      userId,
      action: entry.action,
      module: entry.module,
      recordId: entry.recordId ?? null,
      ipAddress: meta?.ipAddress ?? null,
      userAgent: meta?.userAgent ?? null,
      oldValues: entry.oldValues ? JSON.stringify(entry.oldValues) : null,
      newValues: entry.newValues ? JSON.stringify(entry.newValues) : null,
    })
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[audit] failed to record entry', entry.action, err)
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * Varian transaksional (Gelombang B): insert audit memakai transaksi pemicu
 * yang sama — mutasi gagal ikut rollback, audit tidak pernah yatim. Error
 * TIDAK ditelan (berbeda dari recordAudit best-effort) agar pemanggil di
 * dalam tx benar-benar abort.
 */
export async function recordAuditTx(
  tx: Tx,
  tenantId: string,
  userId: string | null,
  entry: AuditEntry,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<void> {
  await tx.insert(systemAuditLogs).values({
    tenantId,
    userId,
    action: entry.action,
    module: entry.module,
    recordId: entry.recordId ?? null,
    ipAddress: meta?.ipAddress ?? null,
    userAgent: meta?.userAgent ?? null,
    oldValues: entry.oldValues ? JSON.stringify(entry.oldValues) : null,
    newValues: entry.newValues ? JSON.stringify(entry.newValues) : null,
  })
}

/**
 * Record a sensitive mutation into `system_audit_logs`.
 *
 * Best-effort: audit writes must never break the caller's request. On failure
 * we log to stderr and swallow the error so the underlying mutation still
 * returns successfully. Callers that need strict auditing should write their
 * own transaction instead.
 */
export async function recordAudit(
  c: Context,
  tenantId: string,
  entry: AuditEntry,
): Promise<void> {
  const authUser = c.get('user') as { id?: string } | undefined
  await recordAuditRow(tenantId, authUser?.id ?? null, entry, {
    ipAddress:
      c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null,
    userAgent: c.req.header('user-agent') || null,
  })
}
