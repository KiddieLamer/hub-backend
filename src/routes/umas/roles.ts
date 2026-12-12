import { Hono } from 'hono'
import { db } from '../../db'
import { roles, permissions, rolePermissions, userRoles, tenantMembers, users } from '../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../middleware/auth'
import { requireModuleAccess } from '../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../middleware/tenant'
import { z } from 'zod'
import { eq, and, inArray, count, isNull, sql } from 'drizzle-orm'
import { parsePagination, paginated } from '../../lib/pagination'
import { recordAudit, recordAuditTx } from '../../lib/audit'
import { validate, getValidated } from '../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const rolesRouter = new Hono<{ Variables: Variables }>()

rolesRouter.use('*', authMiddleware)
rolesRouter.use('*', tenantMiddleware)
rolesRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
rolesRouter.use('*', requireModuleAccess('roles:read', 'roles:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const createRoleSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  permissionIds: z.array(z.string().uuid()).optional(),
})

const setPermissionsSchema = z.object({
  permissionIds: z.array(z.string().uuid()),
})

const assignRoleSchema = z.object({
  userId: z.string().uuid(),
})

rolesRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const pagination = parsePagination(c)

  const [tenantRoles, totalRows] = await Promise.all([
    db.query.roles.findMany({
      where: and(eq(roles.tenantId, tenant.tenantId), isNull(roles.deletedAt)),
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ total: count() }).from(roles).where(and(eq(roles.tenantId, tenant.tenantId), isNull(roles.deletedAt))),
  ])

  const roleIds = tenantRoles.map((r) => r.id)
  let permMap: Record<string, { id: string; name: string }[]> = {}
  if (roleIds.length > 0) {
    const rows = await db
      .select({
        roleId: rolePermissions.roleId,
        permissionId: permissions.id,
        permissionName: permissions.name,
      })
      .from(rolePermissions)
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .innerJoin(roles, eq(rolePermissions.roleId, roles.id))
      .where(and(
        eq(roles.tenantId, tenant.tenantId),
        isNull(roles.deletedAt),
        inArray(rolePermissions.roleId, roleIds),
      ))
    for (const row of rows) {
      ;(permMap[row.roleId] ||= []).push({ id: row.permissionId, name: row.permissionName })
    }
  }

  const memberCounts = await db
    .select({ roleId: userRoles.roleId, count: count() })
    .from(userRoles)
    .where(eq(userRoles.tenantId, tenant.tenantId))
    .groupBy(userRoles.roleId)
  const countByRole: Record<string, number> = {}
  for (const row of memberCounts) countByRole[row.roleId] = row.count

  return c.json({
    roles: tenantRoles.map((r) => ({
      ...r,
      permissions: permMap[r.id] || [],
      permissionIds: (permMap[r.id] || []).map((p) => p.id),
      memberCount: countByRole[r.id] || 0,
    })),
  })
})

rolesRouter.post('/', validate(createRoleSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')

  if (user.platformRole !== 'hub-admin' && !['owner', 'admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const body = getValidated<typeof createRoleSchema>(c, 'json')!

  try {
    const role = await db.transaction(async (tx) => {
      const existing = await tx.query.roles.findFirst({
        where: and(eq(roles.tenantId, tenant.tenantId), eq(roles.name, body.name), isNull(roles.deletedAt)),
      })
      if (existing) throw Object.assign(new Error('Role name already exists in this tenant'), { httpStatus: 409 })

      const [row] = await tx.insert(roles).values({
        tenantId: tenant.tenantId,
        name: body.name,
        description: body.description,
      }).returning()

      if (body.permissionIds && body.permissionIds.length > 0) {
        const permIds = [...new Set(body.permissionIds)]
        const validPerms = await tx.query.permissions.findMany({
          where: (permissions, { inArray }) => inArray(permissions.id, permIds),
          columns: { id: true },
        })
        const validIds = new Set(validPerms.map((p) => p.id))
        const toInsert = permIds
          .filter((pid) => validIds.has(pid))
          .map((pid) => ({ roleId: row.id, permissionId: pid }))
        if (toInsert.length > 0) {
          await tx.insert(rolePermissions).values(toInsert)
        }
      }

      await recordAuditTx(tx, tenant.tenantId, user.id, {
        action: 'role.create',
        module: 'umas',
        recordId: row.id,
        newValues: { name: row.name, description: row.description, permissionIds: body.permissionIds ?? [] },
      }, auditMeta(c))
      return row
    })
    return c.json({ role }, 201)
  } catch (e) {
    if ((e as { httpStatus?: number })?.httpStatus === 409) {
      return c.json({ error: 'Role name already exists in this tenant' }, 409)
    }
    if ((e as { code?: string })?.code === '23505') {
      return c.json({ error: 'Role name already exists in this tenant' }, 409)
    }
    throw e
  }
})

rolesRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()

  if (user.platformRole !== 'hub-admin' && !['owner', 'admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  try {
    await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id, name, description, is_system from roles
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      const role = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
      if (!role) throw Object.assign(new Error('Role not found'), { httpStatus: 404 })
      if (role.is_system === 'true') {
        throw Object.assign(new Error('Cannot delete system role'), { httpStatus: 400 })
      }

      await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, id))
      await tx.delete(userRoles).where(and(eq(userRoles.roleId, id), eq(userRoles.tenantId, tenant.tenantId)))
      await tx.update(roles)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(roles.id, id))

      await recordAuditTx(tx, tenant.tenantId, user.id, {
        action: 'role.delete',
        module: 'umas',
        recordId: id,
        oldValues: { name: role.name, description: role.description },
      }, auditMeta(c))
    })
  } catch (e) {
    const status = (e as { httpStatus?: number })?.httpStatus
    if (status === 404) return c.json({ error: 'Role not found' }, 404)
    if (status === 400) return c.json({ error: 'Cannot delete system role' }, 400)
    throw e
  }

  return c.json({ success: true })
})

