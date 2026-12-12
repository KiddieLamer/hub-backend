import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, asc, count, isNull, sql } from 'drizzle-orm'
import { db } from '../../db'
import { positions, roles, tenantMembers } from '../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../middleware/auth'
import { requireModuleAccess } from '../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../middleware/tenant'
import { parsePagination, paginated } from '../../lib/pagination'
import { validate, getValidated } from '../../middleware/validate'
import { recordAuditTx } from '../../lib/audit'

type Variables = AuthVariables & TenantVariables

const positionsRouter = new Hono<{ Variables: Variables }>()

positionsRouter.use('*', authMiddleware)
positionsRouter.use('*', tenantMiddleware)
positionsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
positionsRouter.use('*', requireModuleAccess('roles:read', 'roles:write'))

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

function canManage(tenantRole: string, platformRole: string | null) {
  return platformRole === 'hub-admin' || ['owner', 'admin'].includes(tenantRole)
}

const positionSchema = z.object({
  name: z.string().min(2).max(100),
  level: z.number().int().min(0).max(1000).optional(),
  parentId: z.string().uuid().nullable().optional(),
  defaultRoleId: z.string().uuid().nullable().optional(),
})

async function validateRefs(
  tenantId: string,
  body: { parentId?: string | null; defaultRoleId?: string | null },
  selfId?: string,
) {
  if (body.parentId) {
    if (selfId && body.parentId === selfId) {
      return 'Position cannot be its own parent'
    }
    const parent = await db.query.positions.findFirst({
      where: and(eq(positions.id, body.parentId), eq(positions.tenantId, tenantId), isNull(positions.deletedAt)),
    })
    if (!parent) {
      return 'Parent position not found in this tenant'
    }
  }
  if (body.defaultRoleId) {
    const role = await db.query.roles.findFirst({
      where: and(eq(roles.id, body.defaultRoleId), eq(roles.tenantId, tenantId), isNull(roles.deletedAt)),
    })
    if (!role) {
      return 'Default role not found in this tenant'
    }
  }
  return null
}

positionsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const pagination = parsePagination(c)

  const baseQuery = db
    .select({
      id: positions.id,
      tenantId: positions.tenantId,
      name: positions.name,
      level: positions.level,
      parentId: positions.parentId,
      defaultRoleId: positions.defaultRoleId,
      defaultRoleName: roles.name,
      createdAt: positions.createdAt,
      updatedAt: positions.updatedAt,
    })
    .from(positions)
    .leftJoin(roles, and(eq(positions.defaultRoleId, roles.id), isNull(roles.deletedAt)))
    .where(and(eq(positions.tenantId, tenant.tenantId), isNull(positions.deletedAt)))
    .orderBy(desc(positions.level), asc(positions.name))

  const [rows, [{ value: total }]] = await Promise.all([
    baseQuery.limit(pagination.limit).offset(pagination.offset),
    db.select({ value: count() }).from(positions).where(and(eq(positions.tenantId, tenant.tenantId), isNull(positions.deletedAt))),
  ])

  return c.json(paginated('positions', rows, Number(total), pagination))
})

positionsRouter.post('/', validate(positionSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  if (!canManage(tenant.tenantRole, user.platformRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const body = getValidated<typeof positionSchema>(c, 'json')!

  const refError = await validateRefs(tenant.tenantId, body)
  if (refError) {
    return c.json({ error: refError }, 400)
  }

  const existing = await db.query.positions.findFirst({
    where: and(eq(positions.tenantId, tenant.tenantId), eq(positions.name, body.name), isNull(positions.deletedAt)),
  })
  if (existing) {
    return c.json({ error: 'Position name already exists in this tenant' }, 409)
  }

  const position = await db.transaction(async (tx) => {
    const [row] = await tx.insert(positions).values({
      tenantId: tenant.tenantId,
      name: body.name,
      level: body.level ?? 0,
      parentId: body.parentId ?? null,
      defaultRoleId: body.defaultRoleId ?? null,
    }).returning()
    await recordAuditTx(tx, tenant.tenantId, user.id, {
      action: 'position.create', module: 'umas', recordId: row.id,
      newValues: { name: row.name, level: row.level },
    }, auditMeta(c))
    return row
  })

  return c.json({ position }, 201)
})

positionsRouter.patch('/:id', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  if (!canManage(tenant.tenantRole, user.platformRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const { id } = c.req.param()
  const body = getValidated<ReturnType<typeof positionSchema.partial>>(c, 'json')!

  const position = await db.query.positions.findFirst({
    where: and(eq(positions.id, id), eq(positions.tenantId, tenant.tenantId), isNull(positions.deletedAt)),
  })
  if (!position) {
    return c.json({ error: 'Position not found' }, 404)
  }

  const refError = await validateRefs(tenant.tenantId, body, id)
  if (refError) {
    return c.json({ error: refError }, 400)
  }

  if (body.name && body.name !== position.name) {
    const existing = await db.query.positions.findFirst({
      where: and(eq(positions.tenantId, tenant.tenantId), eq(positions.name, body.name), isNull(positions.deletedAt)),
    })
    if (existing) {
      return c.json({ error: 'Position name already exists in this tenant' }, 409)
    }
  }

  const updated = await db.transaction(async (tx) => {
    const [out] = await tx.update(positions)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(positions.id, id))
      .returning()
    await recordAuditTx(tx, tenant.tenantId, user.id, {
      action: 'position.update', module: 'umas', recordId: id,
      oldValues: { name: position.name, level: position.level },
      newValues: { name: out.name, level: out.level },
    }, auditMeta(c))
    return out
  })

  return c.json({ position: updated })
})

positionsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  if (!canManage(tenant.tenantRole, user.platformRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const { id } = c.req.param()

  const position = await db.query.positions.findFirst({
    where: and(eq(positions.id, id), eq(positions.tenantId, tenant.tenantId), isNull(positions.deletedAt)),
  })
  if (!position) {
    return c.json({ error: 'Position not found' }, 404)
  }

  const inUse = await db.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.positionId, id), eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)),
  })
  if (inUse) {
    return c.json({ error: 'Position is still assigned to members' }, 400)
  }

  const hasChildren = await db.query.positions.findFirst({
    where: and(eq(positions.parentId, id), eq(positions.tenantId, tenant.tenantId), isNull(positions.deletedAt)),
  })
  if (hasChildren) {
    return c.json({ error: 'Position still has sub-positions' }, 400)
  }

  await db.transaction(async (tx) => {
    await tx.update(positions)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(positions.id, id))
    await recordAuditTx(tx, tenant.tenantId, user.id, {
      action: 'position.delete', module: 'umas', recordId: id,
      oldValues: { name: position.name },
    }, auditMeta(c))
  })

  return c.json({ success: true })
})

export default positionsRouter
