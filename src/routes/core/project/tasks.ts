import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, inArray, isNull, sql, SQL, count } from 'drizzle-orm'
import { db } from '../../../db'
import { tasks, taskAssignees, taskComments, taskTagMappings, taskTags, projects, kanbanColumns, projectMilestones, tenantMembers } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAudit, recordAuditTx } from '../../../lib/audit'
import { fromCents, toCents } from '../../../lib/money'

type Variables = AuthVariables & TenantVariables

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class TaskError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

function quantizeHours(v: number | undefined): string | undefined {
  return v === undefined ? undefined : fromCents(toCents(String(v)))
}

const tasksRouter = new Hono<{ Variables: Variables }>()
tasksRouter.use('*', authMiddleware)
tasksRouter.use('*', tenantMiddleware)
tasksRouter.use('*', async (c, next) => {
  // Mutasi platform scope ditolak; GET platform tetap memakai branch subquery lama.
  if (c.get('tenant')?.tenantId === '*' && c.req.method !== 'GET') {
    return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
tasksRouter.use('*', requireModuleAccess('projects:read', 'projects:write'))

const createTaskSchema = z.object({
  projectId: z.string().uuid(),
  columnId: z.string().uuid(),
  milestoneId: z.string().uuid().optional(),
  parentTaskId: z.string().uuid().optional(),
  title: z.string().min(1).max(255),
  description: z.string().optional(),
  assignedTo: z.string().uuid().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
  // Kategori task (general / social_media / ...) — varchar longgar, UI yang
  // membatasi pilihan supaya kategori baru tidak butuh migrasi ulang
  taskType: z.string().max(40).default('general'),
  // Taksonomi konten sosmed (A/B: monetisasi, C: format) — opsional
  contentType: z.string().max(40).optional(),
  contentFormat: z.string().max(40).optional(),
  // Channel tujuan posting + link konten per channel (social_media task)
  channels: z.array(z.string().max(40)).optional(),
  channelLinks: z.record(z.string().max(500)).optional(),
  dueDate: z.string().optional(),
  estimatedHours: z.number().min(0).optional(),
  position: z.number().default(0),
})

const updateTaskSchema = createTaskSchema.partial()

const moveTaskSchema = z.object({
  columnId: z.string().uuid(),
  position: z.number(),
})

const commentSchema = z.object({
  comment: z.string().min(1),
  fileUrl: z.string().url().optional(),
})

const assigneeSchema = z.object({
  userId: z.string().uuid(),
})

const taskTagSchema = z.object({
  tagId: z.string().uuid(),
})

// Platform scope — sama dengan projects.ts/clients.ts.
function isPlatformScope(c: any): boolean {
  const user = c.get('user')
  if (user?.platformRole !== 'hub-admin') return false
  const headerScope = c.req.header('X-Platform-Scope')
  if (headerScope === 'all') return true
  const queryScope = c.req.query('scope')
  return queryScope === 'all'
}

tasksRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const { projectId, columnId, assignedTo, priority } = c.req.query()
  const pagination = parsePagination(c)

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  // Platform scope (hub-admin): gabungan task semua tenant — TETAP dibatasi
  // ke project aktif (tenantProjectIds sudah memfilter deletedAt untuk kedua
  // scope). Dulu branch platform memakai [isNull(tasks.deletedAt)] saja →
  // task "hantu" dari project yang sudah diarsipkan/dihapus ikut terhitung
  // di metrics (Still Running 6 padahal task valid 2).
  const conditions: SQL[] = [inArray(tasks.projectId, tenantProjectIds), isNull(tasks.deletedAt)]

  if (projectId) conditions.push(eq(tasks.projectId, projectId))
  if (columnId) conditions.push(eq(tasks.columnId, columnId))
  if (assignedTo) conditions.push(eq(tasks.assignedTo, assignedTo))
  if (priority) conditions.push(eq(tasks.priority, priority))

  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.tasks.findMany({
      where,
      orderBy: (fields, { asc }) => [asc(fields.position)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(tasks).where(where),
  ])

  return c.json(paginated('tasks', data, Number(total), pagination))
})

tasksRouter.get('/resolve-link', async (c) => {
  const url = c.req.query('url') ?? ''
  if (!/^https?:\/\//.test(url)) return c.json({ error: 'Invalid url' }, 400)
  let host = ''
  try {
    host = new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return c.json({ error: 'Invalid url' }, 400)
  }
  const allowed = [
    'tiktok.com', 'vt.tiktok.com', 'instagram.com', 'youtu.be', 'youtube.com',
    'youtube.com', 'facebook.com', 'fb.watch', 'x.com', 'twitter.com', 'threads.net',
  ]
  if (!allowed.some((d) => host === d || host.endsWith(`.${d}`))) {
    return c.json({ error: 'Host tidak didukung' }, 400)
  }
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; HubBot/1.0)' },
    })
    return c.json({ finalUrl: res.url, status: res.status })
  } catch {
    return c.json({ error: 'Gagal resolve link' }, 502)
  }
})

tasksRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const task = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, id), inArray(tasks.projectId, tenantProjectIds), isNull(tasks.deletedAt)),
  })

  if (!task) return c.json({ error: 'Task not found' }, 404)

  const assignees = await db.query.taskAssignees.findMany({
    where: and(eq(taskAssignees.taskId, id), eq(taskAssignees.tenantId, task.tenantId)),
  })

  const comments = await db.query.taskComments.findMany({
    where: and(eq(taskComments.taskId, id), eq(taskComments.tenantId, task.tenantId), isNull(taskComments.deletedAt)),
    orderBy: (fields, { desc }) => [desc(fields.createdAt)],
  })

  const tagMappings = await db.query.taskTagMappings.findMany({
    where: and(eq(taskTagMappings.taskId, id), eq(taskTagMappings.tenantId, task.tenantId)),
  })

  return c.json({ task: { ...task, assignees, comments, tagIds: tagMappings.map((m) => m.tagId) } })
})

tasksRouter.post('/', validate(createTaskSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createTaskSchema>(c, 'json')!

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const projectAllowed = await db.query.projects.findFirst({
    where: and(eq(projects.id, body.projectId), inArray(projects.id, tenantProjectIds)),
  })

  if (!projectAllowed) return c.json({ error: 'Project not found' }, 404)

  // ColumnId wajib milik project yang sama (FK hanya cek keberadaan, bukan
  // kepemilikan tenant — tanpa guard ini task bisa menunjuk kolom tenant lain).
  const columnAllowed = await db.query.kanbanColumns.findFirst({
    where: and(
      eq(kanbanColumns.id, body.columnId),
      eq(kanbanColumns.projectId, body.projectId),
    ),
  })
  if (!columnAllowed) return c.json({ error: 'Column not found' }, 404)

  try {
    const task = await db.transaction(async (tx) => {
      if (body.assignedTo) {
        const member = await tx.query.tenantMembers.findFirst({
          where: and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, body.assignedTo)),
          columns: { userId: true },
        })
        if (!member) throw new TaskError(404, 'Assignee user not found in this tenant')
      }
      if (body.milestoneId) {
        const milestone = await tx.query.projectMilestones.findFirst({
          where: and(
            eq(projectMilestones.id, body.milestoneId),
            eq(projectMilestones.projectId, body.projectId),
            eq(projectMilestones.tenantId, tenant.tenantId),
            isNull(projectMilestones.deletedAt),
          ),
          columns: { id: true },
        })
        if (!milestone) throw new TaskError(404, 'Milestone not found')
      }

      const [row] = await tx.insert(tasks).values({
        ...body,
        tenantId: tenant.tenantId,
        createdBy: authUser.id,
        dueDate: body.dueDate ? new Date(body.dueDate) : null,
        estimatedHours: quantizeHours(body.estimatedHours) ?? null,
      }).returning()

      if (body.assignedTo) {
        await tx.insert(taskAssignees).values({
          tenantId: tenant.tenantId,
          taskId: row.id,
          userId: body.assignedTo,
        })
      }

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'task.create', module: 'projects', recordId: row.id,
        newValues: { title: row.title, projectId: row.projectId, priority: row.priority, taskType: row.taskType },
      }, auditMeta(c))
      return row
    })
    return c.json({ task }, 201)
  } catch (e) {
    if (e instanceof TaskError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

tasksRouter.patch('/:id', validate(updateTaskSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof updateTaskSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, project_id, column_id, task_type, channels, channel_links from tasks
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const current = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
      if (!current) throw new TaskError(404, 'Task not found')
      const currentProjectId = String(current.project_id)
      const targetProjectId = body.projectId ?? currentProjectId

      if (body.projectId && body.projectId !== currentProjectId) {
        const target = await tx.query.projects.findFirst({
          where: and(eq(projects.id, body.projectId), eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)),
          columns: { id: true },
        })
        if (!target) throw new TaskError(404, 'Project not found')
      }

      let targetColumnName: string | null = null
      const effectiveColumnId = body.columnId ?? String(current.column_id)
      {
        const col = await tx.query.kanbanColumns.findFirst({
          where: and(
            eq(kanbanColumns.id, effectiveColumnId),
            eq(kanbanColumns.projectId, targetProjectId),
            eq(kanbanColumns.tenantId, tenant.tenantId),
            isNull(kanbanColumns.deletedAt),
          ),
        })
        if (!col) throw new TaskError(404, 'Column not found')
        targetColumnName = col.name
      }

      if (body.milestoneId) {
        const milestone = await tx.query.projectMilestones.findFirst({
          where: and(
            eq(projectMilestones.id, body.milestoneId),
            eq(projectMilestones.projectId, targetProjectId),
            eq(projectMilestones.tenantId, tenant.tenantId),
            isNull(projectMilestones.deletedAt),
          ),
          columns: { id: true },
        })
        if (!milestone) throw new TaskError(404, 'Milestone not found')
      }

      // SOCIAL MEDIA GATE (sama dengan /move): PATCH tidak boleh mem-bypass.
      if (targetColumnName?.toLowerCase() === 'done' && String(current.task_type) === 'social_media') {
        const channels = (body.channels ?? current.channels ?? []) as string[]
        const links = (body.channelLinks ?? current.channel_links ?? {}) as Record<string, string>
        if (channels.length === 0) {
          throw new TaskError(400, 'Task social media belum punya channel — edit task & centang channel dulu')
        }
        const missing = channels.filter((ch) => !(links[ch] ?? '').trim())
        if (missing.length > 0) {
          throw new TaskError(400, `Lengkapi link konten untuk: ${missing.join(', ')}`)
        }
      }

      const [out] = await tx.update(tasks)
        .set({
          ...body,
          dueDate: body.dueDate ? new Date(body.dueDate) : undefined,
          estimatedHours: quantizeHours(body.estimatedHours),
          updatedAt: new Date(),
        })
        .where(eq(tasks.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'task.update', module: 'projects', recordId: id,
        newValues: { title: out.title, columnId: out.columnId, projectId: out.projectId },
      }, auditMeta(c))
      return out
    })
    return c.json({ task: updated })
  } catch (e) {
    if (e instanceof TaskError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

// Resolve short/share link sosmed (vt.tiktok.com dll) → URL final yang
// mengandung ID video, supaya frontend bisa bikin iframe embed preview.
// Host dibatasi ke domain sosmed (anti open-proxy/SSRF).
tasksRouter.post('/:id/move', validate(moveTaskSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof moveTaskSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, project_id, task_type, channels, channel_links from tasks
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const current = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
      if (!current) throw new TaskError(404, 'Task not found')

      const col = await tx.query.kanbanColumns.findFirst({
        where: and(
          eq(kanbanColumns.id, body.columnId),
          eq(kanbanColumns.projectId, String(current.project_id)),
          eq(kanbanColumns.tenantId, tenant.tenantId),
          isNull(kanbanColumns.deletedAt),
        ),
      })
      if (!col) throw new TaskError(404, 'Column not found')

      // SOCIAL MEDIA GATE: task social_media hanya boleh masuk kolom Done jika
      // sudah punya channel dan SEMUA channel terlink kontennya.
      if (col.name.toLowerCase() === 'done' && String(current.task_type) === 'social_media') {
        const channels = (current.channels ?? []) as string[]
        const links = (current.channel_links ?? {}) as Record<string, string>
        if (channels.length === 0) {
          throw new TaskError(400, 'Task social media belum punya channel — edit task & centang channel dulu')
        }
        const missing = channels.filter((ch) => !(links[ch] ?? '').trim())
        if (missing.length > 0) {
          throw new TaskError(400, `Lengkapi link konten untuk: ${missing.join(', ')}`)
        }
      }

      const [out] = await tx.update(tasks)
        .set({ columnId: body.columnId, position: body.position, updatedAt: new Date() })
        .where(eq(tasks.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'task.move', module: 'projects', recordId: id,
        newValues: { columnId: body.columnId, position: body.position },
      }, auditMeta(c))
      return out
    })
    return c.json({ task: updated })
  } catch (e) {
    if (e instanceof TaskError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

tasksRouter.post('/:id/assignees', validate(assigneeSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const { userId } = getValidated<typeof assigneeSchema>(c, 'json')!

  try {
    const assignee = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id from tasks
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      if ((rows as unknown as unknown[]).length === 0) throw new TaskError(404, 'Task not found')

      const member = await tx.query.tenantMembers.findFirst({
        where: and(eq(tenantMembers.tenantId, tenant.tenantId), eq(tenantMembers.userId, userId)),
        columns: { userId: true },
      })
      if (!member) throw new TaskError(404, 'Assignee user not found in this tenant')

      const [row] = await tx.insert(taskAssignees).values({
        tenantId: tenant.tenantId,
        taskId: id,
        userId,
      }).returning()
      return row
    })
    return c.json({ assignee }, 201)
  } catch (e) {
    if (e instanceof TaskError) return c.json({ error: e.message }, e.status)
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'User sudah menjadi assignee task ini' }, 409)
    }
    throw e
  }
})

