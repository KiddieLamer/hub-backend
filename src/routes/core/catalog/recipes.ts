import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, inArray } from 'drizzle-orm'
import { db } from '../../../db'
import {
  catalogRecipes,
  catalogRecipeLines,
  catalogItems,
  assets,
} from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

const recipesRouter = new Hono<{ Variables: Variables }>()
recipesRouter.use('*', authMiddleware)
recipesRouter.use('*', tenantMiddleware)
recipesRouter.use('*', platformScopeGuard('/api/catalog/recipes', (c) => c.json({ recipes: [] })))
recipesRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const lineSchema = z.object({
  componentType: z.enum(['asset', 'manual', 'suggested']).default('asset'),
  assetId: z.string().uuid().optional().nullable(),
  manualName: z.string().max(255).optional().nullable(),
  manualCategory: z.string().max(100).optional().nullable(),
  manualUnit: z.string().max(50).optional().nullable(),
  manualUnitCost: z.number().min(0).optional(),
  quantity: z.number().min(0).default(1),
  quantityUnit: z.string().max(50).optional(),
  notes: z.string().optional().nullable(),
})

const recipeSchema = z.object({
  productId: z.string().uuid(),
  name: z.string().min(1).max(255),
  outputQty: z.number().positive().default(1),
  outputUnit: z.string().max(50).default('pcs'),
  recipeMode: z.enum(['active', 'draft', 'rd']).default('active'),
  isActive: z.boolean().default(true),
  linkedTo: z.string().uuid().optional().nullable(),
  notes: z.string().optional().nullable(),
  lines: z.array(lineSchema).default([]),
})

async function validateRefs(tenantId: string, body: z.infer<typeof recipeSchema>) {
  const item = await db.query.catalogItems.findFirst({
    where: and(eq(catalogItems.id, body.productId), eq(catalogItems.tenantId, tenantId)),
    columns: { id: true },
  })
  if (!item) throw new Error('Menu produk tidak ditemukan')

  const assetIds = body.lines.map((l) => l.assetId).filter(Boolean) as string[]
  if (assetIds.length > 0) {
    const owned = await db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.tenantId, tenantId), inArray(assets.id, assetIds)))
    if (owned.length !== new Set(assetIds).size) throw new Error('Sebagian asset komponen tidak ditemukan')
  }
}

