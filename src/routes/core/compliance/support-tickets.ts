import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, SQL, ilike, count, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { supportTickets, tenantMembers, clients } from '../../../db/schema'
import { recordAuditTx } from '../../../lib/audit'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { requireModuleAccess } from '../../../middleware/rbac'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const supportTicketsRouter = new Hono<{ Variables: Variables }>()
supportTicketsRouter.use('*', authMiddleware)
supportTicketsRouter.use('*', tenantMiddleware)
supportTicketsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class TicketError extends Error {
  status: 404 | 409
  constructor(status: 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

async function assertMember(tx: Tx, tenantId: string, userId: string) {
  const m = await tx.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId)),
    columns: { userId: true },
  })
  if (!m) throw new TicketError(404, 'User not found in this tenant')
}

type LockedTicket = { id: string; status: string; assignedTo: string | null }

async function lockTicket(tx: Tx, tenantId: string, id: string): Promise<LockedTicket | null> {
  const rows = await tx.execute(sql`
    select id, status, assigned_to from support_tickets
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return { id: String(r.id), status: String(r.status), assignedTo: (r.assigned_to as string | null) ?? null }
}

const STATUS_TRANSITIONS: Record<string, string[]> = {
  open: ['in_progress', 'resolved', 'closed'],
  in_progress: ['resolved', 'closed'],
  resolved: ['in_progress', 'closed'],
  closed: [],
}
// Compliance module gate: reads need compliance:read, mutations compliance:write.
// Owner/admin/hub-admin bypass inside requireModuleAccess.
supportTicketsRouter.use('*', requireModuleAccess('compliance:read', 'compliance:write'))

const ticketStatusSchema = z.object({
  status: z.enum(['open', 'in_progress', 'resolved', 'closed']),
})

const assignTicketSchema = z.object({
  userId: z.string().uuid(),
})

const createTicketSchema = z.object({
  ticketNumber: z.string().min(1).max(100),
  clientId: z.string().uuid().optional(),
  assignedTo: z.string().uuid().optional(),
  category: z.enum(['bug', 'complaint', 'feature_request', 'billing_issue']),
  priority: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  subject: z.string().min(1).max(255),
  description: z.string().min(1),
  slaDueDate: z.string().optional(),
})

const updateTicketSchema = createTicketSchema.partial()

// List tickets
supportTicketsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status, category, priority, assignedTo } = c.req.query()

  const { page, limit, offset } = parsePagination(c)

  const conditions: SQL[] = [eq(supportTickets.tenantId, tenant.tenantId), isNull(supportTickets.deletedAt)]

  if (search) conditions.push(ilike(supportTickets.subject, `%${search}%`))
  if (status) conditions.push(eq(supportTickets.status, status))
  if (category) conditions.push(eq(supportTickets.category, category))
  if (priority) conditions.push(eq(supportTickets.priority, priority))
  if (assignedTo) conditions.push(eq(supportTickets.assignedTo, assignedTo))

  const where = and(...conditions)

  const [data, totalRows] = await Promise.all([
    db.query.supportTickets.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.createdAt)],
      limit,
      offset,
    }),
    db.select({ total: count() }).from(supportTickets).where(where),
  ])

  return c.json(paginated('tickets', data, totalRows[0]?.total ?? 0, { page, limit, offset }))
})

// Ticket stats
supportTicketsRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')

  const all = await db.query.supportTickets.findMany({
    where: and(eq(supportTickets.tenantId, tenant.tenantId), isNull(supportTickets.deletedAt)),
    columns: { status: true, priority: true, category: true },
  })

  const stats = {
    total: all.length,
    open: all.filter((t) => t.status === 'open').length,
    inProgress: all.filter((t) => t.status === 'in_progress').length,
    resolved: all.filter((t) => t.status === 'resolved').length,
    closed: all.filter((t) => t.status === 'closed').length,
    byPriority: {
      low: all.filter((t) => t.priority === 'low').length,
      medium: all.filter((t) => t.priority === 'medium').length,
      high: all.filter((t) => t.priority === 'high').length,
      critical: all.filter((t) => t.priority === 'critical').length,
    },
  }

  return c.json({ stats })
})

// Get ticket detail
supportTicketsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const ticket = await db.query.supportTickets.findFirst({
    where: and(eq(supportTickets.id, id), eq(supportTickets.tenantId, tenant.tenantId), isNull(supportTickets.deletedAt)),
  })

  if (!ticket) return c.json({ error: 'Ticket not found' }, 404)

  return c.json({ ticket })
})

// Create ticket
supportTicketsRouter.post('/', validate(createTicketSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createTicketSchema>(c, 'json')!

  try {
    const ticket = await db.transaction(async (tx) => {
      if (body.clientId) {
        const client = await tx.query.clients.findFirst({
          where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
          columns: { id: true },
        })
        if (!client) throw new TicketError(404, 'Client not found in this tenant')
      }
      if (body.assignedTo) await assertMember(tx, tenant.tenantId, body.assignedTo)

      const [row] = await tx.insert(supportTickets).values({
        ...body,
        tenantId: tenant.tenantId,
        reportedBy: authUser.id,
        slaDueDate: body.slaDueDate ? new Date(body.slaDueDate) : null,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'support.create', module: 'support', recordId: row.id,
        newValues: { ticketNumber: row.ticketNumber, category: row.category, priority: row.priority, status: row.status },
      }, auditMeta(c))
      return row
    })
    return c.json({ ticket }, 201)
  } catch (e) {
    if (e instanceof TicketError) return c.json({ error: e.message }, e.status)
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Nomor tiket sudah dipakai di tenant ini' }, 409)
    }
    throw e
  }
})

// Update ticket
supportTicketsRouter.patch('/:id', validate(updateTicketSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof updateTicketSchema>(c, 'json')!

  try {
    const [updated] = await db
      .update(supportTickets)
      .set({
        ...body,
        slaDueDate: body.slaDueDate ? new Date(body.slaDueDate) : undefined,
        updatedAt: new Date(),
      })
      .where(and(eq(supportTickets.id, id), eq(supportTickets.tenantId, tenant.tenantId), isNull(supportTickets.deletedAt)))
      .returning()

    if (!updated) return c.json({ error: 'Ticket not found' }, 404)

    return c.json({ ticket: updated })
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Nomor tiket sudah dipakai di tenant ini' }, 409)
    }
    throw e
  }
})

// Update ticket status
supportTicketsRouter.post('/:id/status', validate(ticketStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const { status } = getValidated<typeof ticketStatusSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockTicket(tx, tenant.tenantId, id)
      if (!row) throw new TicketError(404, 'Ticket not found')
      if (!(STATUS_TRANSITIONS[row.status] ?? []).includes(status)) {
        throw new TicketError(409, `Transisi ${row.status} ke ${status} tidak diizinkan`)
      }
      const [out] = await tx.update(supportTickets)
        .set({
          status,
          updatedAt: new Date(),
          ...(status === 'resolved' ? { resolvedAt: new Date() } : {}),
          ...(row.status === 'resolved' && status === 'in_progress' ? { resolvedAt: null } : {}),
        })
        .where(eq(supportTickets.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'support.status', module: 'support', recordId: id,
        oldValues: { status: row.status }, newValues: { status },
      }, auditMeta(c))
      return out
    })
    return c.json({ ticket: updated })
  } catch (e) {
    if (e instanceof TicketError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Assign ticket
supportTicketsRouter.post('/:id/assign', validate(assignTicketSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const { userId } = getValidated<typeof assignTicketSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockTicket(tx, tenant.tenantId, id)
      if (!row) throw new TicketError(404, 'Ticket not found')
      if (row.status === 'closed') throw new TicketError(409, 'Tiket sudah closed tidak dapat di-assign')
      await assertMember(tx, tenant.tenantId, userId)
      const [out] = await tx.update(supportTickets)
        .set({ assignedTo: userId, updatedAt: new Date() })
        .where(eq(supportTickets.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'support.assign', module: 'support', recordId: id,
        oldValues: { assignedTo: row.assignedTo }, newValues: { assignedTo: userId },
      }, auditMeta(c))
      return out
    })
    return c.json({ ticket: updated })
  } catch (e) {
    if (e instanceof TicketError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Delete ticket
supportTicketsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockTicket(tx, tenant.tenantId, id)
      if (!row) throw new TicketError(404, 'Ticket not found')
      await tx.update(supportTickets)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(supportTickets.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'support.delete', module: 'support', recordId: id,
        oldValues: { status: row.status },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof TicketError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Ticket deleted' })
})

export default supportTicketsRouter
