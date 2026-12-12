import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, inArray } from 'drizzle-orm'
import { db } from '../../../db'
import {
  catalogAmenityGroups,
  catalogAmenityGroupItems,
  catalogAmenities,
  catalogItemAmenityGroups,
} from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const groupsRouter = new Hono<{ Variables: Variables }>()
groupsRouter.use('*', authMiddleware)
groupsRouter.use('*', tenantMiddleware)
groupsRouter.use('*', platformScopeGuard('/api/catalog/amenity-groups', (c) => c.json({ groups: [] })))
groupsRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const groupSchema = z.object({
  name: z.string().min(1).max(150),
  code: z.string().max(50).optional().nullable(),
  description: z.string().optional().nullable(),
  amenityIds: z.array(z.string().uuid()).default([]),
})

async function enrich(tenantId: string) {
  const groups = await db.query.catalogAmenityGroups.findMany({
    where: eq(catalogAmenityGroups.tenantId, tenantId),
    orderBy: (f, { asc }) => [asc(f.name)],
  })
  if (groups.length === 0) return []
  const groupIds = groups.map((g) => g.id)
  const [links, usage] = await Promise.all([
    db.query.catalogAmenityGroupItems.findMany({
      where: and(eq(catalogAmenityGroupItems.tenantId, tenantId), inArray(catalogAmenityGroupItems.groupId, groupIds)),
    }),
    db.query.catalogItemAmenityGroups.findMany({
      where: and(eq(catalogItemAmenityGroups.tenantId, tenantId), inArray(catalogItemAmenityGroups.groupId, groupIds)),
    }),
  ])
  const amenityIds = [...new Set(links.map((l) => l.amenityId))]
  const amenityRows = amenityIds.length > 0
    ? await db.query.catalogAmenities.findMany({ where: inArray(catalogAmenities.id, amenityIds) })
    : []
  const amenityMap = new Map(amenityRows.map((a) => [a.id, a]))
  const byGroup = new Map<string, typeof amenityRows>()
  for (const l of links) {
    const a = amenityMap.get(l.amenityId)
    if (!a) continue
    const list = byGroup.get(l.groupId) ?? []
    list.push(a)
    byGroup.set(l.groupId, list)
  }
  const itemCount = new Map<string, number>()
  for (const u of usage) itemCount.set(u.groupId, (itemCount.get(u.groupId) ?? 0) + 1)

  return groups.map((g) => ({
    ...g,
    amenities: byGroup.get(g.id) ?? [],
    itemCount: itemCount.get(g.id) ?? 0,
  }))
}

async function validateAmenities(tenantId: string, ids: string[]) {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return
  const owned = await db
    .select({ id: catalogAmenities.id })
    .from(catalogAmenities)
    .where(and(eq(catalogAmenities.tenantId, tenantId), inArray(catalogAmenities.id, unique)))
  if (owned.length !== unique.length) throw new Error('Sebagian amenity tidak ditemukan untuk tenant ini')
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
async function replaceAmenities(tx: Tx, tenantId: string, groupId: string, ids: string[]) {
  await tx.delete(catalogAmenityGroupItems).where(
    and(eq(catalogAmenityGroupItems.groupId, groupId), eq(catalogAmenityGroupItems.tenantId, tenantId)),
  )
  const unique = [...new Set(ids)]
  if (unique.length > 0) {
    await tx.insert(catalogAmenityGroupItems).values(
      unique.map((amenityId) => ({ tenantId, groupId, amenityId })),
    )
  }
}

groupsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  return c.json({ groups: await enrich(tenant.tenantId) })
})

groupsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const group = (await enrich(tenant.tenantId)).find((g) => g.id === id)
  if (!group) return c.json({ error: 'Group not found' }, 404)
  return c.json({ group })
})

groupsRouter.post('/', validate(groupSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof groupSchema>(c, 'json')!
  try {
    await validateAmenities(tenant.tenantId, body.amenityIds)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Group tidak valid' }, 400)
  }
  const created = await db.transaction(async (tx) => {
    const [row] = await tx.insert(catalogAmenityGroups).values({
      tenantId: tenant.tenantId,
      name: body.name,
      code: body.code ?? null,
      description: body.description ?? null,
    }).returning()
    await replaceAmenities(tx, tenant.tenantId, row.id, body.amenityIds)
    return row
  })
  const group = (await enrich(tenant.tenantId)).find((g) => g.id === created.id)
  return c.json({ group }, 201)
})

groupsRouter.patch('/:id', validate(groupSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof groupSchema>(c, 'json')!
  const existing = await db.query.catalogAmenityGroups.findFirst({
    where: and(eq(catalogAmenityGroups.id, id), eq(catalogAmenityGroups.tenantId, tenant.tenantId)),
  })
  if (!existing) return c.json({ error: 'Group not found' }, 404)
  if (body.amenityIds) {
    try {
      await validateAmenities(tenant.tenantId, body.amenityIds)
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'Group tidak valid' }, 400)
    }
  }
  await db.transaction(async (tx) => {
    await tx.update(catalogAmenityGroups).set({
      name: body.name,
      code: body.code !== undefined ? body.code : undefined,
      description: body.description !== undefined ? body.description : undefined,
      updatedAt: new Date(),
    }).where(and(eq(catalogAmenityGroups.id, id), eq(catalogAmenityGroups.tenantId, tenant.tenantId)))
    if (body.amenityIds !== undefined) await replaceAmenities(tx, tenant.tenantId, id, body.amenityIds)
  })
  const group = (await enrich(tenant.tenantId)).find((g) => g.id === id)
  return c.json({ group })
})

groupsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  await db.delete(catalogItemAmenityGroups).where(
    and(eq(catalogItemAmenityGroups.groupId, id), eq(catalogItemAmenityGroups.tenantId, tenant.tenantId)),
  )
  const deleted = await db.delete(catalogAmenityGroups).where(
    and(eq(catalogAmenityGroups.id, id), eq(catalogAmenityGroups.tenantId, tenant.tenantId)),
  ).returning({ id: catalogAmenityGroups.id })
  if (deleted.length === 0) return c.json({ error: 'Group not found' }, 404)
  return c.json({ ok: true })
})

export default groupsRouter
