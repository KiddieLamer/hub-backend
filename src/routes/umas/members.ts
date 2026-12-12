import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, or, ilike, count, desc, isNull, sql } from 'drizzle-orm'
import { notDeletedUser } from '../../lib/user-scope'
import { db } from '../../db'
import { tenantMembers, users, tenants, positions, roles, userRoles, rolePermissions, permissions } from '../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../middleware/auth'
import { tenantMiddleware, type TenantVariables } from '../../middleware/tenant'
import { parsePagination, paginated } from '../../lib/pagination'
import { recordAudit, recordAuditTx } from '../../lib/audit'
import { validate, getValidated } from '../../middleware/validate'
import { redactMemberPii } from '../../lib/member-pii'

type Variables = AuthVariables & TenantVariables

const membersRouter = new Hono<{ Variables: Variables }>()

membersRouter.use('*', authMiddleware)
membersRouter.use('*', tenantMiddleware)
membersRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const updateJobTitleSchema = z.object({
  jobTitle: z.string().max(255).nullable(),
})

const addMemberSchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(['owner', 'admin', 'member']).default('member'),
  jobTitle: z.string().max(255).nullish(),
  positionId: z.string().uuid().nullish(),
})

const updateMemberRoleSchema = z.object({
  role: z.enum(['owner', 'admin', 'member']),
})

const updateMemberPositionSchema = z.object({
  positionId: z.string().uuid().nullable(),
})

// Idempotent helper: grant an RBAC role to a user within one tenant.
// Only applies when the role itself belongs to that tenant.
async function grantTenantRole(userId: string, roleId: string, tenantId: string, exec: Tx | typeof db = db) {
  const role = await exec.query.roles.findFirst({
    where: and(eq(roles.id, roleId), eq(roles.tenantId, tenantId)),
  })
  if (!role) return

  const existing = await exec.query.userRoles.findFirst({
    where: and(
      eq(userRoles.userId, userId),
      eq(userRoles.roleId, roleId),
      eq(userRoles.tenantId, tenantId),
    ),
  })
  if (!existing) {
    await exec.insert(userRoles).values({ userId, roleId, tenantId })
  }
}

membersRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { search } = c.req.query()

  // PII hanya utuh untuk manager; member biasa dapat redacted (kecuali
  // baris dirinya sendiri) — lihat redactMemberPii.
  const isManager = ['hub-admin', 'owner', 'admin'].includes(tenant.tenantRole)
  const piiOpts = { viewerId: authUser.id, isManager }

  // Opt-in pagination: callers that pass page/limit get a paged response,
  // everyone else (roles picker, company page) keeps the full list.
  const wantsPagination =
    c.req.query('page') !== undefined || c.req.query('limit') !== undefined
  const rawPage = Number.parseInt(String(c.req.query('page') ?? ''), 10)
  const rawLimit = Number.parseInt(String(c.req.query('limit') ?? ''), 10)
  const page = Number.isFinite(rawPage) ? Math.max(rawPage, 1) : 1
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 20

  const selectMemberRows = () =>
    db
      .select({
        id: tenantMembers.id,
        userId: tenantMembers.userId,
        role: tenantMembers.role,
        jobTitle: tenantMembers.jobTitle,
        positionId: tenantMembers.positionId,
        positionName: positions.name,
        createdAt: tenantMembers.createdAt,
        userFullName: users.fullName,
        userEmail: users.email,
        userAvatarUrl: users.avatarUrl,
        userPhoneNumber: users.phoneNumber,
        userDepartment: users.department,
        userStatus: users.status,
        userEmployeeId: users.employeeId,
        userKtpNumber: users.ktpNumber,
        userDateOfBirth: users.dateOfBirth,
        userAddress: users.address,
      })
      .from(tenantMembers)
      .innerJoin(users, eq(tenantMembers.userId, users.id))
      .leftJoin(positions, and(eq(tenantMembers.positionId, positions.id), isNull(positions.deletedAt)))

  // Sembunyikan user yang sudah dihapus (soft delete) — membership lama
  // tidak ikut terhapus saat user di-delete, jangan tampilkan sebagai ghost.
  const conditions = [eq(tenantMembers.tenantId, tenant.tenantId), notDeletedUser, isNull(tenantMembers.deletedAt)]
  if (search) {
    const term = `%${search.replace(/[%_\\]/g, '\\$&')}%`
    conditions.push(or(ilike(users.fullName, term), ilike(users.email, term))!)
  }
  const where = and(...conditions)
  const orderBy = desc(tenantMembers.createdAt)

  if (!wantsPagination) {
    const data = redactMemberPii(
      await selectMemberRows().where(where).orderBy(orderBy),
      piiOpts,
    )
    return c.json({ members: data })
  }

  const offset = (page - 1) * limit
  const [rows, totalRows] = await Promise.all([
    selectMemberRows().where(where).orderBy(orderBy).limit(limit).offset(offset),
    db
      .select({ total: count() })
      .from(tenantMembers)
      .innerJoin(users, eq(tenantMembers.userId, users.id))
      .where(where),
  ])

  return c.json({
    members: redactMemberPii(rows, piiOpts),
    total: totalRows[0]?.total ?? 0,
    page,
    limit,
  })
})

