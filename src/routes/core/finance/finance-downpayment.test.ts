/**
 * Regression test down payment invoice (ala Odoo) + deposit pelanggan:
 * DP persen/nominal kumulatif dari quotation, guard total DP ≤ nilai SO,
 * invoice final dikurangi DP terposting (baris pengurang), jurnal seimbang,
 * deposit diterima (Cr 2106) → alokasi ke invoice (Dr 2106/Cr piutang) →
 * void pembayaran mengembalikan alokasi. Suite di-skip bila env DB kosong.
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

describe.skipIf(!hasDb)('finance down payment + customer deposits integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let otherTenantId = ''
  let token = ''
  let userId = ''
  let clientId = ''
  let otherClientId = ''
  let taxCodeId = ''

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

  async function makeAcceptedQuotation(): Promise<string> {
    const created = await req('POST', '/api/quotations', {
      clientId, title: 'SO Down Payment', issueDate: '2026-01-02', validUntil: '2026-02-01',
      discountAmount: '0.00', taxAmount: '0.00',
      items: [{ itemName: 'Jasa proyek DP', quantity: '1', unitPrice: '100000000.00', taxCodeId }],
    })
    expect(created.status).toBe(201)
    const id = created.json.quotation.id
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'pending_approval' })).status).toBe(200)
    expect((await req('POST', `/api/quotations/${id}/status`, { status: 'accepted' })).status).toBe(200)
    return id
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'DP Tenant', slug: `dp-${stamp}` }).returning()
    tenantId = tenant.id
    const [other] = await db.insert(schema.tenants).values({ name: 'DP Other', slug: `dp-other-${stamp}` }).returning()
    otherTenantId = other.id

    const [user] = await db.insert(schema.users).values({
      email: `dp-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin DP',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    userId = user.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId, role: 'admin' })
    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan DP' }).returning()
    clientId = client.id
    const [otherClient] = await db.insert(schema.clients).values({ tenantId, name: 'Pelanggan Lain' }).returning()
    otherClientId = otherClient.id

    const tc = await req('POST', '/api/finance/tax-codes', { code: 'PPN11', name: 'PPN 11%', type: 'ppn', rate: 11 })
    expect(tc.status).toBe(201)
    taxCodeId = tc.json.taxCode.id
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

  it('DP 30% dari SO Rp111jt inkl. PPN: terbit, dibayar, invoice final hanya sisa Rp77,7jt; jurnal final seimbang', async () => {
    const qid = await makeAcceptedQuotation()
    const qDetail = await req('GET', `/api/quotations/${qid}`)
    expect(qDetail.json.quotation.grandTotal).toBe('111000000.00')

    // DP kedua draft besar dibuat dulu untuk membuktikan guard saat send.
    const dpBig = await req('POST', `/api/quotations/${qid}/convert-to-invoice`, { kind: 'down_payment_fixed', amount: '80000000.00' })
    expect(dpBig.status).toBe(201)

    const dp = await req('POST', `/api/quotations/${qid}/convert-to-invoice`, { kind: 'down_payment_percent', percent: 30 })
    expect(dp.status).toBe(201)
    expect(dp.json.invoice.invoiceType).toBe('down_payment')
    expect(dp.json.invoice.invoiceNumber).toMatch(/^DP-/)
    expect(dp.json.invoice.grandTotal).toBe('33300000.00')
    expect(dp.json.invoice.subtotal).toBe('30000000.00')
    expect(dp.json.invoice.taxAmount).toBe('3300000.00')
    expect(dp.json.invoice.quotationId).toBe(qid)
    const dpId = dp.json.invoice.id

    // Quotation belum converted setelah DP.
    const afterDp = await req('GET', `/api/quotations/${qid}`)
    expect(afterDp.json.quotation.status).toBe('accepted')
    expect(afterDp.json.quotation.downPayments).toHaveLength(2)
    expect(afterDp.json.quotation.downPaymentTotal).toBe('0.00')

    // Terbitkan DP 30% (lolos), lalu DP besar harus ditolak guard kumulatif.
    expect((await req('POST', `/api/finance/invoices/${dpId}/status`, { status: 'sent' })).status).toBe(200)
    const sendBig = await req('POST', `/api/finance/invoices/${dpBig.json.invoice.id}/status`, { status: 'sent' })
    expect(sendBig.status).toBe(400)
    expect((await req('POST', `/api/finance/invoices/${dpBig.json.invoice.id}/status`, { status: 'cancelled' })).status).toBe(200)

    // Jurnal DP: Dr piutang 33,3jt / Cr pendapatan 30jt / Cr PPN 3,3jt.
    const { eq, and } = await import('drizzle-orm')
    const [entry] = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, 'invoice_issued'), eq(schema.journalEntries.sourceId, dpId)))
      .limit(1)
    expect(entry).toBeTruthy()
    const dpLines = await db.select({
      code: schema.accounts.code, debit: schema.journalLines.debit, credit: schema.journalLines.credit,
    }).from(schema.journalLines)
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalLines.accountId))
      .where(eq(schema.journalLines.journalEntryId, entry.id))
    expect(dpLines.find((l: any) => l.code === '4101')?.credit).toBe('30000000.00')
    expect(dpLines.find((l: any) => l.code === '2101')?.credit).toBe('3300000.00')

    // Bayar DP penuh.
    const pay = await req('POST', `/api/finance/invoices/${dpId}/payments`, {
      amount: '33300000.00', paymentMethod: 'bank_transfer', paymentDate: '2026-01-05T00:00:00.000Z',
    })
    expect(pay.status).toBe(201)

    // Invoice final: sisa saja.
    const fin = await req('POST', `/api/quotations/${qid}/convert-to-invoice`, {})
    expect(fin.status).toBe(201)
    expect(fin.json.invoice.invoiceType).toBe('invoice')
    expect(fin.json.invoice.grandTotal).toBe('77700000.00')
    expect(fin.json.invoice.subtotal).toBe('70000000.00')
    expect(fin.json.invoice.taxAmount).toBe('7700000.00')
    const finDetail = await req('GET', `/api/finance/invoices/${fin.json.invoice.id}`)
    const deduction = (finDetail.json.invoice.items as any[]).find((i) => i.description === 'DOWN_PAYMENT_DEDUCTION')
    expect(deduction).toBeTruthy()
    expect(deduction.amount).toBe('-30000000.00')
    expect(deduction.taxAmount).toBe('-3300000.00')

    const afterFinal = await req('GET', `/api/quotations/${qid}`)
    expect(afterFinal.json.quotation.status).toBe('converted_to_invoice')
    expect(afterFinal.json.quotation.downPaymentTotal).toBe('33300000.00')

    // Terbitkan final: jurnal seimbang Dr piutang 77,7jt = Cr pendapatan 70jt + Cr PPN neto 7,7jt.
    expect((await req('POST', `/api/finance/invoices/${fin.json.invoice.id}/status`, { status: 'sent' })).status).toBe(200)
    const [finEntry] = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, 'invoice_issued'), eq(schema.journalEntries.sourceId, fin.json.invoice.id)))
      .limit(1)
    const finLines = await db.select({
      code: schema.accounts.code, debit: schema.journalLines.debit, credit: schema.journalLines.credit,
    }).from(schema.journalLines)
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalLines.accountId))
      .where(eq(schema.journalLines.journalEntryId, finEntry.id))
    const sumOf = (rows: any[], f: string) => rows.reduce((a, l) => a + Number(l[f]), 0)
    expect(sumOf(finLines, 'debit')).toBe(sumOf(finLines, 'credit'))
    expect(finLines.find((l: any) => l.code === '4101')?.credit).toBe('70000000.00')
    expect(Number(finLines.filter((l: any) => l.code === '2101').reduce((a: number, l: any) => a + Number(l.credit) - Number(l.debit), 0))).toBe(7700000)

    // Tax return periode terbit (konversi memakai tanggal hari ini):
    // keluaran neto = 11jt (DP 3,3jt + final 7,7jt).
    const taxPeriod = String(fin.json.invoice.issueDate).slice(0, 7)
    const tax = await req('GET', `/api/finance/reports/tax-return?period=${taxPeriod}`)
    expect(tax.status).toBe(200)
    expect(tax.json.outputTax).toBe('11000000.00')

    // Credit note atas invoice final tidak boleh menyentuh baris pengurang DP,
    // dan invoice DP tidak dapat dikredit.
    const cnDp = await req('POST', `/api/finance/invoices/${dpId}/credit-note`, {})
    expect(cnDp.status).toBe(400)
  }, 120000)

  it('deposit pelanggan: terima (Cr 2106), alokasi parsial ke invoice, void mengembalikan sisa', async () => {
    const inv = await req('POST', '/api/finance/invoices', {
      clientId, issueDate: '2026-01-06', dueDate: '2027-06-05', taxRate: 0,
      items: [{ itemName: 'Jasa deposit', quantity: 1, unitPrice: 50000000 }],
    })
    expect(inv.status).toBe(201)
    const invoiceId = inv.json.invoice.id
    expect((await req('POST', `/api/finance/invoices/${invoiceId}/status`, { status: 'sent' })).status).toBe(200)

    const dep = await req('POST', '/api/finance/deposits', {
      clientId, depositDate: '2026-01-07', amount: '60000000.00', method: 'bank_transfer', notes: 'DP awal',
    })
    expect(dep.status).toBe(201)
    expect(dep.json.deposit.remainingAmount).toBe('60000000.00')
    const depositId = dep.json.deposit.id

    // Jurnal penerimaan: Dr kas / Cr 2106.
    const { eq, and } = await import('drizzle-orm')
    const [depEntry] = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, 'customer_deposit'), eq(schema.journalEntries.sourceId, depositId)))
      .limit(1)
    expect(depEntry).toBeTruthy()

    // Alokasi melebihi sisa invoice ditolak.
    const tooBig = await req('POST', `/api/finance/deposits/${depositId}/allocate`, { invoiceId, amount: '55000000.00' })
    expect(tooBig.status).toBe(400)

    // Alokasi ke invoice milik pelanggan lain ditolak.
    const wrongClient = await req('POST', '/api/finance/deposits', {
      clientId: otherClientId, depositDate: '2026-01-07', amount: '10000000.00',
    })
    expect(wrongClient.status).toBe(201)
    const wrongAlloc = await req('POST', `/api/finance/deposits/${wrongClient.json.deposit.id}/allocate`, { invoiceId })
    expect(wrongAlloc.status).toBe(400)

    // Alokasi 50jt: invoice lunas, sisa deposit 10jt.
    const alloc = await req('POST', `/api/finance/deposits/${depositId}/allocate`, { invoiceId, amount: '50000000.00', allocationDate: '2026-01-08' })
    expect(alloc.status).toBe(201)
    expect(alloc.json.payment.paymentMethod).toBe('deposit')
    expect(alloc.json.deposit.remainingAmount).toBe('10000000.00')
    const invAfter = await req('GET', `/api/finance/invoices/${invoiceId}`)
    expect(invAfter.json.invoice.status).toBe('paid')

    // Jurnal alokasi: Dr 2106 / Cr piutang.
    const [allocEntry] = await db.select().from(schema.journalEntries)
      .where(and(eq(schema.journalEntries.tenantId, tenantId), eq(schema.journalEntries.sourceType, 'deposit_allocation'), eq(schema.journalEntries.sourceId, alloc.json.allocation.id)))
      .limit(1)
    expect(allocEntry).toBeTruthy()
    const allocLines = await db.select({
      code: schema.accounts.code, debit: schema.journalLines.debit, credit: schema.journalLines.credit,
    }).from(schema.journalLines)
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.journalLines.accountId))
      .where(eq(schema.journalLines.journalEntryId, allocEntry.id))
    expect(allocLines.find((l: any) => l.code === '2106')?.debit).toBe('50000000.00')
    expect(allocLines.find((l: any) => l.code === '1101')?.credit).toBe('50000000.00')

    // Void pembayaran alokasi: deposit utuh lagi, invoice kembali sent.
    const voidRes = await req('POST', `/api/finance/invoices/${invoiceId}/payments/${alloc.json.payment.id}/void`, { reason: 'salah alokasi' })
    expect(voidRes.status).toBe(200)
    const list = await req('GET', '/api/finance/deposits')
    const restored = (list.json.deposits as any[]).find((d) => d.id === depositId)
    expect(restored.remainingAmount).toBe('60000000.00')
    expect(restored.isAllocated).toBe(false)
    const invVoid = await req('GET', `/api/finance/invoices/${invoiceId}`)
    expect(invVoid.json.invoice.status).toBe('sent')
  }, 120000)

  it('isolasi tenant: deposit & DP tenant lain tidak terlihat/terpakai', async () => {
    const list = await req('GET', '/api/finance/deposits', undefined, otherTenantId)
    if (list.status === 200) {
      expect(list.json.deposits).toHaveLength(0)
    } else {
      expect([403, 404]).toContain(list.status)
    }
    const alloc = await req('POST', '/api/finance/deposits/00000000-0000-0000-0000-000000000000/allocate', {
      invoiceId: '00000000-0000-0000-0000-000000000000',
    }, otherTenantId)
    expect([400, 403, 404]).toContain(alloc.status)
  }, 60000)
})
