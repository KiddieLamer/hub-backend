import { Hono } from 'hono'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { eq, or, ilike, and, isNotNull, isNull, inArray, count } from 'drizzle-orm'
import { db } from '../../db'
import { users, tenantMembers, refreshTokens, tenants } from '../../db/schema'
import { authMiddleware, type Variables } from '../../middleware/auth'
import { requireHubAdmin } from '../../middleware/platform'
import { hashPassword } from '../../lib/password'
import { parsePagination, paginated } from '../../lib/pagination'
import { recordAudit } from '../../lib/audit'
import { deprovisionUser, SoleOwnerError } from '../../lib/deprovision'
import { notDeletedUser } from '../../lib/user-scope'
import { isWithinRetention, purgeAfter } from '../../lib/retention'
import { validate, getValidated } from '../../middleware/validate'
import { UPLOAD_ROOT } from '../../lib/uploads'

const usersRouter = new Hono<{ Variables: Variables }>()
usersRouter.use('*', authMiddleware)

const updateProfileSchema = z.object({
  fullName: z.string().min(2).max(255).optional(),
  email: z.string().email().optional(),
  phoneNumber: z.string().max(20).optional(),
  avatarUrl: z.union([z.string().url(), z.literal('')]).optional(),
  wallpaperUrl: z.union([z.string().url(), z.literal('')]).optional(),
  jobTitle: z.string().max(100).optional(),
  department: z.string().max(100).optional(),
  employeeId: z.string().max(50).optional(),
  dateOfBirth: z.string().optional(),
  ktpNumber: z.string().max(30).optional(),
  address: z.string().optional(),
  // Status toggle dari Settings (active/inactive/suspended). Handler
  // mengabaikannya kalau target adalah diri sendiri — user tidak boleh
  // mengubah status akunnya sendiri.
  status: z.enum(['active', 'inactive', 'suspended']).optional(),
})

const changePasswordSchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string().min(6).max(100),
})

// updateProfileSchema carries dateOfBirth as an ISO string; convert to Date
// before writing (timestamp column). Returns 400 message on invalid input.
function splitProfileDates(body: z.infer<typeof updateProfileSchema>): {
  rest: Record<string, unknown>
  dateOfBirth?: Date
} | { error: string } {
  const { dateOfBirth: dobRaw, ...rest } = body
  if (dobRaw === undefined || dobRaw === '') return { rest }
  const parsed = new Date(dobRaw)
  if (Number.isNaN(parsed.getTime())) return { error: 'Invalid dateOfBirth' }
  return { rest, dateOfBirth: parsed }
}

const createUserSchema = z.object({
  fullName: z.string().min(2).max(255),
  email: z.string().email(),
  password: z.string().min(6).max(100),
  phoneNumber: z.string().max(20).optional(),
  dateOfBirth: z.string().optional(),
  ktpNumber: z.string().max(30).optional(),
  address: z.string().optional(),
  employeeId: z.string().max(50).optional(),
  jobTitle: z.string().max(100).optional(),
  department: z.string().max(100).optional(),
  role: z.enum(['admin', 'user', 'viewer']).default('user'),
  status: z.enum(['active', 'inactive', 'suspended']).default('active'),
  tenantId: z.string().uuid().optional(),
  memberRole: z.enum(['owner', 'admin', 'member']).default('member'),
})

// PII lama sudah dianonimkan saat deprovision, jadi email baru WAJIB
// dikirim saat memulihkan akun dari arsip.
const restoreUserSchema = z.object({
  email: z.string().email(),
  fullName: z.string().min(2).max(255).optional(),
  phoneNumber: z.string().max(20).optional(),
})

async function canManageTarget(
  caller: { id: string; platformRole: string | null },
  targetId: string,
): Promise<boolean> {
  if (targetId === caller.id) return true
  if (caller.platformRole === 'hub-admin') return true

  const callerMemberships = await db.query.tenantMembers.findMany({
    where: eq(tenantMembers.userId, caller.id),
  })
  const adminTenantIds = new Set(
    callerMemberships
      .filter((m) => ['owner', 'admin'].includes(m.role))
      .map((m) => m.tenantId),
  )
  if (adminTenantIds.size === 0) return false

  const targetMemberships = await db.query.tenantMembers.findMany({
    where: eq(tenantMembers.userId, targetId),
  })
  return targetMemberships.some((m) => adminTenantIds.has(m.tenantId))
}

