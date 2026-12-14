import { Hono } from 'hono'
import { z } from 'zod'
import { eq, and, desc, or, isNull, asc, sql } from 'drizzle-orm'
import { db } from '../../../db'
import { stockPickings, stockPickingMoves, catalogItems, catalogLocations, clients, quotations, stockLots } from '../../../db/schema'
import { authMiddleware, type Variables as AuthVariables } from '../../../middleware/auth'
import { requireModuleAccess } from '../../../middleware/rbac'
import { tenantMiddleware, type TenantVariables } from '../../../middleware/tenant'
import { validate, getValidated } from '../../../middleware/validate'
import { platformScopeGuard } from '../../../lib/platform-scope'
import { nextDocumentNumber } from '../../../lib/document-sequences'
import { recordAuditTx } from '../../../lib/audit'
import { applyStockMovement, consumeReservation, releaseReservation, reserveStock, stockAvailability, StockError } from '../../../lib/stock'

type Variables = AuthVariables & TenantVariables

// Stock Picking (V1, keputusan Q7): GR existing tetap satu-langkah;
// picking dua-langkah berlaku untuk delivery/internal (dan receipt
// eksplisit). State diturunkan dari moves, bukan kolom status manual.
export const pickingsRouter = new Hono<{ Variables: Variables }>()
pickingsRouter.use('*', authMiddleware)
pickingsRouter.use('*', tenantMiddleware)
pickingsRouter.use('*', platformScopeGuard('/api/stock-pickings', (c) => c.json({ pickings: [], total: 0 })))
pickingsRouter.use('*', requireModuleAccess('procurement:read', 'procurement:write'))

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

class PickingError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) { super(message); this.status = status }
}

function auditMeta(c: any) {
  return { ipAddress: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || null, userAgent: c.req.header('user-agent') || null }
}

type MoveRow = {
  id: string; catalogItemId: string; sourceLocationId: string | null; destinationLocationId: string | null
  reservationId: string | null; quantityDemand: number; quantityReserved: number; quantityDone: number
  lotCode: string | null; serialNumbers: string[] | null
  lotAllocations: Array<{ lotId: string; lotCode: string; quantity: number }> | null
}

function computeState(picking: { cancelledAt: string | null }, moves: MoveRow[]): string {
  if (picking.cancelledAt) return 'cancelled'
  if (moves.length > 0 && moves.every((m) => m.quantityDone >= m.quantityDemand)) return 'done'
  if (moves.some((m) => m.quantityReserved > 0)) return 'assigned'
  return 'confirmed'
}

function serialize(picking: any, moves: MoveRow[]) {
  return { ...picking, state: computeState(picking, moves), moves }
}

async function loadPickingWithMoves(tx: Tx, tenantId: string, id: string) {
  const picking = await tx.query.stockPickings.findFirst({
    where: and(eq(stockPickings.id, id), eq(stockPickings.tenantId, tenantId)),
  })
  if (!picking) return null
  const moves = await tx.select().from(stockPickingMoves)
    .where(and(eq(stockPickingMoves.pickingId, id), eq(stockPickingMoves.tenantId, tenantId)))
    .orderBy(stockPickingMoves.createdAt)
  return { picking, moves: moves as unknown as MoveRow[] }
}

async function lockPicking(tx: Tx, tenantId: string, id: string) {
  const rows = await tx.execute(sql`
    select id, picking_number, type, cancelled_at from stock_pickings
    where id = ${id} and tenant_id = ${tenantId}
    for update
  `)
  const r = (rows as unknown as Array<Record<string, unknown>>)[0] as Record<string, unknown> | undefined
  if (!r) return null
  const moves = await tx.select().from(stockPickingMoves)
    .where(and(eq(stockPickingMoves.pickingId, id), eq(stockPickingMoves.tenantId, tenantId)))
    .orderBy(stockPickingMoves.createdAt)
  return {
    picking: {
      id: String(r.id), pickingNumber: String(r.picking_number), type: String(r.type),
      cancelledAt: (r.cancelled_at as string | null) ?? null,
    },
    moves: moves as unknown as MoveRow[],
  }
}

