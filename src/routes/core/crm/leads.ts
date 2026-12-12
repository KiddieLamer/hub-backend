import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, asc, desc, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { leads, leadStages, clients, quotations, tenantMembers } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAuditTx } from '../../../lib/audit'
import { nextDocumentNumber } from '../../../lib/document-sequences'

type Variables = AuthVariables & TenantVariables

// Pipeline CRM (T-CRM-2, keputusan C1/C2): model leads terpisah dari
// quotations/clients existing. Stage bawaan per tenant dibuat saat
// pertama dipakai; probabilitas diturunkan dari stage oleh server.
export const leadsRouter = new Hono<{ Variables: Variables }>()
leadsRouter.use('*', authMiddleware)
leadsRouter.use('*', tenantMiddleware)
leadsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
leadsRouter.use('*', requireModuleAccess('crm:read', 'crm:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class LeadError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const DEFAULT_STAGES = [
  { name: 'new', probability: 10, sortOrder: 10, isWon: false, isLost: false },
  { name: 'qualified', probability: 30, sortOrder: 20, isWon: false, isLost: false },
  { name: 'proposal', probability: 60, sortOrder: 30, isWon: false, isLost: false },
  { name: 'negotiation', probability: 80, sortOrder: 40, isWon: false, isLost: false },
  { name: 'won', probability: 100, sortOrder: 50, isWon: true, isLost: false },
  { name: 'lost', probability: 0, sortOrder: 60, isWon: false, isLost: true },
]

async function ensureDefaultStages(tx: Tx, tenantId: string) {
  const existing = await tx.select().from(leadStages)
    .where(eq(leadStages.tenantId, tenantId))
    .orderBy(asc(leadStages.sortOrder))
  if (existing.length > 0) return existing
  const inserted = await tx.insert(leadStages).values(
    DEFAULT_STAGES.map((s) => ({ tenantId, ...s })),
  ).returning()
  return inserted.sort((a, b) => a.sortOrder - b.sortOrder)
}

async function serializeLead(tx: Tx, tenantId: string, lead: typeof leads.$inferSelect) {
  const [stage] = await tx.select().from(leadStages)
    .where(and(eq(leadStages.id, lead.stageId), eq(leadStages.tenantId, tenantId)))
    .limit(1)
  return {
    ...lead,
    stage: stage ?? null,
    stageName: stage?.name ?? null,
  }
}

type LockedLead = typeof leads.$inferSelect

async function lockLead(tx: Tx, tenantId: string, id: string): Promise<LockedLead | null> {
  const rows = await tx.execute(sql`
    select * from leads
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const raw = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!raw) return null
  const [row] = await tx.select().from(leads)
    .where(and(eq(leads.id, id), eq(leads.tenantId, tenantId)))
    .limit(1)
  return row ?? null
}

async function stageById(tx: Tx, tenantId: string, stageId: string) {
  const [stage] = await tx.select().from(leadStages)
    .where(and(eq(leadStages.id, stageId), eq(leadStages.tenantId, tenantId)))
    .limit(1)
  return stage ?? null
}

async function assertOwner(tx: Tx, tenantId: string, ownerId: string, authUserId: string) {
  if (ownerId === authUserId) return
  const member = await tx.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, ownerId)),
    columns: { userId: true },
  })
  if (!member) throw new LeadError(404, 'Owner not found in this tenant')
}

leadsRouter.get('/stages', async (c) => {
  const tenant = c.get('tenant')
  const stages = await db.transaction(async (tx) => ensureDefaultStages(tx, tenant.tenantId))
  return c.json({ stages })
})

leadsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const type = c.req.query('type')
  const stageId = c.req.query('stageId')
  const ownerId = c.req.query('ownerId')

  const rows = await db.transaction(async (tx) => {
    await ensureDefaultStages(tx, tenant.tenantId)
    const conditions = [eq(leads.tenantId, tenant.tenantId), isNull(leads.deletedAt)]
    if (type) conditions.push(eq(leads.type, type))
    if (stageId) conditions.push(eq(leads.stageId, stageId))
    if (ownerId) conditions.push(eq(leads.ownerId, ownerId))
    const found = await tx.select().from(leads)
      .where(and(...conditions))
      .orderBy(desc(leads.createdAt))
      .limit(200)
    const stageRows = await tx.select().from(leadStages)
      .where(eq(leadStages.tenantId, tenant.tenantId))
    const stageByIdMap = new Map(stageRows.map((s) => [s.id, s]))
    return found.map((lead) => {
      const stage = stageByIdMap.get(lead.stageId) ?? null
      return { ...lead, stage, stageName: stage?.name ?? null }
    })
  })
  return c.json({ leads: rows, total: rows.length })
})

const moneyString = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Nominal harus desimal skala-2')

const createLeadSchema = z.object({
  title: z.string().trim().min(1).max(255),
  type: z.enum(['lead', 'opportunity']).default('lead'),
  stageId: z.string().uuid().optional(),
  probability: z.number().int().min(0).max(100).optional(),
  expectedRevenue: moneyString.optional(),
  expectedCloseDate: z.string().optional(),
  ownerId: z.string().uuid().optional(),
  clientId: z.string().uuid().nullable().optional(),
  source: z.string().max(100).optional(),
  description: z.string().max(5000).optional(),
})

leadsRouter.post('/', validate(createLeadSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createLeadSchema>(c, 'json')!

  try {
    const created = await db.transaction(async (tx) => {
      const stages = await ensureDefaultStages(tx, tenant.tenantId)
      const stage = body.stageId
        ? await stageById(tx, tenant.tenantId, body.stageId)
        : stages[0]
      if (!stage) throw new LeadError(404, 'Lead stage not found in this tenant')

      const ownerId = body.ownerId ?? authUser.id
      await assertOwner(tx, tenant.tenantId, ownerId, authUser.id)

      if (body.clientId) {
        const client = await tx.query.clients.findFirst({
          where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
          columns: { id: true },
        })
        if (!client) throw new LeadError(404, 'Client not found in this tenant')
      }

      const [row] = await tx.insert(leads).values({
        tenantId: tenant.tenantId,
        type: body.type,
        title: body.title,
        stageId: stage.id,
        probability: body.probability ?? stage.probability,
        expectedRevenue: body.expectedRevenue ?? null,
        expectedCloseDate: body.expectedCloseDate ?? null,
        clientId: body.clientId ?? null,
        ownerId,
        source: body.source ?? null,
        description: body.description ?? null,
      }).returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'lead.create', module: 'crm', recordId: row.id,
        newValues: { type: row.type, title: row.title, stageId: stage.id, probability: row.probability, ownerId },
      }, auditMeta(c))
      return row
    })
    const serialized = await db.transaction(async (tx) => serializeLead(tx, tenant.tenantId, created))
    return c.json({ lead: serialized }, 201)
  } catch (e) {
    if (e instanceof LeadError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

leadsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const [row] = await db.select().from(leads)
    .where(and(eq(leads.id, id), eq(leads.tenantId, tenant.tenantId), isNull(leads.deletedAt)))
    .limit(1)
  if (!row) return c.json({ error: 'Lead not found' }, 404)
  const serialized = await db.transaction(async (tx) => serializeLead(tx, tenant.tenantId, row))
  return c.json({ lead: serialized })
})

const updateLeadSchema = z.object({
  title: z.string().trim().min(1).max(255).optional(),
  stageId: z.string().uuid().optional(),
  probability: z.number().int().min(0).max(100).optional(),
  expectedRevenue: moneyString.nullable().optional(),
  expectedCloseDate: z.string().nullable().optional(),
  ownerId: z.string().uuid().optional(),
  source: z.string().max(100).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  lostReason: z.string().max(1000).nullable().optional(),
})

leadsRouter.patch('/:id', validate(updateLeadSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof updateLeadSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      await ensureDefaultStages(tx, tenant.tenantId)
      const lead = await lockLead(tx, tenant.tenantId, id)
      if (!lead) throw new LeadError(404, 'Lead not found')

      const currentStage = await stageById(tx, tenant.tenantId, lead.stageId)
      if (currentStage?.isWon || currentStage?.isLost) {
        throw new LeadError(409, `Lead berstatus ${currentStage.name} tidak dapat diubah`)
      }

      let nextStage = currentStage
      if (body.stageId && body.stageId !== lead.stageId) {
        const resolved = await stageById(tx, tenant.tenantId, body.stageId)
        if (!resolved) throw new LeadError(404, 'Lead stage not found in this tenant')
        nextStage = resolved
        if (resolved.isLost && !body.lostReason && !lead.lostReason) {
          throw new LeadError(400, 'Alasan lost wajib diisi')
        }
      }

      if (body.ownerId) await assertOwner(tx, tenant.tenantId, body.ownerId, authUser.id)

      const patch: Partial<typeof leads.$inferInsert> = { updatedAt: new Date() }
      if (body.title !== undefined) patch.title = body.title
      if (body.stageId !== undefined) patch.stageId = body.stageId
      if (body.stageId !== undefined && body.stageId !== lead.stageId) {
        patch.probability = body.probability ?? nextStage?.probability ?? lead.probability
      } else if (body.probability !== undefined) {
        patch.probability = body.probability
      }
      if (body.expectedRevenue !== undefined) patch.expectedRevenue = body.expectedRevenue
      if (body.expectedCloseDate !== undefined) patch.expectedCloseDate = body.expectedCloseDate
      if (body.ownerId !== undefined) patch.ownerId = body.ownerId
      if (body.source !== undefined) patch.source = body.source
      if (body.description !== undefined) patch.description = body.description
      if (body.lostReason !== undefined) patch.lostReason = body.lostReason

      const [row] = await tx.update(leads).set(patch)
        .where(eq(leads.id, id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'lead.update', module: 'crm', recordId: id,
        oldValues: { stageId: lead.stageId, probability: lead.probability },
        newValues: { stageId: row.stageId, probability: row.probability },
      }, auditMeta(c))
      return row
    })
    const serialized = await db.transaction(async (tx) => serializeLead(tx, tenant.tenantId, updated))
    return c.json({ lead: serialized })
  } catch (e) {
    if (e instanceof LeadError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

leadsRouter.post('/:id/convert-to-opportunity', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const lead = await lockLead(tx, tenant.tenantId, id)
      if (!lead) throw new LeadError(404, 'Lead not found')
      if (lead.type === 'opportunity') throw new LeadError(409, 'Lead sudah menjadi opportunity')
      const [row] = await tx.update(leads)
        .set({ type: 'opportunity', updatedAt: new Date() })
        .where(eq(leads.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'lead.convert_opportunity', module: 'crm', recordId: id,
        oldValues: { type: lead.type }, newValues: { type: 'opportunity' },
      }, auditMeta(c))
      return row
    })
    const serialized = await db.transaction(async (tx) => serializeLead(tx, tenant.tenantId, updated))
    return c.json({ lead: serialized })
  } catch (e) {
    if (e instanceof LeadError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const convertClientSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  type: z.enum(['corporate', 'individual']).default('corporate'),
})

leadsRouter.post('/:id/convert-to-client', validate(convertClientSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof convertClientSchema>(c, 'json')!

  try {
    const result = await db.transaction(async (tx) => {
      await ensureDefaultStages(tx, tenant.tenantId)
      const lead = await lockLead(tx, tenant.tenantId, id)
      if (!lead) throw new LeadError(404, 'Lead not found')
      if (lead.clientId) throw new LeadError(409, 'Lead sudah terkonversi ke client')
      const stage = await stageById(tx, tenant.tenantId, lead.stageId)
      if (stage?.isLost) throw new LeadError(409, 'Lead dengan status lost tidak dapat dikonversi')

      const [client] = await tx.insert(clients).values({
        tenantId: tenant.tenantId,
        name: body.name ?? lead.title,
        type: body.type,
      }).returning()

      const [row] = await tx.update(leads)
        .set({ clientId: client.id, updatedAt: new Date() })
        .where(eq(leads.id, id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'lead.convert_client', module: 'crm', recordId: id,
        oldValues: { clientId: lead.clientId },
        newValues: { clientId: client.id, clientName: client.name },
      }, auditMeta(c))
      return { lead: row, client }
    })
    const serialized = await db.transaction(async (tx) => serializeLead(tx, tenant.tenantId, result.lead))
    return c.json({ lead: serialized, client: result.client }, 201)
  } catch (e) {
    if (e instanceof LeadError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

leadsRouter.post('/:id/convert-to-quotation', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const result = await db.transaction(async (tx) => {
      await ensureDefaultStages(tx, tenant.tenantId)
      const lead = await lockLead(tx, tenant.tenantId, id)
      if (!lead) throw new LeadError(404, 'Lead not found')
      if (lead.quotationId) throw new LeadError(409, 'Lead sudah terkonversi ke quotation')
      if (!lead.clientId) throw new LeadError(400, 'Lead belum memiliki client — konversi ke client dulu')
      const stage = await stageById(tx, tenant.tenantId, lead.stageId)
      if (stage?.isLost) throw new LeadError(409, 'Lead dengan status lost tidak dapat dikonversi')

      const pad = (n: number) => String(n).padStart(2, '0')
      const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      const now = new Date()
      const quotationNumber = await nextDocumentNumber(tx, tenant.tenantId, 'quotation', now)
      const [quotation] = await tx.insert(quotations).values({
        tenantId: tenant.tenantId,
        quotationNumber,
        clientId: lead.clientId,
        createdBy: authUser.id,
        title: lead.title,
        issueDate: ymd(now),
        validUntil: ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 30)),
        subtotal: '0.00',
        discountAmount: '0.00',
        taxAmount: '0.00',
        grandTotal: '0.00',
        status: 'draft',
      }).returning()

      const [row] = await tx.update(leads)
        .set({ quotationId: quotation.id, updatedAt: new Date() })
        .where(eq(leads.id, id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'lead.convert_quotation', module: 'crm', recordId: id,
        oldValues: { quotationId: lead.quotationId },
        newValues: { quotationId: quotation.id, quotationNumber },
      }, auditMeta(c))
      return { lead: row, quotation }
    })
    const serialized = await db.transaction(async (tx) => serializeLead(tx, tenant.tenantId, result.lead))
    return c.json({ lead: serialized, quotation: result.quotation }, 201)
  } catch (e) {
    if (e instanceof LeadError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

export default leadsRouter