usersRouter.get('/', async (c) => {
  const authUser = c.get('user')
  const { search, status } = c.req.query()

  const isHubAdmin = authUser.platformRole === 'hub-admin'
  let adminTenantIds: string[] = []

  if (!isHubAdmin) {
    const callerMemberships = await db.query.tenantMembers.findMany({
      where: eq(tenantMembers.userId, authUser.id),
    })
    adminTenantIds = callerMemberships
      .filter((m) => ['owner', 'admin'].includes(m.role))
      .map((m) => m.tenantId)
    if (adminTenantIds.length === 0) {
      return c.json({ error: 'Insufficient permissions' }, 403)
    }
  }

  const pagination = parsePagination(c)
  const { page, limit } = pagination

  const listColumns = {
    id: true, email: true, fullName: true, phoneNumber: true, avatarUrl: true,
    employeeId: true, jobTitle: true, department: true, role: true, status: true,
    createdAt: true,
  }

  const searchFilter = search
    ? or(
        ilike(users.fullName, `%${search.replace(/[%_]/g, '\\$&')}%`),
        ilike(users.email, `%${search.replace(/[%_]/g, '\\$&')}%`),
        ilike(users.employeeId, `%${search.replace(/[%_]/g, '\\$&')}%`),
      )
    : undefined

  const conditions = [notDeletedUser]

  if (status) {
    conditions.push(eq(users.status, status))
  }

  if (search) {
    conditions.push(searchFilter!)
  }

  // Tenant admins/managers only ever see users from tenants they manage,
  // even when searching. Otherwise they could enumerate other companies'
  // users (names, emails, phones) via the search box.
  if (!isHubAdmin) {
    const memberRows = await db
      .select({ userId: tenantMembers.userId })
      .from(tenantMembers)
      .where(inArray(tenantMembers.tenantId, adminTenantIds))
    const memberUserIds = [...new Set(memberRows.map((r) => r.userId))]
    if (memberUserIds.length === 0) {
      return c.json(paginated('users', [], 0, pagination))
    }
    conditions.push(inArray(users.id, memberUserIds))
  }

  const where = and(...conditions)

  const [data, totalRows] = await Promise.all([
    db.query.users.findMany({
      where,
      columns: listColumns,
      orderBy: (users, { desc }) => [desc(users.createdAt)],
      limit,
      offset: (page - 1) * limit,
    }),
    db.select({ total: count() }).from(users).where(where),
  ])

  return c.json({ users: data, total: totalRows[0]?.total ?? 0, page, limit })
})

usersRouter.get('/me', async (c) => {
  const authUser = c.get('user')
  const user = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
    columns: {
      id: true,
      email: true,
      fullName: true,
      phoneNumber: true,
      avatarUrl: true,
      wallpaperUrl: true,
      role: true,
      platformRole: true,
      status: true,
      jobTitle: true,
      department: true,
      employeeId: true,
      currentTenantId: true,
      lastLoginAt: true,
      is2faEnabled: true,
      emailVerifiedAt: true,
      phoneVerifiedAt: true,
      createdAt: true,
    },
  })

  if (!user) {
    return c.json({ error: 'User not found' }, 404)
  }

  return c.json({ user })
})

/** Upload wallpaper desktop dari Settings → Appearance. */
usersRouter.post('/me/wallpaper', async (c) => {
  const authUser = c.get('user')
  const body = await c.req.parseBody().catch(() => ({}))
  const raw = (body as Record<string, unknown>).file
  if (!(raw instanceof File)) return c.json({ error: 'File gambar wajib diunggah' }, 400)
  if (raw.size > 10 * 1024 * 1024) return c.json({ error: 'Ukuran wallpaper maksimal 10 MB' }, 400)

  const allowed: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
  }
  const ext = allowed[raw.type]
  if (!ext) return c.json({ error: 'Format gambar tidak didukung (JPG/PNG/WebP/GIF)' }, 400)

  const dir = path.join(UPLOAD_ROOT, 'wallpapers', authUser.id)
  await fs.mkdir(dir, { recursive: true })
  const filename = `${randomUUID()}${ext}`
  await fs.writeFile(path.join(dir, filename), Buffer.from(await raw.arrayBuffer()))

  const wallpaperUrl = `/uploads/wallpapers/${authUser.id}/${filename}`
  await db.update(users).set({ wallpaperUrl, updatedAt: new Date() }).where(eq(users.id, authUser.id))
  return c.json({ wallpaperUrl }, 201)
})