tasksRouter.delete('/:id/assignees/:userId', async (c) => {
  const tenant = c.get('tenant')
  const { id, userId } = c.req.param()

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const task = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, id), inArray(tasks.projectId, tenantProjectIds)),
  })

  if (!task) return c.json({ error: 'Task not found' }, 404)

  await db.delete(taskAssignees).where(
    and(eq(taskAssignees.taskId, id), eq(taskAssignees.userId, userId), eq(taskAssignees.tenantId, tenant.tenantId))
  )

  return c.json({ message: 'Assignee removed' })
})

tasksRouter.post('/:id/comments', validate(commentSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof commentSchema>(c, 'json')!

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const task = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, id), inArray(tasks.projectId, tenantProjectIds)),
  })

  if (!task) return c.json({ error: 'Task not found' }, 404)

  const [comment] = await db.insert(taskComments).values({
    tenantId: tenant.tenantId,
    taskId: id,
    userId: authUser.id,
    ...body,
  }).returning()

  return c.json({ comment }, 201)
})

tasksRouter.delete('/:id/comments/:commentId', async (c) => {
  const tenant = c.get('tenant')
  const { id, commentId } = c.req.param()

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const task = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, id), inArray(tasks.projectId, tenantProjectIds)),
  })

  if (!task) return c.json({ error: 'Task not found' }, 404)

  // SECURITY: scope the delete to the task as well as the comment id, so a
  // comment belonging to a task in another tenant can't be deleted by guessing
  // its UUID (IDOR on child table via path param).
  const [deleted] = await db
    .update(taskComments)
    .set({ deletedAt: new Date() })
    .where(and(eq(taskComments.id, commentId), eq(taskComments.taskId, id), eq(taskComments.tenantId, tenant.tenantId), isNull(taskComments.deletedAt)))
    .returning({ id: taskComments.id })

  if (!deleted) return c.json({ error: 'Comment not found' }, 404)

  return c.json({ message: 'Comment deleted' })
})

