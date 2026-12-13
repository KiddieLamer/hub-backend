/**
 * Regression test profil vendor jamak: PIC ganda (picName dicerminkan
 * dari PIC pertama), website/mapUrl/logoUrl tersimpan, pencarian
 * menyentuh email/website, dan upload logo vendor (jpg/png) khusus
 * akses procurement. Membutuhkan DATABASE_URL + JWT_SECRET.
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

describe.skipIf(!hasDb)('vendor profile integration', () => {
  let app: any
  let db: any
  let pgClient: any
  let schema: any
  let tenantId = ''
  let token = ''
  let adminId = ''
  let vendorId = ''

  async function req(method: string, path: string, body?: unknown, tok = token, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { Authorization: `Bearer ${tok}`, 'X-Tenant-ID': tenantId, ...headers }
    const init: RequestInit = { method, headers: h }
    if (body instanceof FormData) {
      init.body = body
    } else if (body !== undefined) {
      h['Content-Type'] = 'application/json'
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
    const [tenant] = await db.insert(schema.tenants).values({ name: 'Vendor Profile Tenant', slug: `vp-${stamp}` }).returning()
    tenantId = tenant.id

    const [admin] = await db.insert(schema.users).values({
      email: `vp-${stamp}@test.local`, passwordHash: 'x', fullName: 'Admin VP',
      platformRole: 'hub-admin', status: 'active', currentTenantId: tenantId,
    }).returning()
    adminId = admin.id
    await db.insert(schema.tenantMembers).values({ tenantId, userId: adminId, role: 'admin' })

    token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(adminId)
      .setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(envMod.env.JWT_SECRET))
  }, 90000)

  afterAll(async () => {
    try {
      const { eq } = await import('drizzle-orm')
      if (tenantId) await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId)).catch(() => {})
      if (adminId) await db.delete(schema.users).where(eq(schema.users.id, adminId)).catch(() => {})
    } finally {
      await pgClient?.end().catch(() => {})
    }
  }, 30000)

  it('create dengan PIC jamak + website/email/map/logo: picName dicerminkan dari PIC pertama', async () => {
    const created = await req('POST', '/api/procurement/vendors', {
      companyName: 'PT Vendor Profil Uji',
      email: 'halo@vendoruji.test',
      website: 'https://vendoruji.test',
      mapUrl: 'https://maps.google.com/?q=Jakarta',
      logoUrl: 'https://vendoruji.test/logo.png',
      pics: [
        { name: 'PIC Utama', role: 'Sales', email: 'utama@vendoruji.test', phone: '0812000001' },
        { name: 'PIC Kedua', role: 'Teknis', phone: '0812000002' },
      ],
      commodities: [{ commodity: 'Semen', price: 55000 }],
    })
    expect(created.status).toBe(201)
    vendorId = created.json.vendor.id
    expect(created.json.vendor.picName).toBe('PIC Utama')
    expect(created.json.vendor.pics).toHaveLength(2)
    expect(created.json.vendor.website).toContain('vendoruji.test')
    expect(created.json.vendor.logoUrl).toContain('logo.png')

    const found = await req('GET', '/api/procurement/vendors?search=vendoruji.test')
    expect(found.status).toBe(200)
    expect((found.json.vendors ?? []).some((v: any) => v.id === vendorId)).toBe(true)
  }, 30000)

  it('update pics mengganti cermin picName; upload logo png diterima, txt ditolak', async () => {
    const updated = await req('PATCH', `/api/procurement/vendors/${vendorId}`, {
      pics: [{ name: 'PIC Baru', phone: '0899000000' }],
    })
    expect(updated.status).toBe(200)
    expect(updated.json.vendor.picName).toBe('PIC Baru')
    expect(updated.json.vendor.pics).toHaveLength(1)

    const png = new File([new Uint8Array([137, 80, 78, 71])], 'logo.png', { type: 'image/png' })
    const fd = new FormData()
    fd.append('file', png)
    const up = await req('POST', '/api/procurement/vendors/upload-logo', fd, token)
    expect(up.status).toBe(201)
    expect(String(up.json.url)).toContain('/uploads/vendors/')

    const txt = new File(['halo'], 'catatan.txt', { type: 'text/plain' })
    const fd2 = new FormData()
    fd2.append('file', txt)
    const bad = await req('POST', '/api/procurement/vendors/upload-logo', fd2, token)
    expect(bad.status).toBe(400)
  }, 30000)
})