const createPickingSchema = z.object({
  type: z.enum(['receipt', 'delivery', 'internal']),
  origin: z.string().max(100).optional(),
  partnerId: z.string().uuid().nullable().optional(),
  quotationId: z.string().uuid().nullable().optional(),
  scheduledDate: z.string().optional(),
  lines: z.array(z.object({
    catalogItemId: z.string().uuid(),
    quantity: z.number().int().positive(),
    sourceLocationId: z.string().uuid().nullable().optional(),
    destinationLocationId: z.string().uuid().nullable().optional(),
    lotCode: z.string().max(100).optional(),
    serialNumbers: z.array(z.string().min(1).max(100)).max(1000).optional(),
  })).min(1),
})

pickingsRouter.post('/', validate(createPickingSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const body = getValidated<typeof createPickingSchema>(c, 'json')!

  try {
    const picking = await db.transaction(async (tx) => {
      if (body.partnerId) {
        const partner = await tx.query.clients.findFirst({
          where: and(eq(clients.id, body.partnerId), eq(clients.tenantId, tenant.tenantId)),
          columns: { id: true },
        })
        if (!partner) throw new PickingError(404, 'Partner not found in this tenant')
      }
      if (body.quotationId) {
        const quotation = await tx.query.quotations.findFirst({
          where: and(eq(quotations.id, body.quotationId), eq(quotations.tenantId, tenant.tenantId)),
          columns: { id: true },
        })
        if (!quotation) throw new PickingError(404, 'Quotation not found in this tenant')
      }

      const itemIds = [...new Set(body.lines.map((l) => l.catalogItemId))]
      const items = await tx.select({
        id: catalogItems.id, isTrackInventory: catalogItems.isTrackInventory, trackSerial: catalogItems.trackSerial, itemCode: catalogItems.itemCode,
      }).from(catalogItems).where(and(
        sql`${catalogItems.id} in ${itemIds}`,
        eq(catalogItems.tenantId, tenant.tenantId),
      ))
      if (items.length !== itemIds.length) throw new PickingError(404, 'Catalog item not found in this tenant')
      for (const it of items) {
        if (!it.isTrackInventory) throw new PickingError(400, `Item ${it.itemCode} tidak terlacak stok`)
      }
      const itemById = new Map(items.map((i) => [i.id, i]))
      const seenSerials = new Set<string>()
      for (const l of body.lines) {
        const it = itemById.get(l.catalogItemId)!
        if (it.trackSerial) {
          const serials = l.serialNumbers ?? []
          if (serials.length !== l.quantity) {
            throw new PickingError(400, `Item ${it.itemCode} terlacak serial: isi ${l.quantity} nomor seri`)
          }
          for (const sn of serials) {
            if (seenSerials.has(sn)) throw new PickingError(400, `Nomor seri ${sn} duplikat dalam picking ini`)
            seenSerials.add(sn)
          }
        }
      }

      const locationIds = [...new Set(body.lines.flatMap((l) => [l.sourceLocationId, l.destinationLocationId]).filter(Boolean) as string[])]
      if (locationIds.length > 0) {
        const locs = await tx.select({ id: catalogLocations.id }).from(catalogLocations).where(and(
          sql`${catalogLocations.id} in ${locationIds}`,
          eq(catalogLocations.tenantId, tenant.tenantId),
        ))
        if (locs.length !== locationIds.length) throw new PickingError(404, 'Catalog location not found in this tenant')
      }

      if (body.type === 'internal') {
        for (const l of body.lines) {
          if (!l.sourceLocationId || !l.destinationLocationId) {
            throw new PickingError(400, 'Transfer internal wajib lokasi asal dan tujuan')
          }
          if (l.sourceLocationId === l.destinationLocationId) {
            throw new PickingError(400, 'Lokasi asal dan tujuan transfer harus berbeda')
          }
        }
      }

      const pickingNumber = await nextDocumentNumber(tx, tenant.tenantId, 'stock_picking', new Date())
      const [row] = await tx.insert(stockPickings).values({
        tenantId: tenant.tenantId,
        pickingNumber,
        type: body.type,
        origin: body.origin ?? null,
        partnerId: body.partnerId ?? null,
        quotationId: body.quotationId ?? null,
        scheduledDate: body.scheduledDate ?? null,
        createdBy: authUser.id,
      }).returning()

      await tx.insert(stockPickingMoves).values(body.lines.map((l) => ({
        tenantId: tenant.tenantId,
        pickingId: row.id,
        catalogItemId: l.catalogItemId,
        sourceLocationId: l.sourceLocationId ?? null,
        destinationLocationId: l.destinationLocationId ?? null,
        quantityDemand: l.quantity,
        lotCode: l.lotCode ?? null,
        serialNumbers: l.serialNumbers ?? [],
      })))

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'picking.create', module: 'inventory', recordId: row.id,
        newValues: { pickingNumber, type: body.type, lines: body.lines.length },
      }, auditMeta(c))
      return row
    })
    const loaded = await loadPickingWithMoves(db as unknown as Tx, tenant.tenantId, picking.id)
    return c.json({ picking: loaded ? serialize(loaded.picking, loaded.moves) : picking }, 201)
  } catch (e) {
    if (e instanceof PickingError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

pickingsRouter.get('/', async (c) => {
  const tenant = c.get('tenant')
  const type = c.req.query('type')
  const stateFilter = c.req.query('state')
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 100)

  const conditions = [eq(stockPickings.tenantId, tenant.tenantId)]
  if (type) conditions.push(eq(stockPickings.type, type))
  const rows = await db.select().from(stockPickings)
    .where(and(...conditions))
    .orderBy(desc(stockPickings.createdAt))
    .limit(limit)

  const out = []
  for (const row of rows) {
    const moves = await db.select().from(stockPickingMoves)
      .where(and(eq(stockPickingMoves.pickingId, row.id), eq(stockPickingMoves.tenantId, tenant.tenantId)))
    const serialized = serialize(row, moves as unknown as MoveRow[])
    if (!stateFilter || serialized.state === stateFilter) out.push(serialized)
  }
  return c.json({ pickings: out, total: out.length })
})

pickingsRouter.get('/:id', async (c) => {
  const tenant = c.get('tenant')
  const { id } = c.req.param()
  const loaded = await loadPickingWithMoves(db as unknown as Tx, tenant.tenantId, id)
  if (!loaded) return c.json({ error: 'Picking not found' }, 404)
  return c.json({ picking: serialize(loaded.picking, loaded.moves) })
})

pickingsRouter.post('/:id/check-availability', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    const updated = await db.transaction(async (tx) => {
      const locked = await lockPicking(tx, tenant.tenantId, id)
      if (!locked) throw new PickingError(404, 'Picking not found')
      const state = computeState(locked.picking, locked.moves)
      if (state !== 'confirmed') {
        throw new PickingError(409, `Check Availability hanya untuk state confirmed (saat ini: ${state})`)
      }
      if (locked.picking.type === 'receipt') {
        throw new PickingError(409, 'Receipt tidak membutuhkan reservasi — langsung Validate')
      }

      for (const move of locked.moves) {
        if (move.quantityReserved > 0) continue
        const avail = await stockAvailability(tx, tenant.tenantId, move.catalogItemId, move.sourceLocationId ?? undefined)
        const available = avail.location ? avail.location.availableQuantity : avail.availableQuantity
        if (move.quantityDemand > available) {
          throw new PickingError(409, `Stok tidak mencukupi untuk item ${move.catalogItemId} (tersedia ${available}, diminta ${move.quantityDemand})`)
        }
        const reservation = await reserveStock(tx, tenant.tenantId, authUser.id, {
          itemId: move.catalogItemId,
          quantity: move.quantityDemand,
          locationId: move.sourceLocationId ?? undefined,
          referenceType: 'picking',
          referenceId: id,
        })
        await tx.update(stockPickingMoves)
          .set({ reservationId: reservation.id, quantityReserved: move.quantityDemand, updatedAt: new Date() })
          .where(eq(stockPickingMoves.id, move.id))
        move.quantityReserved = move.quantityDemand
        move.reservationId = reservation.id
      }

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'picking.check_availability', module: 'inventory', recordId: id,
        newValues: { pickingNumber: locked.picking.pickingNumber, moves: locked.moves.length },
      }, auditMeta(c))
      return serialize(locked.picking, locked.moves)
    })
    return c.json({ picking: updated })
  } catch (e) {
    if (e instanceof PickingError) return c.json({ error: e.message }, e.status)
    if (e instanceof StockError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

const validatePickingSchema = z.object({
  lines: z.array(z.object({
    moveId: z.string().uuid(),
    quantityDone: z.number().int().min(0),
  })).min(1),
  createBackorder: z.boolean().default(false),
})

pickingsRouter.post('/:id/validate', validate(validatePickingSchema, 'json'), async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()
  const body = getValidated<typeof validatePickingSchema>(c, 'json')!

  try {
    const result = await db.transaction(async (tx) => {
      const locked = await lockPicking(tx, tenant.tenantId, id)
      if (!locked) throw new PickingError(404, 'Picking not found')
      const state = computeState(locked.picking, locked.moves)
      if (state === 'done' || state === 'cancelled') {
        throw new PickingError(409, `Picking berstatus ${state} tidak dapat divalidasi`)
      }
      if (locked.picking.type !== 'receipt' && state !== 'assigned') {
        throw new PickingError(409, 'Check Availability harus dijalankan sebelum Validate')
      }

      type LotAlloc = { lotId: string; lotCode: string; quantity: number }
      const itemFlags = new Map<string, { trackSerial: boolean }>()
      {
        const ids = [...new Set(locked.moves.map((m) => m.catalogItemId))]
        const flagRows = await tx.select({ id: catalogItems.id, trackSerial: catalogItems.trackSerial }).from(catalogItems)
          .where(and(eq(catalogItems.tenantId, tenant.tenantId), sql`${catalogItems.id} in ${ids}`))
        for (const r of flagRows) itemFlags.set(r.id, { trackSerial: r.trackSerial })
      }
      const upsertLotQty = async (itemId: string, locationId: string | null, lotCode: string, serialNumber: string | null, delta: number) => {
        const conds = [
          eq(stockLots.tenantId, tenant.tenantId), eq(stockLots.itemId, itemId), eq(stockLots.lotCode, lotCode),
          serialNumber ? eq(stockLots.serialNumber, serialNumber) : isNull(stockLots.serialNumber),
          locationId ? eq(stockLots.locationId, locationId) : isNull(stockLots.locationId),
        ]
        const [existing] = await tx.select().from(stockLots).where(and(...conds)).limit(1)
        if (existing) {
          const newQty = existing.quantity + delta
          await tx.update(stockLots).set({ quantity: newQty, updatedAt: new Date() }).where(eq(stockLots.id, existing.id))
          return { ...existing, quantity: newQty }
        }
        const [row] = await tx.insert(stockLots).values({
          tenantId: tenant.tenantId, itemId, locationId, lotCode, serialNumber, quantity: delta,
        }).returning()
        return row
      }
      const receiveLots = async (move: (typeof locked.moves)[number], doneNow: number): Promise<LotAlloc[]> => {
        const allocs: LotAlloc[] = [...((move.lotAllocations as LotAlloc[] | null) ?? [])]
        const item = itemFlags.get(move.catalogItemId)
        if (item?.trackSerial) {
          const serials = ((move.serialNumbers as string[] | null) ?? []).slice(allocs.length, allocs.length + doneNow)
          if (serials.length < doneNow) throw new PickingError(400, 'Nomor seri belum lengkap untuk validasi ini')
          for (const sn of serials) {
            const lot = await upsertLotQty(move.catalogItemId, move.destinationLocationId ?? null, sn, sn, 1)
            allocs.push({ lotId: lot.id, lotCode: sn, quantity: 1 })
          }
        } else {
          const lotCode = move.lotCode || `BATCH-${locked.picking.pickingNumber}`
          const lot = await upsertLotQty(move.catalogItemId, move.destinationLocationId ?? null, lotCode, null, doneNow)
          allocs.push({ lotId: lot.id, lotCode, quantity: doneNow })
        }
        return allocs
      }
      const consumeLots = async (move: (typeof locked.moves)[number], doneNow: number): Promise<LotAlloc[]> => {
        const allocs: LotAlloc[] = [...((move.lotAllocations as LotAlloc[] | null) ?? [])]
        const item = itemFlags.get(move.catalogItemId)
        const conds = [eq(stockLots.tenantId, tenant.tenantId), eq(stockLots.itemId, move.catalogItemId)]
        if (move.sourceLocationId) {
          conds.push(or(eq(stockLots.locationId, move.sourceLocationId), isNull(stockLots.locationId))!)
        }
        const rows = await tx.select().from(stockLots).where(and(...conds))
          .orderBy(sql`${stockLots.expiryDate} asc nulls last`, asc(stockLots.createdAt))
        if (rows.length === 0) return allocs // stok lama tanpa lot: kompatibilitas mundur
        if (item?.trackSerial) {
          const needed = ((move.serialNumbers as string[] | null) ?? []).slice(allocs.length, allocs.length + doneNow)
          if (needed.length < doneNow) throw new PickingError(400, 'Nomor seri belum lengkap untuk validasi ini')
          for (const sn of needed) {
            const lot = rows.find((r) => r.serialNumber === sn && r.quantity > 0)
            if (!lot) throw new PickingError(400, `Nomor seri ${sn} tidak ditemukan di stok`)
            await tx.update(stockLots).set({ quantity: 0, updatedAt: new Date() }).where(eq(stockLots.id, lot.id))
            allocs.push({ lotId: lot.id, lotCode: sn, quantity: 1 })
          }
          return allocs
        }
        const total = rows.reduce((acc, r) => acc + r.quantity, 0)
        if (total < doneNow) throw new PickingError(400, 'Stok lot tidak mencukupi untuk validasi picking ini')
        let remain = doneNow
        for (const lot of rows) {
          if (remain <= 0) break
          if (lot.quantity <= 0) continue
          const take = Math.min(lot.quantity, remain)
          await tx.update(stockLots).set({ quantity: lot.quantity - take, updatedAt: new Date() }).where(eq(stockLots.id, lot.id))
          allocs.push({ lotId: lot.id, lotCode: lot.lotCode, quantity: take })
          remain -= take
        }
        return allocs
      }

      const moveById = new Map(locked.moves.map((m) => [m.id, m]))
      const doneByMove = new Map<string, number>()
      for (const line of body.lines) {
        const move = moveById.get(line.moveId)
        if (!move) throw new PickingError(404, 'Picking move not found')
        const remaining = move.quantityDemand - move.quantityDone
        if (line.quantityDone > remaining) {
          throw new PickingError(400, `Qty done melebihi sisa demand untuk item ${move.catalogItemId}`)
        }
        doneByMove.set(line.moveId, (doneByMove.get(line.moveId) ?? 0) + line.quantityDone)
      }

      const isPartial = locked.moves.some((m) => {
        const done = m.quantityDone + (doneByMove.get(m.id) ?? 0)
        return done < m.quantityDemand
      })
      if (isPartial && !body.createBackorder) {
        throw new PickingError(400, 'Validasi parsial memerlukan konfirmasi backorder (createBackorder=true)')
      }

      const type = locked.picking.type
      for (const move of locked.moves) {
        const doneNow = doneByMove.get(move.id) ?? 0
        if (doneNow === 0) continue

        if (type === 'receipt') {
          move.lotAllocations = await receiveLots(move, doneNow)
          await applyStockMovement(tx, tenant.tenantId, {
            itemId: move.catalogItemId,
            delta: doneNow,
            locationId: move.destinationLocationId,
            movementType: 'in_picking',
            performedBy: authUser.id,
            notes: `Picking ${locked.picking.pickingNumber} validate`,
          })
        } else {
          const allocsBefore = ((move.lotAllocations as LotAlloc[] | null) ?? []).length
          move.lotAllocations = await consumeLots(move, doneNow)
          if (type === 'internal') {
            const flag = itemFlags.get(move.catalogItemId)
            if (flag?.trackSerial) {
              const newAllocs = (move.lotAllocations as LotAlloc[]).slice(allocsBefore)
              for (const al of newAllocs) {
                await tx.update(stockLots).set({ locationId: move.destinationLocationId, quantity: 1, updatedAt: new Date() }).where(eq(stockLots.id, al.lotId))
              }
            } else {
              const newAllocs = (move.lotAllocations as LotAlloc[]).slice(allocsBefore)
              for (const al of newAllocs) {
                await upsertLotQty(move.catalogItemId, move.destinationLocationId ?? null, al.lotCode, null, al.quantity)
              }
            }
          }
          if (move.reservationId && doneNow === move.quantityReserved) {
            await consumeReservation(tx, tenant.tenantId, authUser.id, move.reservationId, {
              locationId: move.sourceLocationId ?? undefined,
              movementType: 'out_picking',
              notes: `Picking ${locked.picking.pickingNumber} validate`,
            })
          } else {
            if (move.reservationId) {
              await releaseReservation(tx, tenant.tenantId, move.reservationId)
            }
            if (doneNow > 0) {
              await applyStockMovement(tx, tenant.tenantId, {
                itemId: move.catalogItemId,
                delta: -doneNow,
                locationId: move.sourceLocationId,
                movementType: 'out_picking',
                performedBy: authUser.id,
                notes: `Picking ${locked.picking.pickingNumber} validate`,
              })
            }
          }
          if (type === 'internal') {
            await applyStockMovement(tx, tenant.tenantId, {
              itemId: move.catalogItemId,
              delta: doneNow,
              locationId: move.destinationLocationId,
              movementType: 'in_picking',
              performedBy: authUser.id,
              notes: `Picking ${locked.picking.pickingNumber} transfer masuk`,
            })
          }
        }

        move.quantityDone += doneNow
        move.quantityReserved = 0
        move.reservationId = null
        await tx.update(stockPickingMoves)
          .set({ quantityDone: move.quantityDone, quantityReserved: 0, reservationId: null, lotAllocations: move.lotAllocations, updatedAt: new Date() })
          .where(eq(stockPickingMoves.id, move.id))
      }

      let backorder: { id: string; pickingNumber: string } | null = null
      if (isPartial && body.createBackorder) {
        const backorderNumber = await nextDocumentNumber(tx, tenant.tenantId, 'stock_picking', new Date())
        const [bo] = await tx.insert(stockPickings).values({
          tenantId: tenant.tenantId,
          pickingNumber: backorderNumber,
          type: locked.picking.type,
          origin: locked.picking.pickingNumber,
          backorderOfId: id,
          createdBy: authUser.id,
        }).returning()
        const remainders = locked.moves.filter((m) => m.quantityDone < m.quantityDemand)
        await tx.insert(stockPickingMoves).values(remainders.map((m) => ({
          tenantId: tenant.tenantId,
          pickingId: bo.id,
          catalogItemId: m.catalogItemId,
          sourceLocationId: m.sourceLocationId,
          destinationLocationId: m.destinationLocationId,
          quantityDemand: m.quantityDemand - m.quantityDone,
        })))
        backorder = { id: bo.id, pickingNumber: bo.pickingNumber }

        // Sisa demand picking asal dipindah ke backorder; demand picking asal
        // disamakan dengan yang selesai agar state computed-nya 'done'.
        for (const move of locked.moves) {
          if (move.quantityDone < move.quantityDemand) {
            await tx.update(stockPickingMoves)
              .set({ quantityDemand: move.quantityDone, updatedAt: new Date() })
              .where(eq(stockPickingMoves.id, move.id))
            move.quantityDemand = move.quantityDone
          }
        }
      }

      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'picking.validate', module: 'inventory', recordId: id,
        newValues: { pickingNumber: locked.picking.pickingNumber, partial: isPartial, backorderId: backorder?.id ?? null },
      }, auditMeta(c))

      return { picking: serialize(locked.picking, locked.moves), backorder }
    })
    return c.json(result)
  } catch (e) {
    if (e instanceof PickingError) return c.json({ error: e.message }, e.status)
    if (e instanceof StockError) return c.json({ error: e.message }, e.status)
    throw e
  }
})

