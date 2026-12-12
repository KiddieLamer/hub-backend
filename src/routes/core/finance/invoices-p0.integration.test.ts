/**
 * Regression test integrasi P0: konversi quotation -> invoice, payment
 * transaksional (paralel), void wajib alasan, dan soft-delete.
 *
 * Membutuhkan DATABASE_URL (dimuat dari .env lokal bila process.env belum ada);
 * bila tidak ada, suite ini di-skip agar `npm test` tetap hijau tanpa DB.
 * Semua data dibuat di tenant scratch dan dibersihkan di afterAll.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Muat .env backend bila vitest tidak mengisinya (dev lokal), tanpa menimpa env yang sudah ada.
(() => {
  const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim())
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
})()

const hasDb = Boolean(process.env.DATABASE_URL && process.env.JWT_SECRET)

describe.skipIf(!hasDb)('P0 finance integration', () => {
  let app: any
  let db: any
  let schema: any
  let pgClient: any
  let token: string
  let tenantId: string
  let otherTenantId: string
  let userId: string
  let clientId: string
  let otherClientId: string
  let quotationId = ''
  let convertedInvoiceId = ''
  let manualInvoiceId = ''
  const invoiceIds: string[] = []

  async function req(method: string, path: string, body?: unknown, tenant = tenantId) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Tenant-ID': tenant }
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
    const { eq } = await import('drizzle-orm')

    db = dbMod.db
    pgClient = dbMod.pgClient
    schema = schemaMod
    app = appMod.default

    const stamp = Date.now().toString(36)
    const [tenant] = await db.insert(schema.tenants).values({ name: 'P0 Test Tenant', slug: `p0-test-${stamp}` }).returning()
    const [otherTenant] = await db.insert(schema.tenants).values({ name: 'P0 Other Tenant', slug: `p0-other-${stamp}` }).returning()
    tenantId = tenant.id
    otherTenantId = otherTenant.id

    const [user] = await db
      .insert(schema.users)
      .values({ email: `p0-${stamp}@test.local`, passwordHash: 'x', fullName: 'P0 Tester', platformRole: 'hub-admin', status: 'active' })
      .returning()
    userId = user.id

    const [client] = await db.insert(schema.clients).values({ tenantId, name: 'P0 Scratch Client', type: 'corporate' }).returning()
    const [otherClient] = await db.insert(schema.clients).values({ tenantId: otherTenantId, name: 'P0 Other Client', type: 'corporate' }).returning()
    clientId = client.id
    otherClientId = otherClient.id
    void eq

    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
  }, 30000)

  afterAll(async () => {
    try {
      const { eq, inArray } = await import('drizzle-orm')
      for (const invId of invoiceIds) {
        await db.delete(schema.paymentsReceived).where(eq(schema.paymentsReceived.invoiceId, invId)).catch(() => {})
        await db.delete(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, invId)).catch(() => {})
        await db.delete(schema.invoices).where(eq(schema.invoices.id, invId)).catch(() => {})
      }
      if (quotationId) {
        await db.delete(schema.quotationItems).where(eq(schema.quotationItems.quotationId, quotationId)).catch(() => {})
        await db.delete(schema.quotations).where(eq(schema.quotations.id, quotationId)).catch(() => {})
      }
      if (clientId) await db.delete(schema.clients).where(eq(schema.clients.id, clientId)).catch(() => {})
      if (otherClientId) await db.delete(schema.clients).where(eq(schema.clients.id, otherClientId)).catch(() => {})
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (otherTenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, otherTenantId)).catch(() => {})
      if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId)).catch(() => {})
      void inArray
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('quotation: nomor sequence, totals cents, client lintas-tenant ditolak', async () => {
    const res = await req('POST', '/api/quotations', {
      clientId,
      title: 'P0 Test Quotation',
      issueDate: '2026-12-12',
      validUntil: '2027-01-12',
      discountAmount: '10.00',
      taxAmount: '11.00',
      items: [
        { itemName: 'Jasa A', quantity: '2', unitPrice: '33.33' },
        { itemName: 'Jasa B', quantity: '1', unitPrice: '10.00' },
      ],
    })
    expect(res.status).toBe(201)
    expect(res.json.quotation.quotationNumber).toMatch(/^QUO-\d{4}-\d{2}-\d{3}$/)
    expect(res.json.quotation.subtotal).toBe('76.66')
    expect(res.json.quotation.grandTotal).toBe('77.66')
    quotationId = res.json.quotation.id

    const bad = await req('POST', '/api/quotations', {
      clientId: otherClientId,
      title: 'Cross',
      issueDate: '2026-12-12',
      validUntil: '2027-01-12',
      items: [{ itemName: 'X', quantity: '1', unitPrice: '1.00' }],
    })
    expect(bad.status).toBe(400)
  }, 30000)

  it('konversi: items tersalin, accepted terkunci, double-convert 409', async () => {
    const { eq } = await import('drizzle-orm')
    await db.update(schema.quotations).set({ status: 'accepted' }).where(eq(schema.quotations.id, quotationId))

    const patch = await req('PATCH', `/api/quotations/${quotationId}`, { title: 'Diubah' })
    expect(patch.status).toBe(409)

    const conv = await req('POST', `/api/quotations/${quotationId}/convert-to-invoice`)
    expect(conv.status).toBe(201)
    expect(conv.json.invoice.invoiceNumber).toMatch(/^INV-\d{4}-\d{2}-\d{3}$/)
    expect(conv.json.invoice.grandTotal).toBe('77.66')
    expect(conv.json.invoice.taxRate).toBe('14.35')
    convertedInvoiceId = conv.json.invoice.id
    invoiceIds.push(convertedInvoiceId)

    const items = await db.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, convertedInvoiceId))
    expect(items).toHaveLength(2)

    const again = await req('POST', `/api/quotations/${quotationId}/convert-to-invoice`)
    expect(again.status).toBe(409)
  }, 30000)

  it('invoice manual: nomor sequence dan totals cents', async () => {
    const res = await req('POST', '/api/finance/invoices', {
      clientId,
      issueDate: '2026-12-12',
      dueDate: '2026-12-26',
      taxRate: 11,
      discountAmount: 0,
      items: [{ itemName: 'Paket', quantity: 3, unitPrice: 33.33 }],
    })
    expect(res.status).toBe(201)
    expect(res.json.invoice.invoiceNumber).toMatch(/^INV-\d{4}-\d{2}-\d{3}$/)
    expect(res.json.invoice.subtotal).toBe('99.99')
    expect(res.json.invoice.taxAmount).toBe('11.00')
    expect(res.json.invoice.grandTotal).toBe('110.99')
    manualInvoiceId = res.json.invoice.id
    invoiceIds.push(manualInvoiceId)
  }, 30000)

  it('payment: draft ditolak, transisi status dijaga, skala-2 divalidasi', async () => {
    const payDraft = await req('POST', `/api/finance/invoices/${manualInvoiceId}/payments`, { amount: '10.00' })
    expect(payDraft.status).toBe(400)

    const sent = await req('POST', `/api/finance/invoices/${manualInvoiceId}/status`, { status: 'sent' })
    expect(sent.status).toBe(200)

    const paidManual = await req('POST', `/api/finance/invoices/${manualInvoiceId}/status`, { status: 'paid' })
    expect(paidManual.status).toBe(400)

    const backDraft = await req('POST', `/api/finance/invoices/${manualInvoiceId}/status`, { status: 'draft' })
    expect(backDraft.status).toBe(400)

    const badScale = await req('POST', `/api/finance/invoices/${manualInvoiceId}/payments`, { amount: '1.005' })
    expect(badScale.status).toBe(400)
  }, 30000)

  it('payment paralel: tepat satu yang berhasil, saldo konsisten', async () => {
    const [p1, p2] = await Promise.all([
      req('POST', `/api/finance/invoices/${manualInvoiceId}/payments`, { amount: '66.59' }),
      req('POST', `/api/finance/invoices/${manualInvoiceId}/payments`, { amount: '66.59' }),
    ])
    const statuses = [p1.status, p2.status].sort()
    expect(statuses).toEqual([201, 400])

    const winner = p1.status === 201 ? p1 : p2
    expect(winner.json.payment.paymentNumber).toMatch(/^PAY-\d{4}-\d{2}-\d{3}$/)

    const { eq } = await import('drizzle-orm')
    const inv = await db.query.invoices.findFirst({ where: eq(schema.invoices.id, manualInvoiceId) })
    expect(inv.amountPaid).toBe('66.59')
    expect(inv.status).toBe('partially_paid')
    ;(globalThis as any).__p0WinnerPaymentId = winner.json.payment.id
  }, 30000)

  it('void: alasan wajib, recompute saldo, pembaca menyaring voided', async () => {
    const winnerId = (globalThis as any).__p0WinnerPaymentId as string
    const { eq } = await import('drizzle-orm')

    const noReason = await req('POST', `/api/finance/invoices/${manualInvoiceId}/payments/${winnerId}/void`, {})
    expect(noReason.status).toBe(400)

    const voidRes = await req('POST', `/api/finance/invoices/${manualInvoiceId}/payments/${winnerId}/void`, { reason: 'salah input (uji)' })
    expect(voidRes.status).toBe(200)
    expect(voidRes.json.payment.voidedAt).toBeTruthy()

    const inv = await db.query.invoices.findFirst({ where: eq(schema.invoices.id, manualInvoiceId) })
    expect(inv.amountPaid).toBe('0.00')
    expect(inv.status).toBe('sent')

    const again = await req('POST', `/api/finance/invoices/${manualInvoiceId}/payments/${winnerId}/void`, { reason: 'lagi' })
    expect(again.status).toBe(409)

    const detail = await req('GET', `/api/finance/invoices/${manualInvoiceId}`)
    expect((detail.json.invoice.payments ?? []).some((p: any) => p.id === winnerId)).toBe(false)

    const all = await req('GET', '/api/finance/invoices/payments/all')
    expect((all.json.payments ?? []).some((p: any) => p.id === winnerId)).toBe(false)
  }, 30000)

  it('lunas persis → paid; payment ekstra ditolak; soft-delete menyembunyikan invoice', async () => {
    const { eq } = await import('drizzle-orm')
    const full = await req('POST', `/api/finance/invoices/${manualInvoiceId}/payments`, { amount: '110.99' })
    expect(full.status).toBe(201)

    const inv = await db.query.invoices.findFirst({ where: eq(schema.invoices.id, manualInvoiceId) })
    expect(inv.amountPaid).toBe('110.99')
    expect(inv.status).toBe('paid')

    const extra = await req('POST', `/api/finance/invoices/${manualInvoiceId}/payments`, { amount: '0.01' })
    expect(extra.status).toBe(400)

    const del = await req('DELETE', `/api/finance/invoices/${convertedInvoiceId}`)
    expect(del.status).toBe(200)
    const getDel = await req('GET', `/api/finance/invoices/${convertedInvoiceId}`)
    expect(getDel.status).toBe(404)
    const payDel = await req('POST', `/api/finance/invoices/${convertedInvoiceId}/payments`, { amount: '1.00' })
    expect(payDel.status).toBe(404)
  }, 30000)

  it('isolasi: invoice tenant lain 404, platform scope aman tanpa 500', async () => {
    const cross = await req('GET', `/api/finance/invoices/${manualInvoiceId}`, undefined, otherTenantId)
    expect(cross.status).toBe(404)

    const platHeaders = { Authorization: `Bearer ${token}`, 'X-Platform-Scope': 'all', 'Content-Type': 'application/json' }
    const platList = await app.request('/api/finance/invoices', { method: 'GET', headers: platHeaders })
    const platListJson = await platList.json()
    expect(platList.status).toBe(200)
    expect(platListJson.invoices).toHaveLength(0)

    const platMut = await app.request('/api/finance/invoices', {
      method: 'POST',
      headers: platHeaders,
      body: JSON.stringify({ clientId, issueDate: '2026-12-12', dueDate: '2026-12-26', items: [{ itemName: 'X', quantity: 1, unitPrice: 1 }] }),
    })
    expect(platMut.status).toBe(400)
  }, 30000)

  it('PATCH invoice pasca-terbit: field finansial 409, notes saja boleh', async () => {
    const fin = await req('PATCH', `/api/finance/invoices/${manualInvoiceId}`, { dueDate: '2027-01-01' })
    expect(fin.status).toBe(409)

    const notes = await req('PATCH', `/api/finance/invoices/${manualInvoiceId}`, { notes: 'catatan uji P0' })
    expect(notes.status).toBe(200)
    expect(notes.json.invoice.notes).toBe('catatan uji P0')
  }, 30000)

  it('P1 tax code per line: snapshot terkunci dari perubahan master, kode tenant lain ditolak', async () => {
    const { eq } = await import('drizzle-orm')
    const codeRes = await req('POST', '/api/finance/tax-codes', { code: 'PPN-UJI', name: 'PPN Uji', type: 'ppn', rate: 12, isActive: true })
    expect(codeRes.status).toBe(201)
    const taxCodeId = codeRes.json.taxCode.id
    ;(globalThis as any).__p0TaxCodeId = taxCodeId

    const invRes = await req('POST', '/api/finance/invoices', {
      clientId,
      issueDate: '2026-12-12',
      dueDate: '2026-12-26',
      taxRate: 11,
      items: [{ itemName: 'Berpajak', quantity: 1, unitPrice: 100000, taxCodeId }],
    })
    expect(invRes.status).toBe(201)
    expect(invRes.json.invoice.taxAmount).toBe('12000.00')
    expect(invRes.json.invoice.taxRate).toBe('12.00')
    expect(invRes.json.invoice.grandTotal).toBe('112000.00')
    const taxInvoiceId = invRes.json.invoice.id
    invoiceIds.push(taxInvoiceId)
    ;(globalThis as any).__p0TaxInvoiceId = taxInvoiceId

    const detail1 = await req('GET', `/api/finance/invoices/${taxInvoiceId}`)
    expect(detail1.json.invoice.items[0].taxCodeSnapshot).toBe('PPN-UJI')
    expect(detail1.json.invoice.items[0].taxRateSnapshot).toBe('12.00')
    expect(detail1.json.invoice.items[0].taxAmount).toBe('12000.00')

    // Ubah tarif master → snapshot invoice lama tidak berubah.
    const patchCode = await req('PATCH', `/api/finance/tax-codes/${taxCodeId}`, { code: 'PPN-UJI', name: 'PPN Uji', type: 'ppn', rate: 20, isActive: true })
    expect(patchCode.status).toBe(200)
    const detail2 = await req('GET', `/api/finance/invoices/${taxInvoiceId}`)
    expect(detail2.json.invoice.items[0].taxRateSnapshot).toBe('12.00')
    expect(detail2.json.invoice.items[0].taxAmount).toBe('12000.00')

    // Kode pajak tenant lain ditolak.
    const [otherCode] = await db.insert(schema.financeTaxCodes).values({ tenantId: otherTenantId, code: 'PPN-LAIN', name: 'PPN Tenant Lain', type: 'ppn', rate: '11.00', isActive: true }).returning()
    const bad = await req('POST', '/api/finance/invoices', {
      clientId,
      issueDate: '2026-12-12',
      dueDate: '2026-12-26',
      items: [{ itemName: 'X', quantity: 1, unitPrice: 100, taxCodeId: otherCode.id }],
    })
    expect(bad.status).toBe(400)
    await db.delete(schema.financeTaxCodes).where(eq(schema.financeTaxCodes.id, otherCode.id))
  }, 30000)

  it('P1 rekap pajak server: grup per kode+snapshot tarif pada periode berjalan', async () => {
    const taxInvoiceId = (globalThis as any).__p0TaxInvoiceId as string
    const sent = await req('POST', `/api/finance/invoices/${taxInvoiceId}/status`, { status: 'sent' })
    expect(sent.status).toBe(200)

    const recap = await req('GET', '/api/finance/invoices/tax-recap?period=2026-12')
    expect(recap.status).toBe(200)
    const row = (recap.json.rows ?? []).find((r: any) => r.code === 'PPN-UJI')
    expect(row).toBeTruthy()
    expect(String(row.rate)).toBe('12.00')
    expect(Number(row.dpp)).toBe(100000)
    expect(Number(row.taxAmount)).toBe(12000)
    expect(Number(recap.json.totals.taxAmount)).toBeGreaterThanOrEqual(12000)

    const bad = await req('GET', '/api/finance/invoices/tax-recap?period=abc')
    expect(bad.status).toBe(400)
  }, 30000)

  it('P1 konversi quotation membawa snapshot pajak per line ke invoice', async () => {
    const { eq } = await import('drizzle-orm')
    const codeRes = await req('POST', '/api/finance/tax-codes', { code: 'PPN-UJI2', name: 'PPN Uji 2', type: 'ppn', rate: 12, isActive: true })
    expect(codeRes.status).toBe(201)
    const taxCodeId2 = codeRes.json.taxCode.id

    const qRes = await req('POST', '/api/quotations', {
      clientId,
      title: 'Quotation Berpajak Uji',
      issueDate: '2026-12-12',
      validUntil: '2027-01-12',
      items: [{ itemName: 'Berpajak', quantity: '1', unitPrice: '100000.00', taxCodeId: taxCodeId2 }],
    })
    expect(qRes.status).toBe(201)
    expect(qRes.json.quotation.taxAmount).toBe('12000.00')
    const qId = qRes.json.quotation.id

    await db.update(schema.quotations).set({ status: 'accepted' }).where(eq(schema.quotations.id, qId))
    const conv = await req('POST', `/api/quotations/${qId}/convert-to-invoice`)
    expect(conv.status).toBe(201)
    expect(conv.json.invoice.taxAmount).toBe('12000.00')
    expect(conv.json.invoice.grandTotal).toBe('112000.00')
    const invId = conv.json.invoice.id
    invoiceIds.push(invId)

    const detail = await req('GET', `/api/finance/invoices/${invId}`)
    expect(detail.json.invoice.items[0].taxCodeSnapshot).toBe('PPN-UJI2')
    expect(detail.json.invoice.items[0].taxRateSnapshot).toBe('12.00')
    expect(detail.json.invoice.items[0].taxAmount).toBe('12000.00')

    // Bersihkan entitas uji sesi ini (invoice terdaftar di invoiceIds untuk afterAll).
    await db.delete(schema.quotationItems).where(eq(schema.quotationItems.quotationId, qId)).catch(() => {})
    await db.delete(schema.quotations).where(eq(schema.quotations.id, qId)).catch(() => {})
  }, 30000)

  it('overdue turunan: lewat jatuh tempo tampil overdue, status tersimpan tetap sent', async () => {
    const { eq } = await import('drizzle-orm')
    const res = await req('POST', '/api/finance/invoices', {
      clientId,
      issueDate: '2026-11-01',
      dueDate: '2026-12-01',
      taxRate: 0,
      items: [{ itemName: 'Jatuh tempo', quantity: 1, unitPrice: 1000 }],
    })
    expect(res.status).toBe(201)
    const invId = res.json.invoice.id
    invoiceIds.push(invId)

    const sent = await req('POST', `/api/finance/invoices/${invId}/status`, { status: 'sent' })
    expect(sent.status).toBe(200)

    const detail = await req('GET', `/api/finance/invoices/${invId}`)
    expect(detail.json.invoice.status).toBe('overdue')

    const stored = await db.query.invoices.findFirst({ where: eq(schema.invoices.id, invId), columns: { status: true } })
    expect(stored.status).toBe('sent')

    const list = await req('GET', '/api/finance/invoices?status=overdue')
    expect(list.status).toBe(200)
    expect((list.json.invoices ?? []).some((i: any) => i.id === invId)).toBe(true)

    const stats = await req('GET', '/api/finance/invoices/stats')
    expect(stats.json.stats.overdue).toBeGreaterThanOrEqual(1)
  }, 30000)

  it('audit event tercatat untuk mutasi finance tenant ini', async () => {
    const { eq, and } = await import('drizzle-orm')
    const creates = await db.select().from(schema.systemAuditLogs).where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, 'invoice.create')))
    expect(creates.length).toBeGreaterThanOrEqual(1)
    expect(creates[0].module).toBe('finance')

    const payments = await db.select().from(schema.systemAuditLogs).where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, 'invoice.payment')))
    expect(payments.length).toBeGreaterThanOrEqual(1)

    const voids = await db.select().from(schema.systemAuditLogs).where(and(eq(schema.systemAuditLogs.tenantId, tenantId), eq(schema.systemAuditLogs.action, 'invoice.payment_void')))
    expect(voids.length).toBeGreaterThanOrEqual(1)
  }, 30000)

  it('P2 jurnal terbit: entri seimbang piutang/pendapatan dan posting hanya sekali', async () => {
    const invRes = await req('POST', '/api/finance/invoices', {
      clientId,
      issueDate: '2026-12-12',
      dueDate: '2026-12-26',
      taxRate: 0,
      items: [{ itemName: 'Jasa Jurnal', quantity: 1, unitPrice: 100000 }],
    })
    expect(invRes.status).toBe(201)
    const invId = invRes.json.invoice.id
    invoiceIds.push(invId)

    const accountsRes = await req('GET', '/api/finance/accounts')
    expect(accountsRes.status).toBe(200)
    const codes = (accountsRes.json.accounts ?? []).map((a: any) => a.code)
    for (const code of ['1001', '1101', '2101', '4101']) expect(codes).toContain(code)

    const sent = await req('POST', `/api/finance/invoices/${invId}/status`, { status: 'sent' })
    expect(sent.status).toBe(200)

    const again = await req('POST', `/api/finance/invoices/${invId}/status`, { status: 'sent' })
    expect(again.status).toBe(400)

    const list = await req('GET', '/api/finance/journal-entries?period=2026-12')
    expect(list.status).toBe(200)
    const issued = (list.json.entries ?? []).filter((e: any) => e.sourceType === 'invoice_issued' && e.sourceId === invId)
    expect(issued).toHaveLength(1)
    expect(issued[0].journalNumber).toMatch(/^JE-2026-12-\d{3}$/)
    const debit = issued[0].lines.reduce((s: number, l: any) => s + Number(l.debit), 0)
    const credit = issued[0].lines.reduce((s: number, l: any) => s + Number(l.credit), 0)
    expect(debit).toBe(100000)
    expect(credit).toBe(100000)
    ;(globalThis as any).__p0JournalInvoiceId = invId
  }, 30000)

  it('P2 jurnal payment dan void: reversal menandai entri asal', async () => {
    const invId = (globalThis as any).__p0JournalInvoiceId as string
    const pay = await req('POST', `/api/finance/invoices/${invId}/payments`, { amount: '40000.00' })
    expect(pay.status).toBe(201)
    const paymentId = pay.json.payment.id

    const list1 = await req('GET', '/api/finance/journal-entries?period=2026-12')
    const payEntry = (list1.json.entries ?? []).find((e: any) => e.sourceType === 'invoice_payment' && e.sourceId === paymentId)
    expect(payEntry).toBeTruthy()
    expect(payEntry.lines.reduce((s: number, l: any) => s + Number(l.debit), 0)).toBe(40000)
    expect(payEntry.lines.reduce((s: number, l: any) => s + Number(l.credit), 0)).toBe(40000)

    const voidRes = await req('POST', `/api/finance/invoices/${invId}/payments/${paymentId}/void`, { reason: 'reversal uji P2' })
    expect(voidRes.status).toBe(200)

    const list2 = await req('GET', '/api/finance/journal-entries?period=2026-12')
    const reversal = (list2.json.entries ?? []).find((e: any) => e.sourceType === 'payment_void' && e.sourceId === paymentId)
    expect(reversal).toBeTruthy()
    expect(reversal.reversalOfId).toBe(payEntry.id)
    const origNow = (list2.json.entries ?? []).find((e: any) => e.id === payEntry.id)
    expect(origNow.reversedById).toBe(reversal.id)
  }, 30000)

  it('P2 guard nominal negatif dan reversal saat cancel invoice sent', async () => {
    const bad = await req('POST', '/api/finance/invoices', {
      clientId,
      issueDate: '2026-12-12',
      dueDate: '2026-12-26',
      taxRate: 0,
      discountAmount: 2000,
      items: [{ itemName: 'Rugi', quantity: 1, unitPrice: 1000 }],
    })
    expect(bad.status).toBe(201)
    const badId = bad.json.invoice.id
    invoiceIds.push(badId)
    const sendBad = await req('POST', `/api/finance/invoices/${badId}/status`, { status: 'sent' })
    expect(sendBad.status).toBe(400)
    const badDetail = await req('GET', `/api/finance/invoices/${badId}`)
    expect(badDetail.json.invoice.status).toBe('draft')

    const invRes = await req('POST', '/api/finance/invoices', {
      clientId,
      issueDate: '2026-12-12',
      dueDate: '2026-12-26',
      taxRate: 0,
      items: [{ itemName: 'Dibatalkan', quantity: 1, unitPrice: 5000 }],
    })
    const invId = invRes.json.invoice.id
    invoiceIds.push(invId)
    await req('POST', `/api/finance/invoices/${invId}/status`, { status: 'sent' })
    const cancel = await req('POST', `/api/finance/invoices/${invId}/status`, { status: 'cancelled' })
    expect(cancel.status).toBe(200)

    const list = await req('GET', '/api/finance/journal-entries?period=2026-12')
    const entries = list.json.entries ?? []
    const issued = entries.find((e: any) => e.sourceType === 'invoice_issued' && e.sourceId === invId)
    const reversal = entries.find((e: any) => e.sourceType === 'invoice_cancel' && e.sourceId === invId)
    expect(issued).toBeTruthy()
    expect(reversal).toBeTruthy()
    expect(reversal.reversalOfId).toBe(issued.id)
  }, 30000)
})
