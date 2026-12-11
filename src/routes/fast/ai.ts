import { Hono } from 'hono'
import { z } from 'zod'
import { eq, gt, inArray, sql } from 'drizzle-orm'
import { db } from '../../db'
import { aiRuns, tenants, users } from '../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../middleware/auth'
import { requireHubAdmin } from '../../middleware/platform'
import { tenantMiddleware, type TenantVariables } from '../../middleware/tenant'
import { validate, getValidated } from '../../middleware/validate'
import { recordAudit } from '../../lib/audit'
import { encryptSecret, decryptSecret } from '../../lib/crypto'
import { AI_MENTION } from '../../lib/mentions'
import { redactSecrets } from '../../lib/ai/guard'
import { chatCompletion, AiProviderError } from '../../lib/ai/provider'
import { aiAvailability, getAiSettingsRow, monthKeyWib, saveAiSettings, startOfMonthWib, toPublicSettings, type PublicAiSettings } from '../../lib/ai/settings'

type Variables = AuthVariables & TenantVariables

const ai = new Hono<{ Variables: Variables }>()
ai.use('*', authMiddleware)

/**
 * Status AI untuk tenant aktif — dipakai FE untuk memutuskan apakah opsi
 * "@Ranpo AI" ditawarkan. Tidak pernah berisi rahasia.
 */
ai.use('/status', tenantMiddleware)
ai.get('/status', async (c) => {
  const tenant = c.get('tenant')
  if (tenant.tenantId === '*') {
    return c.json({ error: 'Pilih company terlebih dahulu' }, 400)
  }
  const availability = await aiAvailability(tenant.tenantId)
  return c.json({
    configured: Boolean(availability.settings),
    available: availability.available,
    reason: availability.reason,
    model: availability.settings?.model ?? null,
    label: availability.settings?.label ?? null,
    mentionName: AI_MENTION.name,
  })
})

// ---- administrasi (hanya hub-admin) --------------------------------------
ai.use('/admin/*', requireHubAdmin)

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Audit log butuh tenant_id; hub-admin di platform view tidak punya — pakai company aktifnya. */
async function auditTenantId(c: { req: { header: (k: string) => string | undefined }; get: (k: string) => any }): Promise<string | null> {
  const header = c.req.header('X-Tenant-ID')
  if (header && uuidRe.test(header)) return header
  const user = c.get('user')
  const [row] = await db.select({ currentTenantId: users.currentTenantId }).from(users).where(eq(users.id, user.id)).limit(1)
  return row?.currentTenantId ?? null
}

ai.get('/admin/settings', async (c) => {
  const row = await getAiSettingsRow()
  if (!row) return c.json({ settings: null })
  let apiKey: string | null = null
  try {
    apiKey = decryptSecret(row.apiKeyEnc)
  } catch {
    // Kunci tidak bisa dibuka (ENCRYPTION_KEY berganti) — sampaikan lewat hint kosong.
    apiKey = null
  }
  const settings: PublicAiSettings = toPublicSettings(row, apiKey)
  return c.json({ settings: { ...settings, hasApiKey: Boolean(apiKey), keyReadable: Boolean(apiKey) } })
})

const settingsSchema = z.object({
  label: z.string().trim().max(100).default('Default'),
  baseUrl: z.string().trim().url().max(500)
    .refine((value) => {
      try {
        const u = new URL(value)
        return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && !u.search && !u.hash
      } catch {
        return false
      }
    }, 'Base URL harus http(s) tanpa kredensial, query, atau hash'),
  model: z.string().trim().min(1).max(120),
  // Kosong = pertahankan key yang lama.
  apiKey: z.string().trim().min(8).max(500).optional(),
  enabled: z.boolean().default(true),
  monthlyRequestLimitPerTenant: z.number().int().min(0).max(1_000_000).default(0),
})

ai.put('/admin/settings', validate(settingsSchema, 'json'), async (c) => {
  const user = c.get('user')
  const body = getValidated<typeof settingsSchema>(c, 'json')!
  const existing = await getAiSettingsRow()

  const apiKeyEnc = body.apiKey ? encryptSecret(body.apiKey) : existing?.apiKeyEnc
  if (!apiKeyEnc) {
    return c.json({ error: 'API key wajib diisi saat pertama kali' }, 400)
  }

  const baseUrl = body.baseUrl.replace(/\/+$/, '')
  const saved = await saveAiSettings({
    label: body.label || 'Default',
    baseUrl,
    model: body.model,
    enabled: body.enabled,
    monthlyRequestLimitPerTenant: body.monthlyRequestLimitPerTenant,
    apiKeyEnc,
    createdBy: existing?.createdBy ?? user.id,
  })

  const tenantId = await auditTenantId(c)
  if (tenantId) {
    await recordAudit(c, tenantId, {
      action: 'ai.settings.update',
      module: 'ai',
      recordId: saved.id,
      newValues: {
        label: saved.label,
        baseUrl: saved.baseUrl,
        model: saved.model,
        enabled: saved.enabled,
        monthlyRequestLimitPerTenant: saved.monthlyRequestLimitPerTenant,
        apiKeyChanged: Boolean(body.apiKey),
      },
    })
  }

  let currentKey = body.apiKey ?? ''
  if (!currentKey && existing) {
    try {
      currentKey = decryptSecret(existing.apiKeyEnc)
    } catch {
      currentKey = ''
    }
  }
  return c.json({ settings: toPublicSettings(saved, currentKey) })
})

