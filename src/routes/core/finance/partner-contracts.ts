import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, isNull, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { partnerContracts, clients, invoices, invoiceItems } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { parsePagination, paginated } from '../../../lib/pagination'
import { validate, getValidated } from '../../../middleware/validate'
import { recordAuditTx } from '../../../lib/audit'
import { fromCents, toCents, sumCents } from '../../../lib/money'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { count } from 'drizzle-orm'

type Variables = AuthVariables & TenantVariables

const contractsRouter = new Hono<{ Variables: Variables }>()
contractsRouter.use('*', authMiddleware)
contractsRouter.use('*', tenantMiddleware)
contractsRouter.use('*', async (c, next) => {
  const t = c.get('tenant')
  if (t?.tenantId === '*') {
    if (c.req.method !== 'GET') return c.json({ error: 'Tenant context required' }, 400)
    c.set('tenant', { ...t, tenantId: '00000000-0000-0000-0000-000000000000' })
  }
  await next()
})
contractsRouter.use('*', requireModuleAccess('finance:read', 'finance:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class ContractError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

const moneyString = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Nominal harus desimal skala-2')

const createContractSchema = z.object({
  clientId: z.string().uuid(),
  title: z.string().trim().min(1).max(255),
  billingType: z.enum(['fixed', 'recurring', 'usage']).default('fixed'),
  contractValue: moneyString,
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  description: z.string().max(5000).optional(),
})

const CONTRACT_TRANSITIONS: Record<string, string[]> = {
  draft: ['active'],
  active: ['suspended', 'expired', 'terminated'],
  suspended: ['active', 'terminated'],
  expired: [],
  terminated: [],
}

async function assertClient(tx: Tx, tenantId: string, clientId: string) {
  const client = await tx.query.clients.findFirst({
    where: and(eq(clients.id, clientId), eq(clients.tenantId, tenantId), isNull(clients.deletedAt)),
    columns: { id: true },
  })
  if (!client) throw new ContractError(404, 'Client not found in this tenant')
}

type LockedContract = {
  id: string; clientId: string; title: string; contractValue: string; billedAmount: string; status: string
}

async function lockContract(tx: Tx, tenantId: string, id: string): Promise<LockedContract | null> {
  const rows = await tx.execute(sql`
    select id, client_id, title, contract_value, billed_amount, status from partner_contracts
    where id = ${id} and tenant_id = ${tenantId} and deleted_at is null
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  return {
    id: String(r.id), clientId: String(r.client_id), title: String(r.title),
    contractValue: String(r.contract_value), billedAmount: String(r.billed_amount), status: String(r.status),
  }
}

contractsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const pagination = parsePagination(c)
  const conditions = [eq(partnerContracts.tenantId, tenant.tenantId), isNull(partnerContracts.deletedAt)]
  const status = c.req.query('status')
  const clientId = c.req.query('clientId')
  if (status) conditions.push(eq(partnerContracts.status, status))
  if (clientId) conditions.push(eq(partnerContracts.clientId, clientId))
  const where = and(...conditions)

  const [data, [{ value: total }]] = await Promise.all([
    db.query.partnerContracts.findMany({
      where,
      orderBy: (fields, { desc: d }) => [d(fields.createdAt)],
      limit: pagination.limit,
      offset: pagination.offset,
    }),
    db.select({ value: count() }).from(partnerContracts).where(where),
  ])
  return c.json(paginated('contracts', data, Number(total), pagination))
})

contractsRouter.post('/', validate(createContractSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createContractSchema>(c, 'json')!

  if (body.startDate && body.endDate && body.endDate < body.startDate) {
    return c.json({ error: 'Rentang tanggal kontrak tidak valid' }, 400)
  }

  try {
    const contract = await db.transaction(async (tx) => {
      await assertClient(tx, tenant.tenantId, body.clientId)
      const contractNumber = await nextDocumentNumber(tx, tenant.tenantId, 'partner_contract', new Date())
      const [row] = await tx.insert(partnerContracts).values({
        tenantId: tenant.tenantId,
        contractNumber,
        clientId: body.clientId,
        title: body.title,
        billingType: body.billingType,
        contractValue: body.contractValue,
        billedAmount: '0.00',
        startDate: body.startDate ?? null,
        endDate: body.endDate ?? null,
        description: body.description ?? null,
        createdBy: authUser.id,
      }).returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'contract.create', module: 'finance', recordId: row.id,
        newValues: { contractNumber, clientId: body.clientId, contractValue: body.contractValue, status: row.status },
      }, auditMeta(c))
      return row
    })
    return c.json({ contract }, 201)
  } catch (e) {
    if (e instanceof ContractError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const contractStatusSchema = z.object({
  status: z.enum(['active', 'suspended', 'expired', 'terminated']),
})

contractsRouter.patch('/:id/status', validate(contractStatusSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof contractStatusSchema>(c, 'json')!

  try {
    const updated = await db.transaction(async (tx) => {
      const row = await lockContract(tx, tenant.tenantId, id)
      if (!row) throw new ContractError(404, 'Contract not found')
      if (!(CONTRACT_TRANSITIONS[row.status] ?? []).includes(body.status)) {
        throw new ContractError(409, `Transisi ${row.status} ke ${body.status} tidak diizinkan`)
      }
      const [out] = await tx.update(partnerContracts)
        .set({ status: body.status, updatedAt: new Date() })
        .where(eq(partnerContracts.id, id))
        .returning()
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'contract.status', module: 'finance', recordId: id,
        oldValues: { status: row.status }, newValues: { status: body.status },
      }, auditMeta(c))
      return out
    })
    return c.json({ contract: updated })
  } catch (e) {
    if (e instanceof ContractError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const generateInvoiceSchema = z.object({
  amount: moneyString.optional(),
  issueDate: z.string().min(1),
  dueDate: z.string().min(1),
})

contractsRouter.post('/:id/generate-invoice', validate(generateInvoiceSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof generateInvoiceSchema>(c, 'json')!

  if (body.dueDate < body.issueDate) {
    return c.json({ error: 'dueDate tidak boleh sebelum issueDate' }, 400)
  }

  try {
    const result = await db.transaction(async (tx) => {
      const row = await lockContract(tx, tenant.tenantId, id)
      if (!row) throw new ContractError(404, 'Contract not found')
      if (row.status !== 'active') {
        throw new ContractError(409, `Kontrak berstatus ${row.status} tidak dapat membuat invoice`)
      }

      const remaining = toCents(row.contractValue) - toCents(row.billedAmount)
      const amountCents = body.amount !== undefined ? toCents(body.amount) : remaining
      if (amountCents <= 0n) throw new ContractError(400, 'Jumlah invoice harus lebih dari nol')
      if (amountCents > remaining) {
        throw new ContractError(400, 'Jumlah invoice melebihi sisa nilai kontrak')
      }

      const invoiceNumber = await nextDocumentNumber(tx, tenant.tenantId, 'invoice', new Date())
      const [inv] = await tx.insert(invoices).values({
        tenantId: tenant.tenantId,
        invoiceNumber,
        clientId: row.clientId,
        partnerContractId: row.id,
        createdBy: authUser.id,
        issueDate: body.issueDate,
        dueDate: body.dueDate,
        status: 'draft',
        subtotal: fromCents(amountCents),
        taxRate: '0.00',
        taxAmount: '0.00',
        discountAmount: '0.00',
        grandTotal: fromCents(amountCents),
      }).returning()

      await tx.insert(invoiceItems).values({
        invoiceId: inv.id,
        itemName: row.title,
        quantity: '1.00',
        unitPrice: fromCents(amountCents),
        amount: fromCents(amountCents),
        taxRateSnapshot: '0.00',
        taxAmount: '0.00',
      })

      const newBilled = toCents(row.billedAmount) + amountCents
      await tx.update(partnerContracts)
        .set({ billedAmount: fromCents(newBilled), updatedAt: new Date() })
        .where(eq(partnerContracts.id, id))

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'contract.generate_invoice', module: 'finance', recordId: id,
        oldValues: { billedAmount: row.billedAmount },
        newValues: { invoiceId: inv.id, invoiceNumber, amount: fromCents(amountCents), billedAmount: fromCents(newBilled) },
      }, auditMeta(c))

      return { invoice: inv, billedAmount: fromCents(newBilled) }
    })
    return c.json(result, 201)
  } catch (e) {
    if (e instanceof ContractError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

contractsRouter.delete('/:id', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const row = await lockContract(tx, tenant.tenantId, id)
      if (!row) throw new ContractError(404, 'Contract not found')
      if (row.status !== 'draft') {
        throw new ContractError(409, `Kontrak berstatus ${row.status} tidak dapat dihapus`)
      }
      await tx.update(partnerContracts)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(partnerContracts.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'contract.delete', module: 'finance', recordId: id,
        oldValues: { status: row.status, contractNumber: row.title },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof ContractError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Contract deleted' })
})

export default contractsRouter
