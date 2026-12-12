import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { socialPosts, tasks } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAuditTx } from '../../../lib/audit'
import { count } from 'drizzle-orm'

type Variables = AuthVariables & TenantVariables

const socialPostsRouter = new Hono<{ Variables: Variables }>()
socialPostsRouter.use('*', authMiddleware)
socialPostsRouter.use('*', tenantMiddleware)
socialPostsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
// Penyesuaian: tidak ada modul permission 'social' di seed — posting terikat
// task sehingga gerbangnya projects:read/write (docs/ranpo-hub-wave-d-flow.md).
socialPostsRouter.use('*', requireModuleAccess('projects:read', 'projects:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class PostError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const createPostSchema = z.object({
  taskId: z.string().uuid(),
  channel: z.string().trim().min(1).max(40),
  caption: z.string().max(5000).optional(),
  externalUrl: z.string().max(2000).optional(),
  metricsPreview: z.string().max(100).optional(),
  status: z.enum(['draft', 'scheduled']).default('draft'),
  scheduledAt: z.string().optional(),
})

const postStatusSchema = z.object({
  status: z.enum(['scheduled', 'published']),
})

const POST_TRANSITIONS: Record<string, string[]> = {
  draft: ['scheduled', 'published'],
  scheduled: ['published'],
  published: [],
}

socialPostsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const pagination = parsePagination(c)
  const conditions = [eq(socialPosts.tenantId, tenant.tenantId), isNull(socialPosts.deletedAt)]
  const taskId = c.req.query('taskId')
  const status = c.req.query('status')
  const channel = c.req.query('channel')
  if (taskId) conditions.push(eq(socialPosts.taskId, taskId))
  if (status) conditions.push(eq(socialPosts.status, status))
  if (channel) conditions.push(eq(socialPosts.channel, channel))
  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.socialPosts.findMany({
      where,
      orderBy: (fields, { desc: d }) => [d(fields.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(socialPosts).where(where),
  ])
  return c.json(paginated('posts', data, Number(total), pagination))
})

socialPostsRouter.post('/', validate(createPostSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createPostSchema>(c, 'json')!

  if (body.status === 'scheduled' && !body.scheduledAt) {
    return c.json({ error: 'scheduledAt wajib untuk status scheduled' }, 400)
  }

  try {
    const post = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, project_id, channels from tasks
        where id = ${body.taskId} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const task = (rows as unknown as Array<Record<string, unknown>>)[0] as
        | { id: string; project_id: string; channels: string[] }
        | undefined
      if (!task) throw new PostError(404, 'Task not found in this tenant')

      const taskChannels = Array.isArray(task.channels) ? task.channels : []
      if (taskChannels.length > 0 && !taskChannels.includes(body.channel)) {
        throw new PostError(400, 'Channel tidak termasuk channels task ini')
      }

      const [row] = await tx.insert(socialPosts).values({
        tenantId: tenant.tenantId,
        taskId: body.taskId,
        projectId: task.project_id,
        channel: body.channel,
        caption: body.caption ?? null,
        externalUrl: body.externalUrl ?? null,
        metricsPreview: body.metricsPreview ?? null,
        status: body.status,
        scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null,
        createdBy: authUser.id,
      }).returning()

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'social.post_create', module: 'social', recordId: row.id,
        newValues: { taskId: body.taskId, channel: body.channel, status: body.status },
      }, auditMeta(c))
      return row
    })
    return c.json({ post }, 201)
  } catch (e) {
    if (e instanceof PostError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

async function lockPost(tx: Tx, tenantId: string, id: string) {
  const rows = await tx.execute(sql`
    select id, status from social_posts
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  return (rows as unknown as Array<Record<string, unknown>>)[0] as { id: string; status: string } | undefined
}

socialPostsRouter.patch('/:id/status', validate(postStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof postStatusSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockPost(tx, tenant.tenantId, id)
      if (!row) throw new PostError(404, 'Post not found')
      if (!(POST_TRANSITIONS[row.status] ?? []).includes(body.status)) {
        throw new PostError(409, `Transisi ${row.status} ke ${body.status} tidak diizinkan`)
      }
      const [out] = await tx.update(socialPosts)
        .set({
          status: body.status,
          ...(body.status === 'published' ? { publishedAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(eq(socialPosts.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'social.post_status', module: 'social', recordId: id,
        oldValues: { status: row.status }, newValues: { status: body.status },
      }, auditMeta(c))
      return out
    })
    return c.json({ post: updated })
  } catch (e) {
    if (e instanceof PostError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

socialPostsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockPost(tx, tenant.tenantId, id)
      if (!row) throw new PostError(404, 'Post not found')
      await tx.update(socialPosts)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(socialPosts.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'social.post_delete', module: 'social', recordId: id,
        oldValues: { status: row.status },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof PostError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Post deleted' })
})

export default socialPostsRouter