const testSchema = z.object({
  // Opsional: uji nilai form sebelum disimpan.
  baseUrl: z.string().trim().url().max(500).optional(),
  apiKey: z.string().trim().min(8).max(500).optional(),
  model: z.string().trim().min(1).max(120).optional(),
})

// POST /api/ai/admin/test — panggilan kecil ke provider untuk memastikan
// base URL + key + model benar-benar jalan.
ai.post('/admin/test', validate(testSchema, 'json'), async (c) => {
  const body = getValidated<typeof testSchema>(c, 'json')!
  const existing = await getAiSettingsRow()
  let storedKey = ''
  try {
    storedKey = existing ? decryptSecret(existing.apiKeyEnc) : ''
  } catch {
    storedKey = ''
  }
  const baseUrl = (body.baseUrl ?? existing?.baseUrl ?? '').replace(/\/+$/, '')
  const apiKey = body.apiKey ?? storedKey
  const model = body.model ?? existing?.model ?? ''
  if (!baseUrl || !apiKey || !model) {
    return c.json({ ok: false, error: 'Base URL, API key, dan model wajib diisi' }, 400)
  }

  const started = Date.now()
  try {
    const res = await chatCompletion({
      baseUrl,
      apiKey,
      model,
      messages: [{ role: 'user', content: 'Balas dengan satu kata: OK' }],
      maxTokens: 16,
      timeoutMs: 20_000,
    })
    return c.json({ ok: true, model, latencyMs: Date.now() - started, reply: (res.content ?? '').trim().slice(0, 80) })
  } catch (err) {
    const detail = err instanceof AiProviderError ? err.message : 'Tidak bisa terhubung ke provider AI'
    return c.json({ ok: false, error: redactSecrets(detail), latencyMs: Date.now() - started })
  }
})

// GET /api/ai/admin/usage?month=YYYY-MM — pemakaian per tenant (default bulan ini, WIB).
ai.get('/admin/usage', async (c) => {
  const month = c.req.query('month') ?? monthKeyWib()
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return c.json({ error: 'month harus YYYY-MM' }, 400)

  const rows = await db
    .select({
      tenantId: aiRuns.tenantId,
      status: aiRuns.status,
      runs: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${aiRuns.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${aiRuns.outputTokens}), 0)::int`,
    })
    .from(aiRuns)
    .where(gt(aiRuns.createdAt, startOfMonthWib(month)))
    .groupBy(aiRuns.tenantId, aiRuns.status)

  const nameById = new Map<string, string>()
  const tenantIds = [...new Set(rows.map((r) => r.tenantId))]
  if (tenantIds.length > 0) {
    const found = await db.select({ id: tenants.id, name: tenants.name }).from(tenants).where(inArray(tenants.id, tenantIds))
    for (const t of found) nameById.set(t.id, t.name)
  }

  const byTenant = new Map<string, { tenantId: string; name: string; completed: number; failed: number; running: number; inputTokens: number; outputTokens: number }>()
  for (const r of rows) {
    const cur = byTenant.get(r.tenantId) ?? { tenantId: r.tenantId, name: nameById.get(r.tenantId) ?? 'Company', completed: 0, failed: 0, running: 0, inputTokens: 0, outputTokens: 0 }
    cur.name = nameById.get(r.tenantId) ?? cur.name
    if (r.status === 'completed') cur.completed = r.runs
    else if (r.status === 'failed') cur.failed = r.runs
    else cur.running = r.runs
    cur.inputTokens += r.inputTokens
    cur.outputTokens += r.outputTokens
    byTenant.set(r.tenantId, cur)
  }

  return c.json({
    month,
    tenants: [...byTenant.values()].sort((a, b) => b.completed - a.completed || b.failed - a.failed),
    totals: {
      completed: [...byTenant.values()].reduce((s, t) => s + t.completed, 0),
      failed: [...byTenant.values()].reduce((s, t) => s + t.failed, 0),
      inputTokens: [...byTenant.values()].reduce((s, t) => s + t.inputTokens, 0),
      outputTokens: [...byTenant.values()].reduce((s, t) => s + t.outputTokens, 0),
    },
  })
})

export default ai
