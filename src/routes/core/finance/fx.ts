import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { exchangeRates, invoices, vendorBills, tenants } from '../../../db/schema'
import { toCents, fromCents, divRoundHalfUp, parseScaled, quantizeMoney } from '../../../lib/money'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'

type Variables = AuthVariables & TenantVariables

export const fxRouter = new Hono<{ Variables: Variables }>()
fxRouter.use('*', authMiddleware)
fxRouter.use('*', tenantMiddleware)
fxRouter.use('*', async (c, next) => {
  const tenant = c.get('tenant')
  if (tenant?.tenantId === '*' && c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
  await next()
})
fxRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

async function latestRate(tenantId: string, currency: string, asOf: string | null): Promise<{ rate: string; date: string } | null> {
  const rows = await db.select().from(exchangeRates)
    .where(and(eq(exchangeRates.tenantId, tenantId), eq(exchangeRates.currency, currency),
      asOf ? sql`${exchangeRates.rateDate} <= ${asOf}` : sql`true`))
    .orderBy(desc(exchangeRates.rateDate)).limit(1)
  if (!rows[0]) return null
  return { rate: String(rows[0].rate), date: String(rows[0].rateDate).slice(0, 10) }
}

const rateSchema = z.object({
  currency: z.string().min(1).max(10),
  rate: z.number().positive(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
})

fxRouter.get('/rates', async (c) => {
  const tenant = c.get('tenant')
  const currency = c.req.query('currency')
  const asOf = c.req.query('asOf') ?? null
  if (currency) {
    const found = await latestRate(tenant.tenantId, currency, asOf)
    if (!found) return c.json({ error: 'Rate not found' }, 404)
    return c.json({ currency, ...found })
  }
  const rows = await db.select().from(exchangeRates)
    .where(eq(exchangeRates.tenantId, tenant.tenantId))
    .orderBy(desc(exchangeRates.rateDate))
  return c.json({ rates: rows, total: rows.length })
})

fxRouter.post('/rates', validate(rateSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const body = getValidated<typeof rateSchema>(c, 'json')!
  const rateStr = quantizeMoney(String(body.rate))
  const [row] = await db.insert(exchangeRates).values({
    tenantId: tenant.tenantId, currency: body.currency.toUpperCase(), rate: rateStr, rateDate: body.date,
  }).onConflictDoUpdate({
    target: [exchangeRates.tenantId, exchangeRates.currency, exchangeRates.rateDate],
    set: { rate: rateStr },
  }).returning()
  return c.json({ rate: row }, 201)
})

fxRouter.get('/unrealized', async (c) => {
  const tenant = c.get('tenant')
  const asOf = c.req.query('asOf') ?? new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return c.json({ error: 'Parameter asOf harus YYYY-MM-DD' }, 400)
  const [tenantRow] = await db.select({ currency: tenants.currency }).from(tenants)
    .where(eq(tenants.id, tenant.tenantId)).limit(1)
  const baseCurrency = tenantRow?.currency ?? 'IDR'

  const invRows = await db.execute(sql`
    select i.id, i.invoice_number, i.currency, i.exchange_rate,
           (i.grand_total - i.credited_amount - coalesce((select sum(amount + discount_amount) from payments_received p where p.invoice_id = i.id and p.voided_at is null), 0)) as remaining_base
    from invoices i
    where i.tenant_id = ${tenant.tenantId} and i.invoice_type in ('invoice', 'down_payment')
      and i.currency <> ${baseCurrency}
      and i.status in ('sent', 'partially_paid', 'overdue')
      and i.deleted_at is null
  `)
  const billRows = await db.execute(sql`
    select b.id, b.bill_number, b.currency, b.exchange_rate,
           (b.grand_total - b.withholding_amount - b.amount_paid) as remaining_base
    from vendor_bills b
    where b.tenant_id = ${tenant.tenantId} and b.currency <> ${baseCurrency}
      and b.status in ('posted', 'partially_paid')
      and b.deleted_at is null
  `)

  const rateCache = new Map<string, bigint>()
  const currentMicro = async (currency: string, fallbackRate: string): Promise<bigint> => {
    if (!rateCache.has(currency)) {
      const latest = await latestRate(tenant.tenantId, currency, asOf)
      rateCache.set(currency, parseScaled(latest?.rate ?? fallbackRate, 6))
    }
    return rateCache.get(currency)!
  }

  const receivableRows: any[] = []
  let receivableGain = 0n
  for (const r of invRows as unknown as Array<Record<string, unknown>>) {
    const remainingBase = toCents(String(r.remaining_base))
    if (remainingBase <= 0n) continue
    const invRateMicro = parseScaled(String(r.exchange_rate ?? '1'), 6)
    const curMicro = await currentMicro(String(r.currency), String(r.exchange_rate ?? '1'))
    const foreignRemaining = divRoundHalfUp(remainingBase * 1000000n, invRateMicro)
    const revalued = divRoundHalfUp(foreignRemaining * curMicro, 1000000n)
    const gain = revalued - remainingBase
    receivableGain += gain
    receivableRows.push({
      invoiceId: String(r.id), invoiceNumber: String(r.invoice_number), currency: String(r.currency),
      remainingBase: fromCents(remainingBase), foreignRemaining: fromCents(foreignRemaining),
      currentRate: String(Number(curMicro) / 1e6), revaluedBase: fromCents(revalued), unrealizedGain: fromCents(gain),
    })
  }

  const payableRows: any[] = []
  let payableGain = 0n
  for (const r of billRows as unknown as Array<Record<string, unknown>>) {
    const remainingBase = toCents(String(r.remaining_base))
    if (remainingBase <= 0n) continue
    const invRateMicro = parseScaled(String(r.exchange_rate ?? '1'), 6)
    const curMicro = await currentMicro(String(r.currency), String(r.exchange_rate ?? '1'))
    const foreignRemaining = divRoundHalfUp(remainingBase * 1000000n, invRateMicro)
    const revalued = divRoundHalfUp(foreignRemaining * curMicro, 1000000n)
    const gain = remainingBase - revalued
    payableGain += gain
    payableRows.push({
      billId: String(r.id), billNumber: String(r.bill_number), currency: String(r.currency),
      remainingBase: fromCents(remainingBase), foreignRemaining: fromCents(foreignRemaining),
      currentRate: String(Number(curMicro) / 1e6), revaluedBase: fromCents(revalued), unrealizedGain: fromCents(gain),
    })
  }

  return c.json({
    asOf, baseCurrency,
    receivables: receivableRows,
    payables: payableRows,
    totals: {
      receivableUnrealizedGain: fromCents(receivableGain),
      payableUnrealizedGain: fromCents(payableGain),
      netUnrealizedGain: fromCents(receivableGain + payableGain),
    },
  })
})