/** Upload foto profil dari desktop. Disimpan di disk, DB menyimpan URL relatif. */
usersRouter.post('/me/avatar', async (c) => {
  const authUser = c.get('user')
  const body = await c.req.parseBody().catch(() => ({}))
  const raw = (body as Record<string, unknown>).file
  if (!(raw instanceof File)) return c.json({ error: 'File gambar wajib diunggah' }, 400)
  if (raw.size > 5 * 1024 * 1024) return c.json({ error: 'Ukuran gambar maksimal 5 MB' }, 400)

  const allowed: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
  }
  const ext = allowed[raw.type]
  if (!ext) return c.json({ error: 'Format gambar tidak didukung (JPG/PNG/WebP/GIF)' }, 400)

  const dir = path.join(UPLOAD_ROOT, 'profiles', authUser.id)
  await fs.mkdir(dir, { recursive: true })
  const filename = `${randomUUID()}${ext}`
  await fs.writeFile(path.join(dir, filename), Buffer.from(await raw.arrayBuffer()))

  const avatarUrl = `/uploads/profiles/${authUser.id}/${filename}`
  await db.update(users).set({ avatarUrl, updatedAt: new Date() }).where(eq(users.id, authUser.id))
  return c.json({ avatarUrl }, 201)
})

usersRouter.patch('/me', validate(updateProfileSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const body = getValidated<typeof updateProfileSchema>(c, 'json')!

  const split = splitProfileDates(body)
  if ('error' in split) return c.json({ error: split.error }, 400)

  // Anti self-suspend: field `status` di schema ini untuk PATCH /:id (toggle
  // admin dari Settings). /me wajib membuangnya seperti yang /:id lakukan
  // untuk diri sendiri — tanpa ini user bisa menonaktifkan akunnya sendiri
  // dan terkunci keluar dari semua endpoint (BUG#1 sub-case TC9i).
  delete split.rest.status

  const [updated] = await db
    .update(users)
    .set({
      ...split.rest,
      ...(split.dateOfBirth !== undefined ? { dateOfBirth: split.dateOfBirth } : {}),
      updatedAt: new Date(),
    })
    .where(eq(users.id, authUser.id))
    .returning({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      phoneNumber: users.phoneNumber,
      avatarUrl: users.avatarUrl,
      wallpaperUrl: users.wallpaperUrl,
      jobTitle: users.jobTitle,
      department: users.department,
      employeeId: users.employeeId,
    })

  return c.json({ user: updated })
})

usersRouter.post('/me/change-password', validate(changePasswordSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const body = getValidated<typeof changePasswordSchema>(c, 'json')!

  const user = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
  })

  if (!user) {
    return c.json({ error: 'User not found' }, 404)
  }

  const valid = await import('../../lib/password').then((m) =>
    m.comparePassword(body.currentPassword, user.passwordHash)
  )

  if (!valid) {
    return c.json({ error: 'Current password is incorrect' }, 401)
  }

  const passwordHash = await hashPassword(body.newPassword)
  await db
    .update(users)
    .set({ passwordHash, updatedAt: new Date() })
    .where(eq(users.id, authUser.id))

  return c.json({ message: 'Password updated' })
})

const resetPasswordSchema = z.object({
  newPassword: z.string().min(6).max(100),
})

usersRouter.post('/:id/reset-password', validate(resetPasswordSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof resetPasswordSchema>(c, 'json')!

  if (id === authUser.id) {
    return c.json({ error: 'Use change-password to update your own password' }, 403)
  }

  if (!(await canManageTarget(authUser, id))) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const user = await db.query.users.findFirst({
    where: eq(users.id, id),
  })

  if (!user) {
    return c.json({ error: 'User not found' }, 404)
  }

  const passwordHash = await hashPassword(body.newPassword)
  await db
    .update(users)
    .set({ passwordHash, updatedAt: new Date() })
    .where(eq(users.id, id))

  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(eq(refreshTokens.userId, id))

  // Resolve the target's tenant to scope the audit entry. Fall back to the
  // caller's active tenant when the target has no membership row.
  const targetMembership = await db.query.tenantMembers.findFirst({
    where: eq(tenantMembers.userId, id),
    columns: { tenantId: true },
  })
  const callerRow = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
    columns: { currentTenantId: true },
  })
  const auditTenantId = targetMembership?.tenantId ?? callerRow?.currentTenantId ?? null
  if (auditTenantId) {
    await recordAudit(c, auditTenantId, {
      action: 'user.password.reset',
      module: 'umas',
      recordId: id,
    })
  }

  return c.json({ message: 'Password reset successfully' })
})

