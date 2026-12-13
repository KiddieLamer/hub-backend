import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, asc, inArray, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { quotations, users, tenantMembers, documentMessages, documentFollowers, documentActivities } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAuditTx } from '../../../lib/audit'
import { insertDocumentMessage } from '../../../lib/document-messages'

type Variables = AuthVariables & TenantVariables

// Chatter dokumen (padanan Odoo Discuss): messages (message/note/
// system+tracking), followers, dan activities terjadwal menempel
// pada (record_type, record_id). Saat ini record_type: quotation.
export const documentMessagesRouter = new Hono<{ Variables: Variables }>()
documentMessagesRouter.use('*', authMiddleware)
documentMessagesRouter.use('*', tenantMiddleware)
documentMessagesRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
documentMessagesRouter.use('*', requireModuleAccess('crm:read', 'crm:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const SUPPORTED_RECORD_TYPES = ['quotation'] as const

class ChatterError extends Error {
  status: 400 | 404
  constructor(status: 400 | 404, message: string) { super(message); this.status = status }
}

async function assertRecord(tx: Tx, tenantId: string, recordType: string, recordId: string) {
  if (!(SUPPORTED_RECORD_TYPES as readonly string[]).includes(recordType)) {
    throw new ChatterError(400, `Tipe dokumen tidak didukung: ${recordType}`)
  }
  if (recordType === 'quotation') {
    const [row] = await tx.select({ id: quotations.id }).from(quotations)
      .where(and(eq(quotations.id, recordId), eq(quotations.tenantId, tenantId)))
      .limit(1)
    if (!row) throw new ChatterError(404, 'Quotation not found')
  }
}

async function userNames(tx: Tx, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return new Map()
  const rows = await tx.select({ id: users.id, fullName: users.fullName, email: users.email }).from(users)
    .where(inArray(users.id, unique))
  const all = new Map(rows.map((u) => [u.id, u.fullName ?? u.email ?? u.id]))
  return new Map(unique.map((id) => [id, all.get(id) ?? id]))
}

function serializeMessage(msg: any, names: Map<string, string>) {
  return {
    ...msg,
    authorName: names.get(msg.authorId) ?? msg.authorId,
  }
}

// Daftar aktivitas lintas dokumen (view Activity ala Odoo): join ke
// judul/nomor quotation agar tabel bisa membuka dokumen sumber.
documentMessagesRouter.get('/activities', async (c) => {
  const tenant = c.get('tenant')
  const recordType = c.req.query('recordType') ?? 'quotation'
  const onlyOpen = c.req.query('onlyOpen') !== 'false'
  if (!(SUPPORTED_RECORD_TYPES as readonly string[]).includes(recordType)) {
    return c.json({ error: `Tipe dokumen tidak didukung: ${recordType}` }, 400)
  }

  const out = await db.transaction(async (tx) => {
    const rows = await tx.select({
      id: documentActivities.id,
      recordId: documentActivities.recordId,
      authorId: documentActivities.authorId,
      assigneeId: documentActivities.assigneeId,
      summary: documentActivities.summary,
      dueDate: documentActivities.dueDate,
      doneAt: documentActivities.doneAt,
      createdAt: documentActivities.createdAt,
      quotationNumber: quotations.quotationNumber,
      quotationTitle: quotations.title,
    })
      .from(documentActivities)
      .leftJoin(quotations, and(
        eq(quotations.id, documentActivities.recordId),
        eq(quotations.tenantId, tenant.tenantId),
      ))
      .where(and(
        eq(documentActivities.tenantId, tenant.tenantId),
        eq(documentActivities.recordType, recordType),
        onlyOpen ? sql`${documentActivities.doneAt} is null` : sql`true`,
      ))
      .orderBy(asc(documentActivities.dueDate))

    const names = await userNames(tx, [
      ...rows.map((r) => r.authorId),
      ...rows.map((r) => r.assigneeId ?? '').filter(Boolean),
    ])
    return rows.map((r) => ({
      ...r,
      authorName: names.get(r.authorId) ?? r.authorId,
      assigneeName: r.assigneeId ? (names.get(r.assigneeId) ?? r.assigneeId) : null,
    }))
  })
  return c.json({ activities: out, total: out.length })
})

documentMessagesRouter.get('/:recordType/:recordId/messages', async (c) => {
  const tenant = c.get('tenant')
  const { recordType, recordId } = c.req.param()
  const search = (c.req.query('search') ?? '').trim().toLowerCase()

  try {
    const out = await db.transaction(async (tx) => {
      await assertRecord(tx, tenant.tenantId, recordType, recordId)
      const rows = await tx.select().from(documentMessages)
        .where(and(
          eq(documentMessages.tenantId, tenant.tenantId),
          eq(documentMessages.recordType, recordType),
          eq(documentMessages.recordId, recordId),
        ))
        .orderBy(asc(documentMessages.createdAt))
      const names = await userNames(tx, rows.map((r) => r.authorId))
      return rows
        .filter((r) => !search || r.body.toLowerCase().includes(search))
        .map((r) => serializeMessage(r, names))
    })
    return c.json({ messages: out, total: out.length })
  } catch (e) {
    if (e instanceof ChatterError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const createMessageSchema = z.object({
  kind: z.enum(['message', 'note']),
  body: z.string().trim().min(1).max(5000),
})

documentMessagesRouter.post('/:recordType/:recordId/messages', validate(createMessageSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { recordType, recordId } = c.req.param()
  const body = getValidated<typeof createMessageSchema>(c, 'json')!

  try {
    const created = await db.transaction(async (tx) => {
      await assertRecord(tx, tenant.tenantId, recordType, recordId)
      const row = await insertDocumentMessage(tx, {
        tenantId: tenant.tenantId,
        recordType,
        recordId,
        authorId: authUser.id,
        kind: body.kind,
        body: body.body,
      })
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'document.message', module: 'crm', recordId: row.id,
        newValues: { recordType, recordId, kind: body.kind },
      }, auditMeta(c))
      const names = await userNames(tx, [row.authorId])
      return serializeMessage(row, names)
    })
    return c.json({ message: created }, 201)
  } catch (e) {
    if (e instanceof ChatterError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

documentMessagesRouter.get('/:recordType/:recordId/followers', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { recordType, recordId } = c.req.param()

  try {
    const out = await db.transaction(async (tx) => {
      await assertRecord(tx, tenant.tenantId, recordType, recordId)
      const rows = await tx.select().from(documentFollowers)
        .where(and(
          eq(documentFollowers.tenantId, tenant.tenantId),
          eq(documentFollowers.recordType, recordType),
          eq(documentFollowers.recordId, recordId),
        ))
        .orderBy(asc(documentFollowers.createdAt))
      const names = await userNames(tx, rows.map((r) => r.userId))
      return {
        followers: rows.map((r) => ({ userId: r.userId, name: names.get(r.userId) ?? r.userId })),
        following: rows.some((r) => r.userId === authUser.id),
      }
    })
    return c.json(out)
  } catch (e) {
    if (e instanceof ChatterError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const followSchema = z.object({ following: z.boolean() })

documentMessagesRouter.post('/:recordType/:recordId/follow', validate(followSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { recordType, recordId } = c.req.param()
  const body = getValidated<typeof followSchema>(c, 'json')!

  try {
    const out = await db.transaction(async (tx) => {
      await assertRecord(tx, tenant.tenantId, recordType, recordId)
      if (body.following) {
        await tx.insert(documentFollowers).values({
          tenantId: tenant.tenantId,
          recordType,
          recordId,
          userId: authUser.id,
        }).onConflictDoNothing()
      } else {
        await tx.delete(documentFollowers).where(and(
          eq(documentFollowers.tenantId, tenant.tenantId),
          eq(documentFollowers.recordType, recordType),
          eq(documentFollowers.recordId, recordId),
          eq(documentFollowers.userId, authUser.id),
        ))
      }
      const rows = await tx.select().from(documentFollowers)
        .where(and(
          eq(documentFollowers.tenantId, tenant.tenantId),
          eq(documentFollowers.recordType, recordType),
          eq(documentFollowers.recordId, recordId),
        ))
      return { following: body.following, followerCount: rows.length }
    })
    return c.json(out)
  } catch (e) {
    if (e instanceof ChatterError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

documentMessagesRouter.get('/:recordType/:recordId/activities', async (c) => {
  const tenant = c.get('tenant')
  const { recordType, recordId } = c.req.param()

  try {
    const out = await db.transaction(async (tx) => {
      await assertRecord(tx, tenant.tenantId, recordType, recordId)
      const rows = await tx.select().from(documentActivities)
        .where(and(
          eq(documentActivities.tenantId, tenant.tenantId),
          eq(documentActivities.recordType, recordType),
          eq(documentActivities.recordId, recordId),
        ))
        .orderBy(asc(documentActivities.createdAt))
      const names = await userNames(tx, [
        ...rows.map((r) => r.authorId),
        ...rows.map((r) => r.assigneeId ?? '').filter(Boolean),
      ])
      return rows.map((r) => ({
        ...r,
        authorName: names.get(r.authorId) ?? r.authorId,
        assigneeName: r.assigneeId ? (names.get(r.assigneeId) ?? r.assigneeId) : null,
      }))
    })
    return c.json({ activities: out, total: out.length })
  } catch (e) {
    if (e instanceof ChatterError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const createActivitySchema = z.object({
  summary: z.string().trim().min(1).max(500),
  dueDate: z.string().optional(),
  assigneeId: z.string().uuid().nullable().optional(),
})

documentMessagesRouter.post('/:recordType/:recordId/activities', validate(createActivitySchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { recordType, recordId } = c.req.param()
  const body = getValidated<typeof createActivitySchema>(c, 'json')!

  try {
    const created = await db.transaction(async (tx) => {
      await assertRecord(tx, tenant.tenantId, recordType, recordId)
      if (body.assigneeId && body.assigneeId !== authUser.id) {
        const member = await tx.query.tenantMembers.findFirst({
          where: and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, body.assigneeId)),
          columns: { userId: true },
        })
        if (!member) throw new ChatterError(404, 'Assignee not found in this tenant')
      }
      const [row] = await tx.insert(documentActivities).values({
        tenantId: tenant.tenantId,
        recordType,
        recordId,
        authorId: authUser.id,
        assigneeId: body.assigneeId ?? authUser.id,
        summary: body.summary,
        dueDate: body.dueDate ?? null,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'document.activity_create', module: 'crm', recordId: row.id,
        newValues: { recordType, recordId, summary: body.summary, dueDate: body.dueDate ?? null },
      }, auditMeta(c))
      return row
    })
    return c.json({ activity: created }, 201)
  } catch (e) {
    if (e instanceof ChatterError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

documentMessagesRouter.post('/:recordType/:recordId/activities/:activityId/complete', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { recordType, recordId, activityId } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      await assertRecord(tx, tenant.tenantId, recordType, recordId)
      const [activity] = await tx.select().from(documentActivities)
        .where(and(
          eq(documentActivities.id, activityId),
          eq(documentActivities.tenantId, tenant.tenantId),
          eq(documentActivities.recordType, recordType),
          eq(documentActivities.recordId, recordId),
        ))
        .limit(1)
      if (!activity) throw new ChatterError(404, 'Activity not found')
      if (activity.doneAt) return activity

      const [row] = await tx.update(documentActivities)
        .set({ doneAt: new Date() })
        .where(eq(documentActivities.id, activityId))
        .returning()

      await insertDocumentMessage(tx, {
        tenantId: tenant.tenantId,
        recordType,
        recordId,
        authorId: authUser.id,
        kind: 'system',
        body: `Activity completed: ${activity.summary}`,
      })

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'document.activity_complete', module: 'crm', recordId: activityId,
        newValues: { recordType, recordId, summary: activity.summary },
      }, auditMeta(c))
      return row
    })
    return c.json({ activity: updated })
  } catch (e) {
    if (e instanceof ChatterError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

export default documentMessagesRouter
