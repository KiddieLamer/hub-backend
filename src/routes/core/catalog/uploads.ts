import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { UPLOAD_ROOT } from '../../../lib/uploads'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { platformScopeGuard } from '../../../lib/platform-scope'

type Variables = AuthVariables & TenantVariables

const uploadsRouter = new Hono<{ Variables: Variables }>()
uploadsRouter.use('*', authMiddleware)
uploadsRouter.use('*', tenantMiddleware)
uploadsRouter.use('*', platformScopeGuard('/api/catalog/uploads', (c) => c.json({})))
uploadsRouter.use('*', requireModuleAccess('catalog:read', 'catalog:write'))

const MAX_BYTES = 5 * 1024 * 1024
const ALLOWED: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
}

uploadsRouter.post('/', async (c) => {
  const tenant = c.get('tenant')
  const body = await c.req.parseBody().catch(() => ({}))
  const raw = (body as Record<string, unknown>).file
  if (!(raw instanceof File)) return c.json({ error: 'File gambar wajib diunggah' }, 400)
  if (raw.size > MAX_BYTES) return c.json({ error: 'Ukuran gambar maksimal 5 MB' }, 400)

  const ext = ALLOWED[raw.type] ?? path.extname(raw.name).toLowerCase()
  if (!Object.values(ALLOWED).includes(ext)) return c.json({ error: 'Format gambar tidak didukung' }, 400)

  const dir = path.join(UPLOAD_ROOT, 'catalog', tenant.tenantId)
  await fs.mkdir(dir, { recursive: true })
  const filename = `${randomUUID()}${ext}`
  await fs.writeFile(path.join(dir, filename), Buffer.from(await raw.arrayBuffer()))

  return c.json({ url: `/uploads/catalog/${tenant.tenantId}/${filename}` }, 201)
})

export default uploadsRouter