membersRouter.get('/me', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')

  const membership = await db.query.tenantMembers.findFirst({
    where: and(
      eq(tenantMembers.userId, authUser.id),
      eq(tenantMembers.tenantId, tenant.tenantId),
      isNull(tenantMembers.deletedAt),
    ),
  })

  if (!membership) {
    return c.json({ error: 'Not a member of this tenant' }, 404)
  }

  // Tenant-scoped permissions for UI gating (menus, buttons).
  const permRows = await db
    .select({ permissionName: permissions.name })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, roles.id))
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(and(eq(userRoles.userId, authUser.id), eq(userRoles.tenantId, tenant.tenantId), isNull(roles.deletedAt)))

  return c.json({
    membership,
    permissions: [...new Set(permRows.map((p) => p.permissionName))],
  })
})

membersRouter.post('/', validate(addMemberSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  if (!['owner', 'admin', 'hub-admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const tenantExists = await db.query.tenants.findFirst({
    where: eq(tenants.id, tenant.tenantId),
  })
  if (!tenantExists) {
    return c.json({ error: 'Tenant not found' }, 404)
  }

  const body = getValidated<typeof addMemberSchema>(c, 'json')!

  const user = await db.query.users.findFirst({
    where: eq(users.id, body.userId),
  })
  if (!user) {
    return c.json({ error: 'User not found' }, 404)
  }

  const existing = await db.query.tenantMembers.findFirst({
    where: and(
      eq(tenantMembers.userId, body.userId),
      eq(tenantMembers.tenantId, tenant.tenantId),
      isNull(tenantMembers.deletedAt),
    ),
  })
  if (existing) {
    return c.json({ error: 'User is already a member of this tenant' }, 409)
  }

  // Enforce tenant maxUsers (business rule: access is admin-controlled).
  // Hub-admin bypasses the cap so platform staff can always manage tenants.
  if (tenant.tenantRole !== 'hub-admin') {
    const [{ total }] = await db
      .select({ total: count() })
      .from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)))

    const cap = tenantExists.maxUsers ?? 5
    if (Number(total) >= cap) {
      return c.json(
        { error: `Batas jumlah user tenant tercapai (${cap} user)` },
        403,
      )
    }
  }

  let position: { id: string; defaultRoleId: string | null } | undefined
  if (body.positionId) {
    const found = await db.query.positions.findFirst({
      where: and(eq(positions.id, body.positionId), eq(positions.tenantId, tenant.tenantId), isNull(positions.deletedAt)),
    })
    if (!found) {
      return c.json({ error: 'Position not found in this tenant' }, 404)
    }
    position = found
  }

  const member = await db.transaction(async (tx) => {
    const [row] = await tx.insert(tenantMembers).values({
      userId: body.userId,
      tenantId: tenant.tenantId,
      role: body.role,
      jobTitle: body.jobTitle ?? null,
      positionId: position?.id ?? null,
    }).returning()

    if (position?.defaultRoleId) {
      await grantTenantRole(body.userId, position.defaultRoleId, tenant.tenantId, tx)
    }

    const staffRole = await tx.query.roles.findFirst({
      where: and(eq(roles.tenantId, tenant.tenantId), eq(roles.name, 'Staff'), isNull(roles.deletedAt)),
      columns: { id: true },
    })
    if (staffRole) {
      await grantTenantRole(body.userId, staffRole.id, tenant.tenantId, tx)
    }

    if (!user.currentTenantId) {
      await tx.update(users).set({ currentTenantId: tenant.tenantId }).where(eq(users.id, body.userId))
    }

    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'member.add',
      module: 'umas',
      recordId: row.userId,
      newValues: { role: row.role, jobTitle: row.jobTitle, positionId: row.positionId },
    }, auditMeta(c))
    return row
  })

  return c.json({ member }, 201)
})