pickingsRouter.post('/:id/cancel', async (c) => {
  const tenant = c.get('tenant')
  const authUser = c.get('user')
  const { id } = c.req.param()

  try {
    await db.transaction(async (tx) => {
      const locked = await lockPicking(tx, tenant.tenantId, id)
      if (!locked) throw new PickingError(404, 'Picking not found')
      const state = computeState(locked.picking, locked.moves)
      if (state === 'done' || state === 'cancelled') {
        throw new PickingError(409, `Picking berstatus ${state} tidak dapat dibatalkan`)
      }
      for (const move of locked.moves) {
        if (move.reservationId) {
          await releaseReservation(tx, tenant.tenantId, move.reservationId).catch(() => {})
        }
      }
      await tx.update(stockPickings)
        .set({ cancelledAt: new Date(), cancelledBy: authUser.id, updatedAt: new Date() })
        .where(eq(stockPickings.id, id))
      await recordAuditTx(tx, tenant.tenantId, authUser.id, {
        action: 'picking.cancel', module: 'inventory', recordId: id,
        oldValues: { state },
      }, auditMeta(c))
    })
  } catch (e) {
    if (e instanceof PickingError) return c.json({ error: e.message }, e.status)
    if (e instanceof StockError) return c.json({ error: e.message }, e.status)
    throw e
  }

  return c.json({ message: 'Picking cancelled' })
})

export default pickingsRouter