usersRouter.delete('/me', async (c) => {
  const authUser = c.get('user')

  // Self-delete must be just as complete as an admin delete: revoke every
  // membership and role grant, otherwise the account lingers on Company.
  let result: Awaited<ReturnType<typeof deprovisionUser>> = null
  try {
    result = await deprovisionUser(authUser.id)
  } catch (err) {
    if (err instanceof SoleOwnerError) {
      return c.json({ error: 'Transfer kepemilikan company terlebih dahulu', tenantIds: err.tenantIds }, 409)
    }
    throw err
  }
  if (!result) {
    return c.json({ error: 'User not found' }, 404)
  }

  const auditTenantId = result.tenantIds[0] ?? null
  if (auditTenantId) {
    await recordAudit(c, auditTenantId, {
      action: 'user.self.delete',
      module: 'umas',
      recordId: authUser.id,
      oldValues: { email: result.previousEmail, status: result.previousStatus },
    })
  }

  return c.json({ message: 'Account deleted' })
})

usersRouter.post('/', validate(createUserSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const body = getValidated<typeof createUserSchema>(c, 'json')!

  const isHubAdmin = authUser.platformRole === 'hub-admin'
  let adminTenantIds = new Set<string>()

  if (!isHubAdmin) {
    const callerMemberships = await db.query.tenantMembers.findMany({
      where: eq(tenantMembers.userId, authUser.id),
    })
    adminTenantIds = new Set(
      callerMemberships
        .filter((m) => ['owner', 'admin'].includes(m.role))
        .map((m) => m.tenantId),
    )
    if (adminTenantIds.size === 0) {
      return c.json({ error: 'Insufficient permissions' }, 403)
    }
  }

  if (body.role === 'admin' && !isHubAdmin) {
    return c.json({ error: 'Only hub-admin can create admin users' }, 403)
  }

  // Tenant admins create users directly into a tenant they manage.
  // Without this, the new user would be an orphan they cannot see or manage.
  if (!isHubAdmin && !body.tenantId) {
    return c.json({ error: 'tenantId is required' }, 400)
  }

  if (body.tenantId) {
    const tenant = await db.query.tenants.findFirst({
      where: eq(tenants.id, body.tenantId),
    })
    if (!tenant) {
      return c.json({ error: 'Tenant not found' }, 404)
    }

    if (!isHubAdmin && !adminTenantIds.has(body.tenantId)) {
      return c.json({ error: 'Insufficient permissions for this tenant' }, 403)
    }

    if (body.memberRole === 'owner') {
      if (!isHubAdmin) {
        const callerMembership = await db.query.tenantMembers.findFirst({
          where: and(
            eq(tenantMembers.userId, authUser.id),
            eq(tenantMembers.tenantId, body.tenantId),
          ),
        })
        if (callerMembership?.role !== 'owner') {
          return c.json({ error: 'Only owner or hub-admin can assign owner role' }, 403)
        }
      }
    }
  }

  const existing = await db.query.users.findFirst({
    where: and(eq(users.email, body.email), notDeletedUser),
  })

  if (existing) {
    return c.json({ error: 'Email sudah terdaftar' }, 409)
  }

  const passwordHash = await hashPassword(body.password)

  let dateOfBirth: Date | undefined
  if (body.dateOfBirth) {
    const parsed = new Date(body.dateOfBirth)
    if (Number.isNaN(parsed.getTime())) {
      return c.json({ error: 'Invalid dateOfBirth' }, 400)
    }
    dateOfBirth = parsed
  }

  const [user] = await db
    .insert(users)
    .values({
      email: body.email,
      fullName: body.fullName,
      passwordHash,
      phoneNumber: body.phoneNumber,
      dateOfBirth,
      ktpNumber: body.ktpNumber,
      address: body.address,
      employeeId: body.employeeId,
      jobTitle: body.jobTitle,
      department: body.department,
      role: body.role,
      status: body.status,
    })
    .returning({
      id: users.id, email: users.email, fullName: users.fullName,
      phoneNumber: users.phoneNumber, employeeId: users.employeeId,
      jobTitle: users.jobTitle, department: users.department,
      role: users.role, status: users.status, createdAt: users.createdAt,
    })

  if (body.tenantId) {
    await db.insert(tenantMembers).values({
      userId: user.id,
      tenantId: body.tenantId,
      role: body.memberRole,
    })
    // New users start with no active tenant; point them at the tenant they
    // were just created into so GET /api/tenants/current works immediately.
    await db.update(users).set({ currentTenantId: body.tenantId }).where(eq(users.id, user.id))
  }

  return c.json({ user }, 201)
})