async function enrich(tenantId: string) {
  const recipes = await db.query.catalogRecipes.findMany({
    where: eq(catalogRecipes.tenantId, tenantId),
    orderBy: (f, { desc }) => [desc(f.createdAt)],
  })
  if (recipes.length === 0) return []

  const recipeIds = recipes.map((r) => r.id)
  const lines = await db.query.catalogRecipeLines.findMany({
    where: and(eq(catalogRecipeLines.tenantId, tenantId), inArray(catalogRecipeLines.recipeId, recipeIds)),
  })
  const assetIds = [...new Set(lines.map((l) => l.assetId).filter(Boolean) as string[])]
  const itemIds = [...new Set(recipes.map((r) => r.productId))]
  const [assetRows, itemRows] = await Promise.all([
    assetIds.length > 0
      ? db.select().from(assets).where(inArray(assets.id, assetIds))
      : Promise.resolve([]),
    db.select().from(catalogItems).where(inArray(catalogItems.id, itemIds)),
  ])
  const assetMap = new Map(assetRows.map((a) => [a.id, a]))
  const itemMap = new Map(itemRows.map((i) => [i.id, i]))
  const linesByRecipe = new Map<string, typeof lines>()
  for (const line of lines) {
    const list = linesByRecipe.get(line.recipeId) ?? []
    list.push(line)
    linesByRecipe.set(line.recipeId, list)
  }

  return recipes.map((r) => {
    const ls = linesByRecipe.get(r.id) ?? []
    const detailed = ls.map((l) => {
      const asset = l.assetId ? assetMap.get(l.assetId) : undefined
      const unitCost = asset ? Number(asset.purchaseCost ?? 0) : Number(l.manualUnitCost ?? 0)
      const lineCost = Number(l.quantity) * unitCost
      return {
        ...l,
        assetName: asset?.name ?? null,
        unitCost,
        lineCost,
      }
    })
    const batchCost = detailed.reduce((sum, l) => sum + l.lineCost, 0)
    const hpp = batchCost / Number(r.outputQty || 1)
    const price = Number(itemMap.get(r.productId)?.price ?? 0)
    const margin = price > 0 ? ((price - hpp) / price) * 100 : 0
    const status = r.recipeMode === 'rd' || r.recipeMode === 'draft'
      ? 'R&D'
      : margin >= 30 ? 'Healthy' : margin >= 0 ? 'Low' : 'Loss'
    return {
      ...r,
      menuName: itemMap.get(r.productId)?.name ?? '',
      price,
      lines: detailed.map((l) => ({ ...l, contribution: batchCost > 0 ? (l.lineCost / batchCost) * 100 : 0 })),
      componentCount: detailed.length,
      hpp,
      batchCost,
      margin,
      status,
    }
  })
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function replaceLines(tx: Tx, tenantId: string, recipeId: string, lines: z.infer<typeof lineSchema>[]) {
  await tx.delete(catalogRecipeLines).where(
    and(eq(catalogRecipeLines.recipeId, recipeId), eq(catalogRecipeLines.tenantId, tenantId)),
  )
  if (lines.length === 0) return
  await tx.insert(catalogRecipeLines).values(
    lines.map((l) => ({
      tenantId,
      recipeId,
      componentType: l.componentType,
      assetId: l.assetId ?? null,
      manualName: l.manualName ?? null,
      manualCategory: l.manualCategory ?? null,
      manualUnit: l.manualUnit ?? 'pcs',
      manualUnitCost: l.manualUnitCost != null ? String(l.manualUnitCost) : '0.00',
      quantity: String(l.quantity),
      quantityUnit: l.quantityUnit ?? 'pcs',
      notes: l.notes ?? null,
    })),
  )
}

/** Propagasi otomatis: perubahan parent ditimpa ke semua child (rekursif). */
async function propagate(tenantId: string, parentId: string, payload: z.infer<typeof recipeSchema>, visited = new Set<string>()) {
  if (visited.has(parentId)) return
  visited.add(parentId)
  const children = await db.query.catalogRecipes.findMany({
    where: and(eq(catalogRecipes.tenantId, tenantId), eq(catalogRecipes.linkedTo, parentId)),
    columns: { id: true, productId: true, name: true },
  })
  for (const child of children) {
    await db.transaction(async (tx) => {
      await tx.update(catalogRecipes).set({
        outputQty: String(payload.outputQty),
        outputUnit: payload.outputUnit,
        recipeMode: payload.recipeMode,
        isActive: payload.isActive,
        notes: payload.notes ?? null,
        updatedAt: new Date(),
      }).where(and(eq(catalogRecipes.id, child.id), eq(catalogRecipes.tenantId, tenantId)))
      await replaceLines(tx, tenantId, child.id, payload.lines)
    })
    await propagate(tenantId, child.id, payload, visited)
  }
}

recipesRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  return c.json({ recipes: await enrich(tenant.tenantId) })
})

recipesRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const all = await enrich(tenant.tenantId)
  const recipe = all.find((r) => r.id === id)
  if (!recipe) return c.json({ error: 'Recipe not found' }, 404)
  return c.json({ recipe })
})

recipesRouter.post('/', validate(recipeSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof recipeSchema>(c, 'json')!
  try {
    await validateRefs(tenant.tenantId, body)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Recipe tidak valid' }, 400)
  }
  const created = await db.transaction(async (tx) => {
    const [row] = await tx.insert(catalogRecipes).values({
      ...body,
      tenantId: tenant.tenantId,
      linkedTo: body.linkedTo ?? null,
      outputQty: String(body.outputQty),
    }).returning()
    await replaceLines(tx, tenant.tenantId, row.id, body.lines)
    return row
  })
  const all = await enrich(tenant.tenantId)
  return c.json({ recipe: all.find((r) => r.id === created.id) }, 201)
})

recipesRouter.patch('/:id', validate(recipeSchema.partial(), 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof recipeSchema>(c, 'json')!
  const existing = await db.query.catalogRecipes.findFirst({
    where: and(eq(catalogRecipes.id, id), eq(catalogRecipes.tenantId, tenant.tenantId)),
  })
  if (!existing) return c.json({ error: 'Recipe not found' }, 404)

  const merged = { ...existing, ...body } as z.infer<typeof recipeSchema>
  try {
    await validateRefs(tenant.tenantId, merged)
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Recipe tidak valid' }, 400)
  }

  await db.transaction(async (tx) => {
    await tx.update(catalogRecipes).set({
      productId: body.productId,
      name: body.name,
      outputQty: body.outputQty !== undefined ? String(body.outputQty) : undefined,
      outputUnit: body.outputUnit,
      recipeMode: body.recipeMode,
      isActive: body.isActive,
      notes: body.notes ?? null,
      updatedAt: new Date(),
    }).where(and(eq(catalogRecipes.id, id), eq(catalogRecipes.tenantId, tenant.tenantId)))
    if (body.lines !== undefined) await replaceLines(tx, tenant.tenantId, id, body.lines)
  })

  if (body.lines !== undefined || body.outputQty !== undefined || body.outputUnit !== undefined) {
    await propagate(tenant.tenantId, id, merged)
  }
  const all = await enrich(tenant.tenantId)
  return c.json({ recipe: all.find((r) => r.id === id) })
})

recipesRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  await db.update(catalogRecipes)
    .set({ linkedTo: null })
    .where(and(eq(catalogRecipes.linkedTo, id), eq(catalogRecipes.tenantId, tenant.tenantId)))
  const deleted = await db.delete(catalogRecipes)
    .where(and(eq(catalogRecipes.id, id), eq(catalogRecipes.tenantId, tenant.tenantId)))
    .returning({ id: catalogRecipes.id })
  if (deleted.length === 0) return c.json({ error: 'Recipe not found' }, 404)
  return c.json({ ok: true })
})

recipesRouter.post('/:id/copy', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const source = await db.query.catalogRecipes.findFirst({
    where: and(eq(catalogRecipes.id, id), eq(catalogRecipes.tenantId, tenant.tenantId)),
  })
  if (!source) return c.json({ error: 'Recipe not found' }, 404)
  const lines = await db.query.catalogRecipeLines.findMany({
    where: and(eq(catalogRecipeLines.recipeId, id), eq(catalogRecipeLines.tenantId, tenant.tenantId)),
  })
  const created = await db.transaction(async (tx) => {
    const [row] = await tx.insert(catalogRecipes).values({
      tenantId: tenant.tenantId,
      productId: source.productId,
      name: `${source.name} (copy)`,
      outputQty: source.outputQty,
      outputUnit: source.outputUnit,
      recipeMode: source.recipeMode,
      isActive: false,
      linkedTo: null,
      notes: source.notes,
    }).returning()
    if (lines.length > 0) {
      await tx.insert(catalogRecipeLines).values(lines.map((l) => ({
        tenantId: tenant.tenantId,
        recipeId: row.id,
        componentType: l.componentType,
        assetId: l.assetId,
        manualName: l.manualName,
        manualCategory: l.manualCategory,
        manualUnit: l.manualUnit,
        manualUnitCost: l.manualUnitCost,
        quantity: l.quantity,
        quantityUnit: l.quantityUnit,
        notes: l.notes,
      })))
    }
    return row
  })
  const all = await enrich(tenant.tenantId)
  return c.json({ recipe: all.find((r) => r.id === created.id) }, 201)
})

const linkSchema = z.object({ linkedTo: z.string().uuid().nullable() })
recipesRouter.patch('/:id/link', validate(linkSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof linkSchema>(c, 'json')!
  if (body.linkedTo === id) return c.json({ error: 'Recipe tidak bisa di-link ke dirinya sendiri' }, 400)
  if (body.linkedTo) {
    const target = await db.query.catalogRecipes.findFirst({
      where: and(eq(catalogRecipes.id, body.linkedTo), eq(catalogRecipes.tenantId, tenant.tenantId)),
      columns: { id: true },
    })
    if (!target) return c.json({ error: 'Recipe induk tidak ditemukan' }, 404)
  }
  const [updated] = await db.update(catalogRecipes)
    .set({ linkedTo: body.linkedTo, updatedAt: new Date() })
    .where(and(eq(catalogRecipes.id, id), eq(catalogRecipes.tenantId, tenant.tenantId)))
    .returning()
  if (!updated) return c.json({ error: 'Recipe not found' }, 404)
  const all = await enrich(tenant.tenantId)
  return c.json({ recipe: all.find((r) => r.id === id) })
})

const bulkSchema = z.array(recipeSchema).min(1).max(200)
recipesRouter.post('/bulk', validate(bulkSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof bulkSchema>(c, 'json')!
  for (const row of body) {
    try {
      await validateRefs(tenant.tenantId, row)
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'Data bulk tidak valid' }, 400)
    }
  }
  let created = 0
  for (const row of body) {
    await db.transaction(async (tx) => {
      const [r] = await tx.insert(catalogRecipes).values({
        ...row,
        tenantId: tenant.tenantId,
        linkedTo: null,
        outputQty: String(row.outputQty),
      }).returning()
      await replaceLines(tx, tenant.tenantId, r.id, row.lines)
    })
    created++
  }
  return c.json({ created })
})

export default recipesRouter
