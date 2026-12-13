import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, ne, isNull, count } from 'drizzle-orm'
import { db } from '../../db'
import { tenants, tenantMembers, users, financeTaxCodes } from '../../db/schema'
import { TENANT_CATEGORIES, normalizeCategory, seedTenantTemplate } from '../../lib/tenant-templates'
import { authMiddleware, type Variables as AuthVariables } from '../../middleware/auth'
import { requireHubAdmin } from '../../middleware/platform'
import { parsePagination, paginated } from '../../lib/pagination'
import { recordAudit } from '../../lib/audit'
import { validate, getValidated } from '../../middleware/validate'

type Variables = AuthVariables & {
  tenant: { tenantId: string; tenantRole: string }
}

const tenantsRouter = new Hono<{ Variables: Variables }>()

const createTenantSchema = z.object({
  name: z.string().min(2).max(255),
  slug: z.string().min(2).max(100).regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens'),
  website: z.string().url().optional(),
  customDomain: z.string().optional(),
  phoneNumber: z.string().max(20).optional(),
  email: z.string().email().optional(),
  address: z.string().optional(),
  taxId: z.string().max(50).optional(),
  logoUrl: z.string().optional(),
  docLayout: z.enum(['light', 'boxed', 'bold', 'striped', 'bubble', 'wave', 'folder']).optional(),
  docPrimaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Warna utama harus hex #RRGGBB').optional(),
  docSecondaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Warna sekunder harus hex #RRGGBB').optional(),
  docTagline: z.string().max(255).nullable().optional(),
  docFooter: z.string().max(1000).nullable().optional(),
  gmapLink: z.string().optional(),
  gdriveLink: z.string().optional(),
  tiktokUrl: z.string().url().optional().nullable(),
  instagramUrl: z.string().url().optional().nullable(),
  facebookUrl: z.string().url().optional().nullable(),
  youtubeUrl: z.string().url().optional().nullable(),
  xUrl: z.string().url().optional().nullable(),
  threadsUrl: z.string().url().optional().nullable(),
  category: z.enum(TENANT_CATEGORIES).optional().default('umum'),
})

const updateTenantSchema = z.object({
  name: z.string().min(2).max(255).optional(),
  slug: z.string().min(2).max(100).regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens').optional(),
  website: z.string().url().optional(),
  customDomain: z.string().optional(),
  phoneNumber: z.string().max(20).optional(),
  email: z.string().email().optional(),
  address: z.string().optional(),
  taxId: z.string().max(50).optional(),
  bankName: z.string().max(100).optional().nullable(),
  bankAccountNumber: z.string().max(50).optional().nullable(),
  logoUrl: z.string().optional(),
  docLayout: z.enum(['light', 'boxed', 'bold', 'striped', 'bubble', 'wave', 'folder']).optional(),
  docPrimaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Warna utama harus hex #RRGGBB').optional(),
  docSecondaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Warna sekunder harus hex #RRGGBB').optional(),
  docTagline: z.string().max(255).nullable().optional(),
  docFooter: z.string().max(1000).nullable().optional(),
  defaultSaleTaxId: z.string().uuid().nullable().optional(),
  defaultPurchaseTaxId: z.string().uuid().nullable().optional(),
  quotationValidityDays: z.number().int().min(0).max(365).optional(),
  saleWarningsEnabled: z.boolean().optional(),
  lockConfirmedSales: z.boolean().optional(),
  showMargins: z.boolean().optional(),
  gmapLink: z.string().optional(),
  gdriveLink: z.string().optional(),
  tiktokUrl: z.string().url().optional().nullable(),
  instagramUrl: z.string().url().optional().nullable(),
  facebookUrl: z.string().url().optional().nullable(),
  youtubeUrl: z.string().url().optional().nullable(),
  xUrl: z.string().url().optional().nullable(),
  threadsUrl: z.string().url().optional().nullable(),
  approvalThreshold: z.number().int().min(0).optional(),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
  // Vertikal tenant = category existing (template role/posisi); lihat
  // docs/ranpo-hub-wave-d-flow.md P2-d (bukan kolom vertical_code baru).
  category: z.enum(TENANT_CATEGORIES).optional(),
})

tenantsRouter.use('*', authMiddleware)