tasksRouter.post('/:id/tags', validate(taskTagSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const { tagId } = getValidated<typeof taskTagSchema>(c, 'json')!

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const task = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, id), inArray(tasks.projectId, tenantProjectIds)),
  })

  if (!task) return c.json({ error: 'Task not found' }, 404)

  const tag = await db.query.taskTags.findFirst({
    where: and(
      eq(taskTags.id, tagId),
      eq(taskTags.projectId, task.projectId),
      eq(taskTags.tenantId, tenant.tenantId),
      isNull(taskTags.deletedAt),
    ),
    columns: { id: true },
  })
  if (!tag) return c.json({ error: 'Tag not found' }, 404)

  try {
    await db.insert(taskTagMappings).values({
      tenantId: tenant.tenantId,
      taskId: id,
      tagId,
    })
  } catch (e) {
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Tag sudah terpasang pada task ini' }, 409)
    }
    throw e
  }

  return c.json({ message: 'Tag added' }, 201)
})

tasksRouter.delete('/:id/tags/:tagId', async (c) => {
  const tenant = c.get('tenant')
  const { id, tagId } = c.req.param()

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const task = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, id), inArray(tasks.projectId, tenantProjectIds)),
  })

  if (!task) return c.json({ error: 'Task not found' }, 404)

  await db.delete(taskTagMappings).where(
    and(eq(taskTagMappings.taskId, id), eq(taskTagMappings.tagId, tagId), eq(taskTagMappings.tenantId, tenant.tenantId))
  )

  return c.json({ message: 'Tag removed' })
})

tasksRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  // Isolasi via project + soft delete: task dari project yang sudah
  // dihapus tidak ikut tampil/mutasi. Platform scope (hub-admin): semua
  // project aktif tenant manapun.
  const tenantProjectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(isPlatformScope(c)
      ? isNull(projects.deletedAt)
      : and(eq(projects.tenantId, tenant.tenantId), isNull(projects.deletedAt)))

  const [deleted] = await db
    .update(tasks)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(tasks.id, id), inArray(tasks.projectId, tenantProjectIds), isNull(tasks.deletedAt)))
    .returning()

  if (!deleted) return c.json({ error: 'Task not found' }, 404)

  if (tenant.tenantId !== '*') await recordAudit(c, tenant.tenantId, {
    action: 'task.delete',
    module: 'projects',
    recordId: id,
    oldValues: { title: deleted.title, projectId: deleted.projectId },
    newValues: { softDelete: true },
  })

  return c.json({ message: 'Task deleted' })
})

export default tasksRouter