membersRouter.patch('/:id/role', validate(updateMemberRoleSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  if (!['owner', 'admin', 'hub-admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }
  const { id } = c.req.param()
  const body = getValidated<typeof updateMemberRoleSchema>(c, 'json')!

  const member = await db.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.id, id), eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)),
  })
  if (!member) {
    return c.json({ error: 'Member not found' }, 404)
  }

  const [updated] = await db
    .update(tenantMembers)
    .set({ role: body.role })
    .where(and(eq(tenantMembers.id, id), eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)))
    .returning()

  await recordAudit(c, tenant.tenantId, {
    action: 'member.role.update',
    module: 'umas',
    recordId: member.userId,
    oldValues: { role: member.role },
    newValues: { role: body.role },
  })

  return c.json({ member: updated })
})

membersRouter.patch('/:id/job-title', validate(updateJobTitleSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  if (!['owner', 'admin', 'hub-admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }
  const { id } = c.req.param()
  const body = getValidated<typeof updateJobTitleSchema>(c, 'json')!

  const [updated] = await db
    .update(tenantMembers)
    .set({ jobTitle: body.jobTitle })
    .where(and(eq(tenantMembers.id, id), eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)))
    .returning()

  if (!updated) {
    return c.json({ error: 'Member not found' }, 404)
  }

  return c.json({ member: updated })
})

membersRouter.patch('/:id/position', validate(updateMemberPositionSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  if (!['owner', 'admin', 'hub-admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }
  const { id } = c.req.param()
  const body = getValidated<typeof updateMemberPositionSchema>(c, 'json')!

  const member = await db.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.id, id), eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)),
  })
  if (!member) {
    return c.json({ error: 'Member not found' }, 404)
  }

  let position: { id: string; defaultRoleId: string | null } | null = null
  if (body.positionId) {
    const found = await db.query.positions.findFirst({
      where: and(eq(positions.id, body.positionId), eq(positions.tenantId, tenant.tenantId), isNull(positions.deletedAt)),
    })
    if (!found) {
      return c.json({ error: 'Position not found in this tenant' }, 404)
    }
    position = found
  }

  const [updated] = await db
    .update(tenantMembers)
    .set({ positionId: position?.id ?? null })
    .where(and(eq(tenantMembers.id, id), eq(tenantMembers.tenantId, tenant.tenantId), isNull(tenantMembers.deletedAt)))
    .returning()

  // Auto-grant the position's default RBAC role, if any.
  if (position?.defaultRoleId) {
    await grantTenantRole(member.userId, position.defaultRoleId, tenant.tenantId)
  }

  return c.json({ member: updated })
})

membersRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  if (!['owner', 'admin', 'hub-admin'].includes(tenant.tenantRole)) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }
  const { id } = c.req.param()

  try {
  await db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      select id, user_id, role, job_title, position_id from tenant_members
      where id = ${id} and tenant_id = ${tenant.tenantId} and deleted_at is null
      for update
    `)
    const member = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
    if (!member) {
      throw Object.assign(new Error('Member not found'), { httpStatus: 404 })
    }
    if (member.role === 'owner' && authUser.platformRole !== 'hub-admin') {
      throw Object.assign(new Error('Cannot remove owner'), { httpStatus: 403 })
    }

    await tx.delete(userRoles).where(and(
      eq(userRoles.userId, String(member.user_id)),
      eq(userRoles.tenantId, tenant.tenantId),
    ))
    await tx.update(tenantMembers)
      .set({ deletedAt: new Date() })
      .where(eq(tenantMembers.id, id))

    await recordAuditTx(tx, tenant.tenantId, authUser.id, {
      action: 'member.remove',
      module: 'umas',
      recordId: String(member.user_id),
      oldValues: { role: member.role, jobTitle: member.job_title, positionId: member.position_id },
    }, auditMeta(c))
  })
  } catch (e) {
    const status = (e as { httpStatus?: number })?.httpStatus
    if (status === 404) return c.json({ error: 'Member not found' }, 404)
    if (status === 403) return c.json({ error: 'Cannot remove owner' }, 403)
    throw e
  }

  return c.json({ message: 'Member removed' })
})

export default membersRouter
