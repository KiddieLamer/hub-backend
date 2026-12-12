import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, isNull, SQL, ilike, count, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { projects, projectMembers, projectMilestones, kanbanColumns, tenants, users, tenantMembers, clients } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAudit, recordAuditTx } from '../../../lib/audit'
import { fromCents, toCents } from '../../../lib/money'

type Variables = AuthVariables & TenantVariables

const projectsRouter = new Hono<{ Variables: Variables }>()
projectsRouter.use('*', authMiddleware)
projectsRouter.use('*', tenantMiddleware)
projectsRouter.use('*', async (c, next) => {
  // Mutasi platform scope ditolak; GET platform tetap memakai branch lama.
  if (c.get('tenant')?.tenantId === '*' && c.req.method !== 'GET') {
    return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
projectsRouter.use('*', requireModuleAccess('projects:read', 'projects:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class ProjectError extends Error {
  status: 404 | 409
  constructor(status: 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const PROJECT_TRANSITIONS: Record<string, string[]> = {
  planning: ['active', 'on_hold', 'cancelled'],
  active: ['on_hold', 'completed', 'cancelled'],
  on_hold: ['active', 'cancelled'],
  completed: [],
  cancelled: [],
}

async function assertTenantMember(tx: Tx, tenantId: string, userId: string) {
  const m = await tx.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId)),
    columns: { userId: true },
  })
  if (!m) throw new ProjectError(404, 'User not found in this tenant')
}

const createProjectSchema = z.object({
  projectCode: z.string().min(1).max(100),
  name: z.string().min(1).max(255),
  clientId: z.string().uuid().optional(),
  projectManagerId: z.string().uuid(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  status: z.enum(['planning', 'active', 'on_hold', 'completed', 'cancelled']).default('planning'),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
  billingType: z.enum(['fixed', 'hourly', 'retainer', 'internal']).default('fixed'),
  budget: z.number().min(0).default(0),
  description: z.string().optional(),
})

const updateProjectSchema = createProjectSchema.partial()

const addMemberSchema = z.object({
  userId: z.string().uuid(),
  roleInProject: z.enum(['lead', 'developer', 'designer', 'qa', 'viewer']).default('viewer'),
})

const createMilestoneSchema = z.object({
  title: z.string().min(1).max(255),
  description: z.string().optional(),
  dueDate: z.string().optional(),
})

const createColumnSchema = z.object({
  name: z.string().min(1).max(100),
  position: z.number().min(0),
  colorCode: z.string().max(20).default('#6B7280'),
})

/**
 * Platform scope (hub-admin) — header `X-Platform-Scope: all` ATAU query
 * `?scope=all`. Mengikuti pola clients.ts: saat aktif, query TIDAK difilter
 * tenant_id sehingga frontend platform view bisa melihat gabungan semua
 * tenant. Tenant filter tetap wajib untuk semua role lain (isolasi).
 */
function isPlatformScope(c: any): boolean {
  const user = c.get('user')
  if (user?.platformRole !== 'hub-admin') return false
  const headerScope = c.req.header('X-Platform-Scope')
  if (headerScope === 'all') return true
  const queryScope = c.req.query('scope')
  return queryScope === 'all'
}

// List projects
projectsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { search, status } = c.req.query()

  const { page, limit, offset } = parsePagination(c)
  const platformScope = isPlatformScope(c)

  // Soft delete: project terhapus tidak boleh tampil di list.
  const conditions: SQL[] = [isNull(projects.deletedAt)]

  // Tenant filter hanya saat bukan platform scope (isolasi per-company).
  if (!platformScope) {
    conditions.push(eq(projects.tenantId, tenant.tenantId))
  }

  if (search) conditions.push(ilike(projects.name, `%${search}%`))
  if (status) conditions.push(eq(projects.status, status))

  const where = and(...conditions)

  const [data, totalRows] = await Promise.all([
    db.query.projects.findMany({
      where,
      orderBy: (fields, { desc }) => [desc(fields.createdAt)],
      limit,
      offset,
    }),
    db.select({ total: count() }).from(projects).where(where),
  ])

  // Platform scope: sertakan tenantName untuk tagging di frontend.
  if (platformScope && data.length > 0) {
    const tenantRows = await db.select({ id: tenants.id, name: tenants.name }).from(tenants)
    const nameById = new Map(tenantRows.map((t) => [t.id, t.name]))
    const enriched = data.map((p) => ({ ...p, tenantName: nameById.get(p.tenantId) ?? null }))
    return c.json(paginated('projects', enriched, totalRows[0]?.total ?? 0, { page, limit, offset }))
  }

  return c.json(paginated('projects', data, totalRows[0]?.total ?? 0, { page, limit, offset }))
})

// Project stats
projectsRouter.get('/stats', async (c) => {
  const tenant = c.get('tenant')
  const platformScope = isPlatformScope(c)

  const all = await db.query.projects.findMany({
    where: platformScope
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)),
    columns: { status: true, budget: true },
  })

  const stats = {
    total: all.length,
    planning: all.filter((p) => p.status === 'planning').length,
    active: all.filter((p) => p.status === 'active').length,
    onHold: all.filter((p) => p.status === 'on_hold').length,
    completed: all.filter((p) => p.status === 'completed').length,
    cancelled: all.filter((p) => p.status === 'cancelled').length,
    totalBudget: all.reduce((sum, p) => sum + Number(p.budget), 0),
  }

  return c.json({ stats })
})