rolesRouter.get('/permissions', async (c) => {
  const allPermissions = await db.query.permissions.findMany()
  return c.json({ permissions: allPermissions })
})

// Replace a role's permission set.
rolesRouter.patch('/:id/permissions', validate(setPermissionsSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()

  if (user.platformRole !== 'hub-admin' && !['owner', 'admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const body = getValidated<typeof setPermissionsSchema>(c, 'json')!

  try {
    await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        select id from roles
        where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
        for update
      `)
      if ((rows as unknown as unknown[]).length === 0) {
        throw Object.assign(new Error('Role not found'), { httpStatus: 404 })
      }

      const permIds = [...new Set(body.permissionIds)]
      if (permIds.length > 0) {
        const valid = await tx.query.permissions.findMany({
          where: (permissions, { inArray }) => inArray(permissions.id, permIds),
          columns: { id: true },
        })
        const validIds = new Set(valid.map((p) => p.id))
        const invalid = permIds.filter((pid) => !validIds.has(pid))
        if (invalid.length > 0) {
          throw Object.assign(new Error('Unknown permission ids'), { httpStatus: 400, invalid })
        }
      }

      const previousPerms = await tx
        .select({ permissionId: rolePermissions.permissionId })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, id))

      await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, id))
      if (permIds.length > 0) {
        await tx.insert(rolePermissions).values(permIds.map((permissionId) => ({ roleId: id, permissionId })))
      }
      await tx.update(roles).set({ updatedAt: new Date() }).where(eq(roles.id, id))

      await recordAuditTx(tx, tenant.tenantId, user.id, {
        action: 'role.permissions.update',
        module: 'umas',
        recordId: id,
        oldValues: { permissionIds: previousPerms.map((p) => p.permissionId) },
        newValues: { permissionIds: permIds },
      }, auditMeta(c))
    })
  } catch (e) {
    const status = (e as { httpStatus?: number })?.httpStatus
    if (status === 404) return c.json({ error: 'Role not found' }, 404)
    if (status === 400) {
      return c.json({ error: 'Unknown permission ids', invalid: (e as { invalid?: string[] }).invalid ?? [] }, 400)
    }
    throw e
  }

  return c.json({ success: true })
})

// List members holding a role in this tenant.
rolesRouter.get('/:id/members', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()

  const role = await db.query.roles.findFirst({
    where: and(eq(roles.id, id), eq(roles.tenantId, tenant.tenantId), isNull(roles.deletedAt)),
  })
  if (!role) {
    return c.json({ error: 'Role not found' }, 404)
  }

  const rows = await db
    .select({
      userId: userRoles.userId,
      userFullName: users.fullName,
      userEmail: users.email,
    })
    .from(userRoles)
    .innerJoin(users, eq(userRoles.userId, users.id))
    .where(and(eq(userRoles.roleId, id), eq(userRoles.tenantId, tenant.tenantId)))

  return c.json({ members: rows })
})

// Assign an RBAC role to a tenant member (tenant-scoped).
rolesRouter.post('/:id/assign', validate(assignRoleSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id } = c.req.param()

  if (user.platformRole !== 'hub-admin' && !['owner', 'admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const role = await db.query.roles.findFirst({
    where: and(eq(roles.id, id), eq(roles.tenantId, tenant.tenantId), isNull(roles.deletedAt)),
  })
  if (!role) {
    return c.json({ error: 'Role not found' }, 404)
  }

  const body = getValidated<typeof assignRoleSchema>(c, 'json')!

  const target = await db.query.users.findFirst({ where: eq(users.id, body.userId) })
  if (!target) {
    return c.json({ error: 'User not found' }, 404)
  }

  const membership = await db.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.userId, body.userId), eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)),
  })
  if (!membership) {
    return c.json({ error: 'User is not a member of this tenant' }, 400)
  }

  const existing = await db.query.userRoles.findFirst({
    where: and(
      eq(userRoles.userId, body.userId),
      eq(userRoles.roleId, id),
      eq(userRoles.tenantId, tenant.tenantId),
    ),
  })
  if (existing) {
    return c.json({ userRole: existing })
  }

  const [userRole] = await db.insert(userRoles).values({
    userId: body.userId,
    roleId: id,
    tenantId: tenant.tenantId,
  }).returning()

  await recordAudit(c, tenant.tenantId, {
    action: 'role.assign',
    module: 'umas',
    recordId: body.userId,
    newValues: { roleId: id, roleName: role.name },
  })

  return c.json({ userRole }, 201)
})

// Remove an RBAC role from a tenant member.
rolesRouter.delete('/:id/assign/:userId', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const { id, userId } = c.req.param()

  if (user.platformRole !== 'hub-admin' && !['owner', 'admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  await db.delete(userRoles).where(and(
    eq(userRoles.userId, userId),
    eq(userRoles.roleId, id),
    eq(userRoles.tenantId, tenant.tenantId),
  ))

  await recordAudit(c, tenant.tenantId, {
    action: 'role.unassign',
    module: 'umas',
    recordId: userId,
    oldValues: { roleId: id },
  })

  return c.json({ success: true })
})

export default rolesRouter
