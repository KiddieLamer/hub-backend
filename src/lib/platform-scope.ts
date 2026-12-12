import type { Context, Next } from 'hono'

/**
 * Guard platform scope ('*') untuk router tenant-scoped yang tidak
 * mengimplementasikan mode platform: GET list mengembalikan bentuk kosong
 * yang aman, semua request lain ditolak 400 (bukan 500 dari filter uuid '*').
 * Pola sama dengan guard di routes finance (P0).
 */
export function platformScopeGuard(listPath: string, emptyList: (c: Context) => Response) {
  return async (c: Context, next: Next) => {
    const tenant = c.get('tenant') as { tenantId?: string } | undefined
    if (tenant?.tenantId === '*') {
      if (c.req.method === 'GET' && (c.req.path === listPath || c.req.path === `${listPath}/`)) {
        return emptyList(c)
      }
      return c.json({ error: 'Tenant context required' }, 400)
    }
    await next()
  }
}