// Get project detail with members, milestones, columns
projectsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const platformScope = isPlatformScope(c)

  const project = await db.query.projects.findFirst({
    where: platformScope
      ? and(eq(projects.id, id), isNull(projects.deletedAt))
      : and(eq(projects.id, id), eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)),
  })

  if (!project) return c.json({ error: 'Project not found' }, 404)

  const members = await db.query.projectMembers.findMany({
    where: eq(projectMembers.projectId, id),
  })

  const milestones = await db.query.projectMilestones.findMany({
    where: eq(projectMilestones.projectId, id),
    orderBy: (fields, { asc }) => [asc(fields.dueDate)],
  })

  const columns = await db.query.kanbanColumns.findMany({
    where: eq(kanbanColumns.projectId, id),
    orderBy: (fields, { asc }) => [asc(fields.position)],
  })

  return c.json({ project: { ...project, members, milestones, columns } })
})

// Create project
projectsRouter.post('/', validate(createProjectSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createProjectSchema>(c, 'json')!

  if (tenant.tenantId === '*') {
    return c.json({ error: 'Pilih company terlebih dahulu untuk membuat project' }, 400)
  }

  try {
    const project = await db.transaction(async (tx) => {
      await assertTenantMember(tx, tenant.tenantId, body.projectManagerId)
      if (body.clientId) {
        const client = await tx.query.clients.findFirst({
          where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
          columns: { id: true },
        })
        if (!client) throw new ProjectError(404, 'Client not found in this tenant')
      }

      const [row] = await tx.insert(projects).values({
        ...body,
        tenantId: tenant.tenantId,
        createdBy: authUser.id,
        budget: fromCents(toCents(String(body.budget))),
      }).returning()

      await tx.insert(projectMembers).values({
        tenantId: tenant.tenantId,
        projectId: row.id,
        userId: body.projectManagerId,
        roleInProject: 'lead',
      })

      const defaultColumns = ['Backlog', 'To Do', 'In Progress', 'Code Review', 'Done']
      await tx.insert(kanbanColumns).values(
        defaultColumns.map((name, index) => ({
          tenantId: tenant.tenantId,
          projectId: row.id,
          name,
          position: index,
        }))
      )

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'project.create', module: 'projects', recordId: row.id,
        newValues: { name: row.name, projectCode: row.projectCode, status: row.status },
      }, auditMeta(c))
      return row
    })
    return c.json({ project }, 201)
  } catch (e) {
    if (e instanceof ProjectError) return c.json({ error: e.message }, e.status)
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Project code already taken' }, 409)
    }
    throw e
  }
})