// ==================== ARSIP & PEMULIHAN AKUN ====================
// WAJIB didaftarkan sebelum GET /:id, kalau tidak '/archived' akan
// tertangkap router sebagai :id.
usersRouter.get('/archived', requireHubAdmin, async (c) => {
  const pagination = parsePagination(c)
  const where = isNotNull(users.deletedAt)

  const [data, totalRows] = await Promise.all([
    db.query.users.findMany({
      where,
      columns: {
        id: true, email: true, fullName: true, status: true,
        createdAt: true, deletedAt: true,
      },
      orderBy: (u, { desc }) => [desc(u.deletedAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ total: count() }).from(users).where(where),
  ])

  const archived = data.map((u) => ({
    ...u,
    canRestore: isWithinRetention(u.deletedAt),
    purgeAfter: purgeAfter(u.deletedAt!),
  }))

  return c.json(paginated('users', archived, Number(totalRows[0]?.total ?? 0), pagination))
})

usersRouter.post('/:id/restore', requireHubAdmin, validate(restoreUserSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof restoreUserSchema>(c, 'json')!

  const target = await db.query.users.findFirst({
    where: eq(users.id, id),
    columns: { id: true, fullName: true, deletedAt: true },
  })
  if (!target || !target.deletedAt) {
    return c.json({ error: 'Archived user not found' }, 404)
  }
  if (!isWithinRetention(target.deletedAt)) {
    return c.json({ error: 'Masa retensi arsip (90 hari) sudah habis' }, 410)
  }

  const taken = await db.query.users.findFirst({
    where: and(eq(users.email, body.email), notDeletedUser),
  })
  if (taken) {
    return c.json({ error: 'Email sudah terdaftar' }, 409)
  }

  const [restored] = await db
    .update(users)
    .set({
      email: body.email,
      fullName: body.fullName ?? target.fullName,
      phoneNumber: body.phoneNumber ?? null,
      deletedAt: null,
      status: 'active',
      currentTenantId: null,
      updatedAt: new Date(),
    })
    .where(eq(users.id, id))
    .returning({
      id: users.id, email: users.email, fullName: users.fullName,
      status: users.status,
    })

  const caller = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
    columns: { currentTenantId: true },
  })
  if (caller?.currentTenantId) {
    await recordAudit(c, caller.currentTenantId, {
      action: 'user.restore',
      module: 'umas',
      recordId: id,
      newValues: { email: body.email },
    })
  }

  return c.json({
    user: restored,
    message: 'Akun dipulihkan. Tambahkan kembali ke company lewat POST /api/members.',
  })
})

usersRouter.get('/:id', async (c) => {
  const authUser = c.get('user')
  const { id } = c.req.param()

  if (!(await canManageTarget(authUser, id))) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const user = await db.query.users.findFirst({
    where: and(eq(users.id, id), notDeletedUser),
    columns: {
      id: true, email: true, fullName: true, phoneNumber: true, avatarUrl: true,
      employeeId: true, jobTitle: true, department: true, role: true, status: true,
      dateOfBirth: true, ktpNumber: true, address: true, createdAt: true,
      currentTenantId: true,
    },
  })

  if (!user) {
    return c.json({ error: 'User not found' }, 404)
  }

  // Memberships drive per-person tenant display (e.g. ID card logo):
  // a user with no membership gets no tenant (placeholder), otherwise
  // their own tenant — never the viewer's active tenant.
  // membershipId = id baris tenant_members, dibutuhkan FE untuk
  // "Remove from Tenant" (id tenant TIDAK bisa dipakai menghapus membership).
  const memberships = await db
    .select({
      membershipId: tenantMembers.id,
      id: tenants.id,
      name: tenants.name,
      logoUrl: tenants.logoUrl,
      role: tenantMembers.role,
    })
    .from(tenantMembers)
    .innerJoin(tenants, eq(tenantMembers.tenantId, tenants.id))
    .where(and(eq(tenantMembers.userId, id), isNull(tenantMembers.deletedAt), isNull(tenants.deletedAt)))

  return c.json({ user, tenants: memberships })
})

