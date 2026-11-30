import { Hono } from 'hono'
import { z } from 'zod'
import { authMiddleware } from '../../../middleware/auth'

/**
 * Geo-coding gratis via OpenStreetMap Nominatim — tanpa API key.
 * Dipakai form lokasi katalog: alamat teks -> lat/lng untuk pin peta.
 *
 * Nominatim meminta maksimal ~1 request/detik dan User-Agent yang jelas.
 * Kita patuh dengan throttle + cache kecil di memory.
 */
const geocodeRouter = new Hono()
geocodeRouter.use('*', authMiddleware)

const querySchema = z.object({ q: z.string().min(2).max(300) })

const cache = new Map<string, { at: number; data: unknown }>()
let lastCallAt = 0
const CACHE_MS = 1000 * 60 * 60 * 24
const MIN_GAP_MS = 1100

geocodeRouter.get('/', async (c) => {
  const parsed = querySchema.safeParse(c.req.query())
  if (!parsed.success) return c.json({ error: 'Query alamat minimal 2 karakter' }, 400)

  const q = parsed.data.q.trim()
  const key = q.toLowerCase()
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return c.json(hit.data)

  const wait = MIN_GAP_MS - (Date.now() - lastCallAt)
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  lastCallAt = Date.now()

  try {
    const url = new URL('https://nominatim.openstreetmap.org/search')
    url.searchParams.set('format', 'jsonv2')
    url.searchParams.set('limit', '5')
    url.searchParams.set('q', q)
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'HubCatalog/1.0 (multi-tenant catalog geocoding)',
        Accept: 'application/json',
      },
    })
    if (!res.ok) return c.json({ error: 'Layanan geocoding sedang sibuk' }, 502)

    const raw = (await res.json()) as {
      lat?: string
      lon?: string
      display_name?: string
    }[]
    const data = {
      results: raw.map((r) => ({
        lat: Number(r.lat),
        lng: Number(r.lon),
        label: r.display_name ?? '',
      })).filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng)),
    }
    cache.set(key, { at: Date.now(), data })
    return c.json(data)
  } catch {
    return c.json({ error: 'Gagal menghubungi layanan geocoding' }, 502)
  }
})

export default geocodeRouter
