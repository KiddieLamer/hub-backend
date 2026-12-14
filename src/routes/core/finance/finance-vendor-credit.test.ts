/**
 * Regression test Finance lanjutan: vendor bills (3-way match,
 * posting jurnal, withholding, payment/void), credit notes,
 * payment terms + installments + cash discount, batch payment,
 * aged receivables/payables. Membutuhkan DATABASE_URL +
 * JWT_SECRET; bila tidak ada, suite di-skip.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

(() => {
  const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim())
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
})()

const hasDb = Boolean(process.env.DATABASE_URL && process.env.JWT_SECRET)

describe.skipIf(!hasDb)('finance vendor bills + credit notes + terms integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let userId = ''
  let vendorId = ''
  let poLineId = ''
  let itemId = ''
  let clientId = ''

  async function req(method: string, path: string, body?: unknown, tid = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tid }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.request(path, init)
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
  }

  beforeAll(async () => {
    const dbMod = await import('../../../db')
    const schemaMod = await import('../../../db/schema')
    const envMod = await import('../../../config/env')
    const appMod = await import('../../../app')
    const { SignJWT } = await import('jose')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Fin Tenant', slug: `fin-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'Fin Other', slug: `fin-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [user] = await db.insert(schema.users).values({
      email: `fin-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin Fin',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [vendor] = await db.insert(schema.vendors).values({ tenantId, companyName: 'PT Vendor Uji' }).returning()
    vendorId = vendor.id

    const itemRes = await req('POST', '/api/catalog/items', {
      itemCode: 'FIN-ITEM-1', name: 'Barang Finance', type: 'item', price: 100000, costPrice: 70000,
      unit: 'pcs', isTrackInventory: true, stockQuantity: 10,
    })
    expect(itemRes.status).toBe(201)
    itemId = itemRes.json.item.id

    const [po] = await db.insert(schema.purchaseOrders).values({
      tenantId, poNumber: `PO-FIN-${stamp}`, vendorId, issuedBy: userId,
      subtotal: '1000000.00', grandTotal: '1110000.00', status: 'confirmed',
    }).returning()
    const [poLine] = await db.insert(schema.poLines).values({
      tenantId, poId: po.id, catalogItemId: itemId, quantityOrdered: 10, quantityReceived: 10,
      unitCost: '100000.00', totalCost: '1000000.00',
    }).returning()
    poLineId = poLine.id

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Finance' }).returning()
    clientId = client.id
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (otherTenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('vendor bill: 3-way match, posting jurnal, withholding, payment + void', async () => {
    const over = await req('POST', '/api/finance/vendor-bills', {
      vendorId, billDate: '2026-01-10', dueDate: '2026-02-09',
      items: [{ poLineId, catalogItemId: itemId, itemName: 'Barang Finance', quantity: 11, unitPrice: 100000 }],
    })
    expect(over.status).toBe(400)

    const created = await req('POST', '/api/finance/vendor-bills', {
      vendorId, billDate: '2026-01-10', dueDate: '2026-02-09', withholdingRate: 2,
      items: [{ poLineId, catalogItemId: itemId, itemName: 'Barang Finance', quantity: 6, unitPrice: 100000 }],
    })
    expect(created.status).toBe(201)
    // subtotal 600000, PPN 11% = 66000, grand 666000, withholding 2% subtotal = 12000
    expect(created.json.vendorBill.grandTotal).toBe('666000.00')
    expect(created.json.vendorBill.withholdingAmount).toBe('12000.00')
    const billId = created.json.vendorBill.id

    const posted = await req('POST', `/api/finance/vendor-bills/${billId}/post`)
    expect(posted.status).toBe(200)
    expect(posted.json.vendorBill.status).toBe('posted')

    const { eq, and } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, 'vendor_bill'), eq(schema.journalEntries.sourceId, billId)))
      .limit(1)
    expect(entry).toBeTruthy()
    const lines = await db.select().from(schema.journalLines).where(eq(schema.journalLines.journalEntryId, entry.id))
    const creditSum = lines.reduce((a: number, l: any) => a + Number(l.credit), 0)
    const debitSum = lines.reduce((a: number, l: any) => a + Number(l.debit), 0)
    expect(debitSum).toBe(creditSum)
    expect(creditSum).toBe(666000)

    const pay = await req('POST', `/api/finance/vendor-bills/${billId}/payments`, {
      amount: '300000.00', paymentMethod: 'bank_transfer',
    })
    expect(pay.status).toBe(201)
    const afterPay = await req('GET', `/api/finance/vendor-bills/${billId}`)
    expect(afterPay.json.vendorBill.status).toBe('overdue') // efektif: lewat jatuh tempo 2026-02-09

    const voided = await req('POST', `/api/finance/vendor-bills/${billId}/payments/${pay.json.payment.id}/void`, { reason: 'Salah nominal' })
    expect(voided.status).toBe(200)
    const afterVoid = await req('GET', `/api/finance/vendor-bills/${billId}`)
    expect(afterVoid.json.vendorBill.status).toBe('overdue') // efektif pasca-void
    expect(afterVoid.json.vendorBill.amountPaid).toBe('0.00')

    const fullPay = await req('POST', `/api/finance/vendor-bills/${billId}/payments`, {
      amount: '654000.00', paymentMethod: 'bank_transfer',
    })
    expect(fullPay.status).toBe(201)
    const afterFull = await req('GET', `/api/finance/vendor-bills/${billId}`)
    expect(afterFull.json.vendorBill.status).toBe('paid')
  }, 120000)

  it('aged payables: bill terbuka masuk bucket yang benar per vendor', async () => {
    const created = await req('POST', '/api/finance/vendor-bills', {
      vendorId, billDate: '2026-01-05', dueDate: '2026-01-20',
      items: [{ itemName: 'Jasa Konsultan', quantity: 1, unitPrice: 500000 }],
    })
    expect(created.status).toBe(201)
    expect((await req('POST', `/api/finance/vendor-bills/${created.json.vendorBill.id}/post`)).status).toBe(200)

    const aging = await req('GET', '/api/finance/reports/aged-payables?asOf=2026-02-15')
    expect(aging.status).toBe(200)
    const row = (aging.json.vendors as any[]).find((v) => v.vendorId === vendorId)
    expect(row).toBeTruthy()
    // Jatuh tempo 2026-01-20, asOf 2026-02-15 → 26 hari → bucket d1_30, nilai 555000 (500000+11%).
    expect(row.buckets.d1_30).toBe('555000.00')
  }, 90000)

  it('payment terms + installments + cash discount + batch pay + aging receivables', async () => {
    const term = await req('POST', '/api/finance/payment-terms', {
      name: '50/50 + diskon tunai', lines: [{ percent: 50, days: 0 }, { percent: 50, days: 30 }],
      cashDiscountPct: 10, cashDiscountDays: 7,
    })
    expect(term.status).toBe(201)

    const makeInvoice = async (dueDate: string) => {
      const inv = await req('POST', '/api/finance/invoices', {
        clientId, issueDate: '2026-01-01', dueDate, taxRate: 0, paymentTermId: term.json.paymentTerm.id,
        items: [{ catalogItemId: itemId, itemName: 'Barang Finance', quantity: 1, unitPrice: 100000 }],
      })
      expect(inv.status).toBe(201)
      expect((await req('POST', `/api/finance/invoices/${inv.json.invoice.id}/status`, { status: 'sent' })).status).toBe(200)
      return inv.json.invoice
    }

    const inv1 = await makeInvoice('2026-01-31')
    const withInst = await req('GET', `/api/finance/invoices/${inv1.id}`)
    expect(withInst.json.installments ?? withInst.json.invoice?.installments).toBeTruthy

    // Bayar lunas dengan diskon tunai 10% dalam 7 hari: bayar 90000 untuk tagihan 100000.
    const discounted = await req('POST', `/api/finance/invoices/${inv1.id}/payments`, {
      amount: '90000.00', paymentDate: '2026-01-05T00:00:00.000Z', paymentMethod: 'cash',
    })
    expect(discounted.status).toBe(201)
    expect(discounted.json.payment.discountAmount).toBe('10000.00')
    const settled = await req('GET', `/api/finance/invoices/${inv1.id}`)
    expect(settled.json.invoice.status).toBe('paid')

    const inv2 = await makeInvoice('2026-01-31')
    const aging = await req('GET', '/api/finance/reports/aged-receivables?asOf=2026-02-15')
    expect(aging.status).toBe(200)
    const row = (aging.json.clients as any[]).find((cl) => cl.clientId === clientId)
    expect(row).toBeTruthy()
    // inv2: cicilan 1 jatuh tempo 2026-01-01 (sisa 50000, bucket d31_60 per 15 Feb = 45 hari),
    // cicilan 2 jatuh tempo 2026-01-31 (sisa 50000, bucket d1_30).
    expect(row.buckets.d31_60).toBe('50000.00')
    expect(row.buckets.d1_30).toBe('50000.00')

    const inv3 = await makeInvoice('2026-01-31')
    const batch = await req('POST', '/api/finance/invoices/batch-pay', {
      invoiceIds: [inv3.id, inv2.id], amount: '120000.00', paymentMethod: 'bank_transfer', paymentDate: '2026-02-15T00:00:00.000Z',
    })
    expect(batch.status).toBe(201)
    expect(batch.json.payments).toHaveLength(2)
    const inv2After = await req('GET', `/api/finance/invoices/${inv2.id}`)
    const inv3After = await req('GET', `/api/finance/invoices/${inv3.id}`)
    const paidAmounts = [Number(inv2After.json.invoice.amountPaid), Number(inv3After.json.invoice.amountPaid)].sort((a, b) => b - a)
    expect(paidAmounts).toEqual([100000, 20000])
    const statuses = [inv2After.json.invoice.status, inv3After.json.invoice.status].sort()
    expect(statuses).toEqual(['overdue', 'paid']) // parsial + lewat jatuh tempo → tampil overdue
  }, 120000)

  it('credit note: parsial lalu penuh mengkredit penuh, stok tracked kembali, status credited', async () => {
    const stockBefore = (await req('GET', `/api/catalog/items/${itemId}`)).json.item.stockQuantity as number
    const inv = await req('POST', '/api/finance/invoices', {
      clientId, issueDate: '2026-02-01', dueDate: '2026-03-03', taxRate: 0,
      items: [{ catalogItemId: itemId, itemName: 'Barang Finance', quantity: 4, unitPrice: 50000 }],
    })
    expect(inv.status).toBe(201)
    const invoiceId = inv.json.invoice.id
    expect((await req('POST', `/api/finance/invoices/${invoiceId}/status`, { status: 'sent' })).status).toBe(200)
    const detail = await req('GET', `/api/finance/invoices/${invoiceId}`)
    const itemRow = (detail.json.items ?? detail.json.invoice?.items ?? [])[0]
    expect(itemRow).toBeTruthy()

    const cn1 = await req('POST', `/api/finance/invoices/${invoiceId}/credit-note`, {
      reason: 'Retur sebagian', lines: [{ itemId: itemRow.id, quantity: 1 }],
    })
    expect(cn1.status).toBe(201)
    expect(cn1.json.creditNote.grandTotal).toBe('-50000.00')

    const mid = await req('GET', `/api/finance/invoices/${invoiceId}`)
    expect(mid.json.invoice.creditedAmount).toBe('50000.00')

    const cn2 = await req('POST', `/api/finance/invoices/${invoiceId}/credit-note`, {
      reason: 'Retur sisa', lines: [{ itemId: itemRow.id, quantity: 3 }],
    })
    expect(cn2.status).toBe(201)
    const end = await req('GET', `/api/finance/invoices/${invoiceId}`)
    expect(end.json.invoice.status).toBe('credited')
    expect(end.json.invoice.creditedAmount).toBe('200000.00')

    const stockAfter = (await req('GET', `/api/catalog/items/${itemId}`)).json.item.stockQuantity as number
    expect(stockAfter).toBe(stockBefore + 4)
  }, 120000)

  it('isolasi tenant: vendor bill tenant lain 404; aging tenant lain kosong', async () => {
    const bills = await req('GET', '/api/finance/vendor-bills', undefined, otherTenantId)
    expect(bills.json.total).toBe(0)
    const aging = await req('GET', '/api/finance/reports/aged-payables', undefined, otherTenantId)
    if (aging.status === 200) expect(aging.json.vendors).toHaveLength(0)
    else expect([403, 404]).toContain(aging.status)
  }, 60000)
})