tenantsRouter.get('/', async (c) => {
  const user = c.get('user')

  const memberships = await db.query.tenantMembers.findMany({
    where: eq(tenantMembers.userId, user.id),
  })

  // Company yang sudah diarsipkan tidak boleh muncul di picker / switch.
  const allTenants = await db.query.tenants.findMany({
    where: isNull(tenants.deletedAt),
  })

  const result = allTenants
    .filter((t) => {
      if (user.platformRole === 'hub-admin') return true
      return memberships.some((m) => m.tenantId === t.id)
    })
    .map((t) => {
      const membership = memberships.find((m) => m.tenantId === t.id)
      return {
        id: t.id,
        name: t.name,
        slug: t.slug,
        logoUrl: t.logoUrl,
        plan: t.plan,
        status: t.status,
        role: membership?.role || (user.platformRole === 'hub-admin' ? 'hub-admin' : null),
      }
    })

  return c.json({ tenants: result })
})

tenantsRouter.get('/all', requireHubAdmin, async (c) => {
  const pagination = parsePagination(c)
  // Default: hanya company aktif. Hub-admin bisa meminta arsip dengan
  // ?includeArchived=true (mis. untuk halaman Arsip / restore nanti).
  const includeArchived = c.req.query('includeArchived') === 'true'
  const where = includeArchived ? undefined : isNull(tenants.deletedAt)

  const [allTenants, [{ value: total }]] = await Promise.all([
    db.query.tenants.findMany({
      where,
      orderBy: (tenants, { desc }) => [desc(tenants.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(tenants).where(where),
  ])

  return c.json(paginated('tenants', allTenants, Number(total), pagination))
})

tenantsRouter.post('/', requireHubAdmin, validate(createTenantSchema, 'json'), async (c) => {
  const body = getValidated<typeof createTenantSchema>(c, 'json')!

  const existing = await db.query.tenants.findFirst({
    where: eq(tenants.slug, body.slug),
  })

  if (existing) {
    return c.json({ error: 'Slug already taken' }, 409)
  }

  // Shared-schema model: isolasi lewat kolom tenant_id di tabel terkait,
  // bukan schema PostgreSQL terpisah per tenant.
  const [tenant] = await db.insert(tenants).values({
    ...body,
  }).returning()

  // Seed industry template: roles + positions + default mapping.
  await seedTenantTemplate(tenant.id, body.category)

  await recordAudit(c, tenant.id, {
    action: 'tenant.create',
    module: 'tenants',
    recordId: tenant.id,
    newValues: { name: tenant.name, slug: tenant.slug, category: tenant.category },
  })

  return c.json({ tenant }, 201)
})

// Backfill industry template into an existing tenant (hub-admin only).
// Idempotent: existing roles/positions (by name) are skipped, never overwritten.
tenantsRouter.post('/:id/seed-template', requireHubAdmin, async (c) => {
  const { id } = c.req.param()
  const raw = await c.req.json().catch(() => ({}))
  const parsed = z.object({ category: z.enum(TENANT_CATEGORIES).optional() }).parse(raw)

  const tenant = await db.query.tenants.findFirst({
    where: and(eq(tenants.id, id), isNull(tenants.deletedAt)),
  })
  if (!tenant) {
    return c.json({ error: 'Tenant not found' }, 404)
  }

  const category = parsed.category ?? normalizeCategory((tenant as { category?: string }).category)
  const result = await seedTenantTemplate(id, category)

  return c.json({ tenantId: id, ...result })
})

tenantsRouter.get('/current', async (c) => {
  const authUser = c.get('user')
  const user = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
    columns: { currentTenantId: true },
  })

  if (!user?.currentTenantId) {
    return c.json({ error: 'No tenant selected' }, 400)
  }

  const tenant = await db.query.tenants.findFirst({
    where: and(eq(tenants.id, user.currentTenantId), isNull(tenants.deletedAt)),
  })

  if (!tenant) {
    return c.json({ error: 'Tenant not found' }, 404)
  }

  const membership = await db.query.tenantMembers.findFirst({
    where: and(
      eq(tenantMembers.userId, authUser.id),
      eq(tenantMembers.tenantId, tenant.id),
    ),
  })

  return c.json({ tenant, role: membership?.role || 'member' })
})

tenantsRouter.patch('/current', validate(updateTenantSchema, 'json'), async (c) => {
  const authUser = c.get('user')
  const user = await db.query.users.findFirst({
    where: eq(users.id, authUser.id),
    columns: { currentTenantId: true },
  })

  if (!user?.currentTenantId) {
    return c.json({ error: 'No tenant selected' }, 400)
  }

  const membership = await db.query.tenantMembers.findFirst({
    where: and(
      eq(tenantMembers.userId, authUser.id),
      eq(tenantMembers.tenantId, user.currentTenantId),
    ),
  })

  const isHubAdmin = authUser.platformRole === 'hub-admin'
  const canUpdate = isHubAdmin || (membership && ['owner', 'admin'].includes(membership.role))

  if (!canUpdate) {
    return c.json({ error: 'Insufficient permissions' }, 403)
  }

  const body = getValidated<typeof updateTenantSchema>(c, 'json')!

  for (const [field, taxId] of [['defaultSaleTaxId', body.defaultSaleTaxId], ['defaultPurchaseTaxId', body.defaultPurchaseTaxId]] as const) {
    if (taxId) {
      const [tax] = await db.select({ id: financeTaxCodes.id }).from(financeTaxCodes)
        .where(and(eq(financeTaxCodes.id, taxId), eq(financeTaxCodes.tenantId, user.currentTenantId)))
        .limit(1)
      if (!tax) return c.json({ error: `${field} tidak ditemukan di tenant ini` }, 400)
    }
  }

  const [updated] = await db
    .update(tenants)
    .set({ ...body, updatedAt: new Date() })
    .where(and(eq(tenants.id, user.currentTenantId), isNull(tenants.deletedAt)))
    .returning()

  if (!updated) {
    return c.json({ error: 'Tenant tidak aktif atau sudah diarsipkan' }, 404)
  }

  return c.json({ tenant: updated })
})

const switchTenantSchema = z.object({
  tenantId: z.string().uuid(),
})
tenantsRouter.post('/switch', validate(switchTenantSchema, 'json'), async (c) => {
  const user = c.get('user')
  const body = getValidated<typeof switchTenantSchema>(c, 'json')!

  const tenant = await db.query.tenants.findFirst({
    where: and(eq(tenants.id, body.tenantId), isNull(tenants.deletedAt)),
  })
  if (!tenant) {
    return c.json({ error: 'Tenant not found' }, 404)
  }

  const membership = await db.query.tenantMembers.findFirst({
    where: and(
      eq(tenantMembers.userId, user.id),
      eq(tenantMembers.tenantId, body.tenantId),
    ),
  })

  if (!membership && user.platformRole !== 'hub-admin') {
    return c.json({ error: 'Access denied' }, 403)
  }

  await db.update(users)
    .set({ currentTenantId: body.tenantId })
    .where(eq(users.id, user.id))

  return c.json({ tenantId: body.tenantId, role: membership?.role || 'hub-admin' })
})

tenantsRouter.delete('/:id', requireHubAdmin, async (c) => {
  const { id } = c.req.param()

  const tenant = await db.query.tenants.findFirst({
    where: and(eq(tenants.id, id), isNull(tenants.deletedAt)),
  })
  if (!tenant) {
    return c.json({ error: 'Tenant not found' }, 404)
  }
  if (tenant.isPlatformTenant) {
    return c.json({ error: 'Company platform tidak bisa diarsipkan' }, 400)
  }

  // SOFT DELETE. Versi lama melakukan hard delete: 39 tabel punya
  // tenant_id ON DELETE CASCADE, jadi satu klik menghapus invoice, payroll,
  // absensi, client, project, dan system_audit_logs company itu secara
  // permanen. Sekarang baris tenant tetap ada sebagai arsip.
  //
  // Yang berubah:
  //  - status = 'inactive' → tenantMiddleware memblokir user biasa
  //  - deletedAt terisi → semua list endpoint menyembunyikannya
  //  - membership SENGAJA dipertahankan supaya company bisa dipulihkan
  //  - slug SENGAJA dipertahankan (unique) supaya tidak ada company baru
  //    yang diam-diam mengambil identitas arsip; untuk memakai ulang slug,
  //    admin harus rename arsipnya dulu.
  const now = new Date()
  await db
    .update(tenants)
    .set({ deletedAt: now, status: 'inactive', updatedAt: now })
    .where(eq(tenants.id, id))

  // Audit sekarang benar-benar tercatat: baris tenant masih ada, sehingga
  // FK system_audit_logs.tenant_id tidak lagi gagal (dulu error 23503
  // ditelan recordAudit secara silent).
  await recordAudit(c, id, {
    action: 'tenant.delete',
    module: 'tenants',
    recordId: id,
    oldValues: { name: tenant.name, slug: tenant.slug, status: tenant.status },
    newValues: { status: 'inactive', softDelete: true },
  })

  return c.json({
    success: true,
    archived: true,
    message: 'Company diarsipkan. Data bisnis tetap disimpan dan bisa dipulihkan oleh platform admin.',
  })
})

// Rename company (termasuk yang diarsipkan) — hub-admin only. Ini jalur
// resmi untuk membebaskan slug arsip sebelum dipakai company baru: slug
// arsip sengaja tetap terkunci (unique) supaya identitasnya tidak diam-diam
// diambil, admin rename dulu di sini lalu buat company baru dengan slug itu.
const renameTenantSchema = z
  .object({
    name: z.string().min(2).max(255).optional(),
    slug: z.string().min(2).max(100).regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens').optional(),
  })
  .refine((v) => v.name !== undefined || v.slug !== undefined, {
    message: 'Provide at least one of name or slug',
  })

tenantsRouter.patch('/:id', requireHubAdmin, validate(renameTenantSchema, 'json'), async (c) => {
  const { id } = c.req.param()
  const body = getValidated<typeof renameTenantSchema>(c, 'json')!

  // Tanpa filter deletedAt: justru company arsip yang paling butuh route ini.
  const tenant = await db.query.tenants.findFirst({
    where: eq(tenants.id, id),
  })
  if (!tenant) {
    return c.json({ error: 'Tenant not found' }, 404)
  }

  const patch: Partial<typeof tenants.$inferInsert> = { updatedAt: new Date() }
  if (body.name !== undefined) {
    patch.name = body.name
  }
  if (body.slug !== undefined && body.slug !== tenant.slug) {
    if (tenant.isPlatformTenant) {
      return c.json({ error: 'Slug company platform tidak bisa diubah' }, 400)
    }
    const taken = await db.query.tenants.findFirst({
      where: and(eq(tenants.slug, body.slug), ne(tenants.id, id)),
    })
    if (taken) {
      return c.json({ error: 'Slug already taken' }, 409)
    }
    patch.slug = body.slug
  }

  const [updated] = await db
    .update(tenants)
    .set(patch)
    .where(eq(tenants.id, id))
    .returning()

  await recordAudit(c, id, {
    action: 'tenant.update',
    module: 'tenants',
    recordId: id,
    oldValues: { name: tenant.name, slug: tenant.slug },
    newValues: { name: updated.name, slug: updated.slug },
  })

  return c.json({ tenant: updated })
})

// Pulihkan company arsip — kebalikan dari DELETE /:id (soft delete).
// Slug tidak perlu dicek ulang: strategi arsip menreserve slug miliknya,
// jadi restore selalu bersih.
tenantsRouter.post('/:id/restore', requireHubAdmin, async (c) => {
  const { id } = c.req.param()

  const tenant = await db.query.tenants.findFirst({
    where: eq(tenants.id, id),
  })
  if (!tenant || !tenant.deletedAt) {
    return c.json({ error: 'Archived company not found' }, 404)
  }

  const now = new Date()
  await db
    .update(tenants)
    .set({ deletedAt: null, status: 'active', updatedAt: now })
    .where(eq(tenants.id, id))

  await recordAudit(c, id, {
    action: 'tenant.restore',
    module: 'tenants',
    recordId: id,
    oldValues: { status: tenant.status, deletedAt: tenant.deletedAt },
    newValues: { status: 'active', deletedAt: null },
  })

  return c.json({
    success: true,
    restored: true,
    message: 'Company dipulihkan dan aktif kembali.',
  })
})

tenantsRouter.get('/:id', async (c) => {
  const user = c.get('user')
  const { id } = c.req.param()

  const membership = await db.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.userId, user.id), eq(tenantMembers.tenantId, id)),
  })

  // Hub-admin punya bypass membership — konsisten dengan POST /switch dan
  // GET /all yang sama-sama terbuka untuknya. Hub-admin juga boleh melihat
  // company arsip: dibutuhkan untuk halaman Arsip/restore.
  if (!membership && user.platformRole !== 'hub-admin') {
    return c.json({ error: 'Access denied' }, 403)
  }

  const isHubAdmin = user.platformRole === 'hub-admin'
  const tenant = await db.query.tenants.findFirst({
    where: isHubAdmin
      ? eq(tenants.id, id)
      : and(eq(tenants.id, id), isNull(tenants.deletedAt)),
  })

  if (!tenant) {
    return c.json({ error: 'Tenant not found' }, 404)
  }

  return c.json({ tenant, role: membership?.role || 'hub-admin' })
})

export default tenantsRouter