usersRouter.patch('/:id', validate(updateProfileSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const { id } = c.req.param()

  if (!(await canManageTarget(authUser, id))) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const body = getValidated<typeof updateProfileSchema>(c, 'json')!

  if (body.email) {
    const taken = await db.query.users.findFirst({
      where: and(eq(users.email, body.email), notDeletedUser),
    })
    if (taken && taken.id !== id) {
      return c.json({ error: 'Email sudah terdaftar' }, 409)
    }
  }

  const split = splitProfileDates(body)
  if ('error' in split) return c.json({ error: split.error }, 400)

  // Self-edit tidak boleh mengubah status sendiri (anti self-suspend/reactivate).
  if (id === authUser.id) delete split.rest.status

  const [updated] = await db
    .update(users)
    .set({
      ...split.rest,
      ...(split.dateOfBirth !== undefined ? { dateOfBirth: split.dateOfBirth } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(users.id, id), notDeletedUser))
    .returning({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      phoneNumber: users.phoneNumber,
      avatarUrl: users.avatarUrl,
      employeeId: users.employeeId, jobTitle: users.jobTitle,
      department: users.department, role: users.role, status: users.status,
    })

  if (!updated) {
    return c.json({ error: 'User not found' }, 404)
  }

  // Audit sensitive profile mutations (role/status changes). Resolve the
  // active tenant from the caller's record; hub-level edits without a
  // tenant context are skipped (nothing to scope the entry to).
  const caller = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
    columns: { currentTenantId: true },
  })
  const auditTenantId = caller?.currentTenantId ?? null
  if (auditTenantId && (updated.role || updated.status)) {
    await recordAudit(c, auditTenantId, {
      action: 'user.profile.update',
      module: 'umas',
      recordId: id,
      newValues: { role: updated.role, status: updated.status },
    })
  }

  return c.json({ user: updated })
})

usersRouter.delete('/:id', async (c) => {
  const authUser = c.get('user')
  const { id } = c.req.param()

  if (id === authUser.id) {
    return c.json({ error: 'Use DELETE /me to delete your own account' }, 403)
  }

  if (!(await canManageTarget(authUser, id))) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  // Satu transaksi: cabut sesi, hapus membership + RBAC grant dari SEMUA
  // tenant, anonimisasi PII, baru tandai deleted_at. Kalau hanya set
  // deleted_at, baris tenant_members tetap hidup dan akun muncul lagi
  // sebagai ghost member di halaman Company.
  let result: Awaited<ReturnType<typeof deprovisionUser>> = null
  try {
    result = await deprovisionUser(id)
  } catch (err) {
    if (err instanceof SoleOwnerError) {
      return c.json({ error: 'Transfer kepemilikan company terlebih dahulu', tenantIds: err.tenantIds }, 409)
    }
    throw err
  }
  if (!result) {
    return c.json({ error: 'User not found' }, 404)
  }

  // Audit: scope ke tenant terakhir si target, kalau tidak ada pakai
  // tenant aktif si pemanggil. Membership target sudah dihapus di atas,
  // jadi pakai snapshot tenantIds dari hasil deprovision.
  const callerRow = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
    columns: { currentTenantId: true },
  })
  const auditTenantId = result.tenantIds[0] ?? callerRow?.currentTenantId ?? null
  if (auditTenantId) {
    await recordAudit(c, auditTenantId, {
      action: 'user.delete',
      module: 'umas',
      recordId: id,
      oldValues: { email: result.previousEmail, status: result.previousStatus },
      newValues: { status: 'inactive', tenantsRevoked: result.tenantIds.length },
    })
  }

  return c.json({ message: 'User deleted', tenantsRevoked: result.tenantIds.length })
})

export default usersRouter