projectsRouter.patch('/:id', validate(updateProjectSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof updateProjectSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, name, status, budget from projects
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const existing = (rows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; name: string; status: string; budget: string }
        | undefined
      if (!existing) throw new ProjectError(404, 'Project not found')

      if (body.status && body.status !== existing.status) {
        if (!(PROJECT_TRANSITIONS[existing.status] ?? []).includes(body.status)) {
          throw new ProjectError(409, `Transisi status ${existing.status} ke ${body.status} tidak diizinkan`)
        }
      }
      if (body.clientId) {
        const client = await tx.query.clients.findFirst({
          where: and(eq(clients.id, body.clientId), eq(clients.tenantId, tenant.tenantId), isNull(clients.deletedAt)),
          columns: { id: true },
        })
        if (!client) throw new ProjectError(404, 'Client not found in this tenant')
      }
      if (body.projectManagerId) await assertTenantMember(tx, tenant.tenantId, body.projectManagerId)

      const [out] = await tx.update(projects)
        .set({
          ...body,
          budget: body.budget !== undefined ? fromCents(toCents(String(body.budget))) : undefined,
          updatedAt: new Date(),
        })
        .where(eq(projects.id, id))
        .returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'project.update', module: 'projects', recordId: id,
        oldValues: { name: existing.name, status: existing.status, budget: existing.budget },
        newValues: { name: out.name, status: out.status, budget: out.budget },
      }, auditMeta(c))
      return out
    })
    return c.json({ project: updated })
  } catch (e) {
    if (e instanceof ProjectError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

projectsRouter.post('/:id/members', validate(addMemberSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof addMemberSchema>(c, 'json')!

  try {
    const member = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id from projects
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      if ((rows as unknown as unknown[]).length === 0) throw new ProjectError(404, 'Project not found')
      await assertTenantMember(tx, tenant.tenantId, body.userId)

      const existing = await tx.select({ id: projectMembers.id }).from(projectMembers).where(and(
        eq(projectMembers.projectId, id),
        eq(projectMembers.userId, body.userId),
        eq(projectMembers.tenantId, tenant.tenantId),
        isNull(projectMembers.deletedAt),
      )).limit(1)
      if (existing.length > 0) throw new ProjectError(409, 'User sudah menjadi member project ini')

      const [row] = await tx.insert(projectMembers).values({
        tenantId: tenant.tenantId,
        projectId: id,
        ...body,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'project.member_add', module: 'projects', recordId: id,
        newValues: { userId: body.userId, roleInProject: body.roleInProject },
      }, auditMeta(c))
      return row
    })
    return c.json({ member }, 201)
  } catch (e) {
    if (e instanceof ProjectError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Remove member
projectsRouter.delete('/:id/members/:userId', async (c) => {
  const tenant = c.get('tenant')
  const { id, userId } = c.req.param()

  const project = await db.query.projects.findFirst({
    where: isPlatformScope(c)
      ? and(eq(projects.id, id), isNull(projects.deletedAt))
      : and(eq(projects.id, id), eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)),
  })
  if (!project) return c.json({ error: 'Project not found' }, 404)

  await db.update(projectMembers)
    .set({ deletedAt: new Date() })
    .where(and(eq(projectMembers.projectId, id), eq(projectMembers.userId, userId), eq(projectMembers.tenantId, tenant.tenantId), isNull(projectMembers.deletedAt)))

  return c.json({ message: 'Member removed' })
})

// Create milestone
projectsRouter.post('/:id/milestones', validate(createMilestoneSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof createMilestoneSchema>(c, 'json')!

  const project = await db.query.projects.findFirst({
    where: isPlatformScope(c)
      ? and(eq(projects.id, id), isNull(projects.deletedAt))
      : and(eq(projects.id, id), eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)),
  })
  if (!project) return c.json({ error: 'Project not found' }, 404)

  const [milestone] = await db.insert(projectMilestones).values({
    tenantId: tenant.tenantId,
    projectId: id,
    ...body,
    dueDate: body.dueDate || null,
  }).returning()

  return c.json({ milestone }, 201)
})

// Create kanban column
projectsRouter.post('/:id/columns', validate(createColumnSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof createColumnSchema>(c, 'json')!

  const project = await db.query.projects.findFirst({
    where: isPlatformScope(c)
      ? and(eq(projects.id, id), isNull(projects.deletedAt))
      : and(eq(projects.id, id), eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)),
  })
  if (!project) return c.json({ error: 'Project not found' }, 404)

  const [column] = await db.insert(kanbanColumns).values({
    tenantId: tenant.tenantId,
    projectId: id,
    ...body,
  }).returning()

  return c.json({ column }, 201)
})

// Update milestone status (open -> done saja)
const milestoneStatusSchema = z.object({ status: z.enum(['open', 'done']) })

projectsRouter.patch('/:id/milestones/:mid/status', validate(milestoneStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id, mid } = c.req.param()
  const body = getValidated<typeof milestoneStatusSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, status from project_milestones
        where id = ${mid} and project_id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const row = (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string; status: string } | undefined
      if (!row) throw new ProjectError(404, 'Milestone not found')
      if (row.status !== 'open' || body.status !== 'done') {
        throw new ProjectError(409, `Transisi milestone ${row.status} ke ${body.status} tidak diizinkan`)
      }
      const [out] = await tx.update(projectMilestones)
        .set({ status: 'done', updatedAt: new Date() })
        .where(eq(projectMilestones.id, mid))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'project.milestone_done', module: 'projects', recordId: mid,
        oldValues: { status: row.status }, newValues: { status: 'done', projectId: id },
      }, auditMeta(c))
      return out
    })
    return c.json({ milestone: updated })
  } catch (e) {
    if (e instanceof ProjectError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Delete project (soft delete)
projectsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const platformScope = isPlatformScope(c)

  // isNull(deletedAt): arsip dobel → 404, bukan memperbarui baris arsip lagi.
  const [deleted] = await db
    .update(projects)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(platformScope
      ? and(eq(projects.id, id), isNull(projects.deletedAt))
      : and(eq(projects.id, id), eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))
    .returning()

  if (!deleted) return c.json({ error: 'Project not found' }, 404)

  // Audit butuh tenant nyata (FK) — lewati pada platform scope.
  if (!platformScope) await recordAudit(c, tenant.tenantId, {
    action: 'project.delete',
    module: 'projects',
    recordId: id,
    oldValues: { name: deleted.name, projectCode: deleted.projectCode },
    newValues: { softDelete: true },
  })

  return c.json({ message: 'Project deleted' })
})

export default projectsRouter
