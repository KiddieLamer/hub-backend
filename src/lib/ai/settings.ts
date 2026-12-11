import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { db } from '../../db'
import { aiSettings, aiRuns, type AiSettings } from '../../db/schema'
import { decryptSecret as decrypt } from '../crypto'

/** Konfigurasi AI yang aman dikirim ke client — tidak pernah berisi API key. */
export type PublicAiSettings = {
  id: string
  label: string
  baseUrl: string
  model: string
  enabled: boolean
  monthlyRequestLimitPerTenant: number
  hasApiKey: boolean
  apiKeyHint: string
}

/** Satu baris konfigurasi platform (key dipakai semua tenant). */
export async function getAiSettingsRow(): Promise<AiSettings | null> {
  const rows = await db.select().from(aiSettings).orderBy(asc(aiSettings.createdAt)).limit(1)
  return rows[0] ?? null
}

export async function saveAiSettings(input: {
  label: string
  baseUrl: string
  model: string
  enabled: boolean
  monthlyRequestLimitPerTenant: number
  apiKeyEnc: string
  createdBy: string | null
}): Promise<AiSettings> {
  const existing = await getAiSettingsRow()
  if (existing) {
    const [updated] = await db
      .update(aiSettings)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(aiSettings.id, existing.id))
      .returning()
    return updated
  }
  const [created] = await db.insert(aiSettings).values(input).returning()
  return created
}

export function toPublicSettings(
  row: AiSettings,
  apiKey: string | null,
): PublicAiSettings {
  return {
    id: row.id,
    label: row.label,
    baseUrl: row.baseUrl,
    model: row.model,
    enabled: row.enabled,
    monthlyRequestLimitPerTenant: row.monthlyRequestLimitPerTenant,
    hasApiKey: Boolean(apiKey),
    apiKeyHint: apiKey ? `••••${apiKey.slice(-4)}` : '',
  }
}

/** Kunci periode kuota: bulan kalender WIB (UTC+7), format YYYY-MM. */
export function monthKeyWib(date = new Date()): string {
  const wib = new Date(date.getTime() + 7 * 3600_000)
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, '0')}`
}

export function startOfMonthWib(monthKey: string): Date {
  const [y, m] = monthKey.split('-').map(Number)
  // 00:00 WIB = 17:00 UTC hari sebelumnya
  return new Date(Date.UTC(y, m - 1, 1) - 7 * 3600_000)
}

/** Jumlah permintaan AI yang SELESAI pada suatu bulan — run gagal/dimatikan tidak memakan kuota. */
export async function countRuns(tenantId: string, monthKey = monthKeyWib()): Promise<number> {
  const [{ value }] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(aiRuns)
    .where(and(
      eq(aiRuns.tenantId, tenantId),
      eq(aiRuns.status, 'completed'),
      gt(aiRuns.createdAt, startOfMonthWib(monthKey)),
    ))
  return value ?? 0
}

/**
 * Apakah tenant boleh memakai AI sekarang. `reason` dipakai sebagai pesan
 * ke user kalau tidak — AI tidak pernah gagal diam-diam.
 */
export async function aiAvailability(tenantId: string): Promise<{
  settings: PublicAiSettings | null
  available: boolean
  reason: string | null
}> {
  const row = await getAiSettingsRow()
  if (!row) {
    return { settings: null, available: false, reason: 'AI belum dikonfigurasi. Minta hub-admin mengatur provider AI di Settings → AI.' }
  }
  let apiKey: string | null = null
  try {
    apiKey = decrypt(row.apiKeyEnc)
  } catch {
    return { settings: toPublicSettings(row, null), available: false, reason: 'Kunci AI tersimpan tidak bisa dibaca. Minta hub-admin mengisi ulang API key di Settings → AI.' }
  }
  const settings = toPublicSettings(row, apiKey)
  if (!row.enabled) {
    return { settings, available: false, reason: 'AI sedang dimatikan oleh hub-admin.' }
  }
  if (row.monthlyRequestLimitPerTenant > 0) {
    const used = await countRuns(tenantId)
    if (used >= row.monthlyRequestLimitPerTenant) {
      return { settings, available: false, reason: `Kuota AI bulan ini untuk company ini sudah habis (${used}/${row.monthlyRequestLimitPerTenant} permintaan).` }
    }
  }
  return { settings, available: true, reason: null }
}
