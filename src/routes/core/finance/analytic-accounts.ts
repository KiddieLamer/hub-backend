import { Hono } from 'hono'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db } from '../../../db'
import { analyticAccounts } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

/**
 * Master dimensi analitik tunggal (P1-reporting). Tanpa DELETE: nonaktifkan
 * lewat isActive agar histori journal_lines tidak kehilangan dimensinya
 * (FK set-null hanya berlaku bila baris benar-benar terhapus di DB).
 */
export const analyticAccountsRouter = new Hono<{ Variables: Variables }>()
analyticAccountsRouter.use('*', authMiddleware)
analyticAccountsRouter.use('*', tenantMiddleware)
analyticAccountsRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*' && c.req.method !== 'GET') {
    return c.json({ error: 'Tenant context required' }, 400)
  }
  await next()
})
analyticAccountsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

const analyticAccountSchema = z.object({
  code: z.string().trim().min(1).max(50),
  name: z.string().trim().min(1).max(255),
  isActive: z.boolean().default(true),
})

async function codeTaken(tenantId: string, code: string, excludeId?: string): Promise<boolean> {
  const rows = await db.query.analyticAccounts.findMany({
    where: and(eq(analyticAccounts.tenantId, tenantId), eq(analyticAccounts.code, code)),
    columns: { id: true },
  })
  return rows.some((r) => r.id !== excludeId)
}

analyticAccountsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  if (tenant.tenantId === '*') return c.json({ analyticAccounts: [], total: 0 })
  const rows = await db
    .select()
    .from(analyticAccounts)
    .where(eq(analyticAccounts.tenantId, tenant.tenantId))
    .orderBy(analyticAccounts.code)
  return c.json({ analyticAccounts: rows, total: rows.length })
})

analyticAccountsRouter.post('/', validate(analyticAccountSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof analyticAccountSchema>(c, 'json')!
  if (await codeTaken(tenant.tenantId, body.code)) {
    return c.json({ error: 'Kode akun analitik sudah dipakai di tenant ini' }, 409)
  }
  const [row] = await db
    .insert(analyticAccounts)
    .values({ tenantId: tenant.tenantId, code: body.code, name: body.name, isActive: body.isActive })
    .returning()
  return c.json({ analyticAccount: row }, 201)
})

analyticAccountsRouter.patch('/:id', validate(analyticAccountSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const body = getValidated<typeof analyticAccountSchema>(c, 'json')!
  if (await codeTaken(tenant.tenantId, body.code, id)) {
    return c.json({ error: 'Kode akun analitik sudah dipakai di tenant ini' }, 409)
  }
  const [row] = await db
    .update(analyticAccounts)
    .set({ code: body.code, name: body.name, isActive: body.isActive, updatedAt: new Date() })
    .where(and(eq(analyticAccounts.id, id), eq(analyticAccounts.tenantId, tenant.tenantId)))
    .returning()
  if (!row) return c.json({ error: 'Not found' }, 404)
  return c.json({ analyticAccount: row })
})
