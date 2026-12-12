import { sql } from 'drizzle-orm'
import { db } from '../db'
import { stockMovements, stockReservations, itemLocationBalances } from '../db/schema'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Error mutasi stok berstatus HTTP; dilempar di dalam transaksi (rollback total). */
export class StockError extends Error {
  status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

type LockedItem = { id: string; stock_quantity: number; is_track_inventory: boolean; item_code: string }

/** Kunci baris catalog_items (id + tenant) — satu-satunya titik lock item. */
async function lockItemRow(tx: Tx, tenantId: string, itemId: string): Promise<LockedItem> {
  const rows = await tx.execute(sql`
    select id, stock_quantity, is_track_inventory, item_code
    from catalog_items
    where id = ${itemId} and tenant_id = ${tenantId}
    for update
  `)
  const item = (rows as unknown as Array<Record<string, unknown>>)[0] as LockedItem | undefined
  if (!item) throw new StockError(404, 'Item not found')
  if (!item.is_track_inventory) throw new StockError(400, 'Item does not track inventory')
  return item
}

/** Kunci (buat bila belum ada) baris saldo lokasi; lokasi wajib milik tenant. */
async function lockLocationBalance(tx: Tx, tenantId: string, itemId: string, locationId: string): Promise<number> {
  const locRows = await tx.execute(sql`
    select id from catalog_locations where id = ${locationId} and tenant_id = ${tenantId}
  `)
  if ((locRows as unknown as unknown[]).length === 0) throw new StockError(404, 'Location not found')

  await tx
    .insert(itemLocationBalances)
    .values({ tenantId, itemId, locationId, quantity: 0 })
    .onConflictDoNothing({ target: [itemLocationBalances.tenantId, itemLocationBalances.itemId, itemLocationBalances.locationId] })

  const rows = await tx.execute(sql`
    select quantity from item_location_balances
    where tenant_id = ${tenantId} and item_id = ${itemId} and location_id = ${locationId}
    for update
  `)
  const row = (rows as unknown as Array<{ quantity: number }>)[0]
  return Number(row.quantity)
}

/** Total kuantitas reservasi aktif: keseluruhan item dan pada satu lokasi. */
async function reservedQuantities(tx: Tx, tenantId: string, itemId: string, locationId?: string) {
  if (!locationId) {
    const rows = await tx.execute(sql`
      select coalesce(sum(quantity) filter (where status = 'active'), 0) as total
      from stock_reservations
      where tenant_id = ${tenantId} and item_id = ${itemId}
    `)
    const row = (rows as unknown as Array<{ total: string }>)[0]
    return { total: Number(row.total), atLocation: 0 }
  }
  const rows = await tx.execute(sql`
    select
      coalesce(sum(quantity) filter (where status = 'active'), 0) as total,
      coalesce(sum(quantity) filter (where status = 'active' and location_id = ${locationId}), 0) as at_location
    from stock_reservations
    where tenant_id = ${tenantId} and item_id = ${itemId}
  `)
  const row = (rows as unknown as Array<{ total: string; at_location: string }>)[0]
  return { total: Number(row.total), atLocation: Number(row.at_location) }
}

export interface ApplyStockMovementInput {
  itemId: string
  /** Delta bertanda: positif masuk, negatif keluar. Wajib integer. Salah satu dari delta/targetQuantity. */
  delta?: number
  /** Target absolut (opname): delta dihitung dari saldo terkunci saat ini (per lokasi bila locationId diisi). */
  targetQuantity?: number
  /** Lokasi mutasi; saldo per lokasi ikut bergerak. Tanpa lokasi, hanya saldo total. */
  locationId?: string | null
  /** Mutasi keluar wajib tidak menjebol stok terreservasi (default true kecuali konsumsi/opname). */
  ignoreReservations?: boolean
  movementType: string
  performedBy: string
  notes?: string | null
  referencePoId?: string | null
  referenceProjectId?: string | null
}

/**
 * Satu-satunya jalur mutasi stok: kunci item (+ saldo lokasi bila diberikan),
 * validasi reservasi untuk mutasi keluar, catat movement bertanda, update saldo.
 * Semua di dalam transaksi pemanggil.
 */
export async function applyStockMovement(
  tx: Tx,
  tenantId: string,
  input: ApplyStockMovementInput,
): Promise<{ stockBefore: number; stockAfter: number; movementId: string }> {
  if (input.targetQuantity !== undefined) {
    if (!Number.isInteger(input.targetQuantity) || input.targetQuantity < 0) {
      throw new StockError(400, 'Target kuantitas stok harus bilangan bulat ≥ 0')
    }
  } else if (!Number.isInteger(input.delta) || input.delta === 0) {
    throw new StockError(400, 'Kuantitas mutasi stok harus bilangan bulat tak-nol')
  }

  const item = await lockItemRow(tx, tenantId, input.itemId)
  const stockBefore = Number(item.stock_quantity)
  const locationId = input.locationId ?? null
  const locBefore = locationId ? await lockLocationBalance(tx, tenantId, input.itemId, locationId) : null

  const delta = input.targetQuantity !== undefined
    ? input.targetQuantity - (locationId ? (locBefore as number) : stockBefore)
    : (input.delta as number)
  if (delta === 0) {
    return { stockBefore, stockAfter: stockBefore, movementId: '' }
  }

  const stockAfter = stockBefore + delta
  if (stockAfter < 0) throw new StockError(400, 'Insufficient stock')

  if (delta < 0 && !input.ignoreReservations) {
    const reserved = await reservedQuantities(tx, tenantId, input.itemId, locationId ?? undefined)
    if (stockAfter < reserved.total) {
      throw new StockError(400, 'Stok tidak mencukupi (termasuk yang terreservasi)')
    }
    if (locationId && (locBefore as number) + delta < reserved.atLocation) {
      throw new StockError(400, 'Stok lokasi tidak mencukupi (termasuk yang terreservasi)')
    }
  }

  const [movement] = await tx
    .insert(stockMovements)
    .values({
      tenantId,
      catalogItemId: input.itemId,
      movementType: input.movementType,
      quantity: delta,
      stockBefore,
      stockAfter,
      locationId,
      referencePoId: input.referencePoId ?? null,
      referenceProjectId: input.referenceProjectId ?? null,
      performedBy: input.performedBy,
      notes: input.notes ?? null,
    })
    .returning({ id: stockMovements.id })

  await tx.execute(sql`
    update catalog_items
    set stock_quantity = ${stockAfter}, updated_at = now()
    where id = ${input.itemId} and tenant_id = ${tenantId}
  `)

  if (locationId) {
    await tx.execute(sql`
      update item_location_balances
      set quantity = ${(locBefore as number) + delta}, updated_at = now()
      where tenant_id = ${tenantId} and item_id = ${input.itemId} and location_id = ${locationId}
    `)
  }

  return { stockBefore, stockAfter, movementId: movement.id }
}

// ── Reservasi ───────────────────────────────────────────────────────────────

export interface ReserveStockInput {
  itemId: string
  quantity: number
  locationId?: string | null
  referenceType?: string
  referenceId?: string | null
  expiresAt?: string | null
}

/**
 * Buat reservasi aktif: kuantitas tidak boleh melebihi ketersediaan
 * (total dikurangi semua reservasi aktif; per lokasi bila locationId diisi).
 */
export async function reserveStock(tx: Tx, tenantId: string, userId: string, input: ReserveStockInput) {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    throw new StockError(400, 'Kuantitas reservasi harus bilangan bulat positif')
  }
  const item = await lockItemRow(tx, tenantId, input.itemId)
  const locationId = input.locationId ?? null
  const locBalance = locationId ? await lockLocationBalance(tx, tenantId, input.itemId, locationId) : null

  const reserved = await reservedQuantities(tx, tenantId, input.itemId, locationId ?? undefined)
  const availableTotal = Number(item.stock_quantity) - reserved.total
  if (input.quantity > availableTotal) {
    throw new StockError(400, 'Stok tersedia tidak mencukupi')
  }
  if (locationId && input.quantity > (locBalance as number) - reserved.atLocation) {
    throw new StockError(400, 'Stok lokasi tersedia tidak mencukupi')
  }

  const [row] = await tx
    .insert(stockReservations)
    .values({
      tenantId,
      itemId: input.itemId,
      locationId,
      quantity: input.quantity,
      status: 'active',
      referenceType: input.referenceType ?? 'manual',
      referenceId: input.referenceId ?? null,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      createdBy: userId,
    })
    .returning()
  return row
}

async function lockReservation(tx: Tx, tenantId: string, reservationId: string) {
  const rows = await tx.execute(sql`
    select id, item_id, location_id, quantity, status
    from stock_reservations
    where id = ${reservationId} and tenant_id = ${tenantId}
    for update
  `)
  const row = (rows as unknown as Array<Record<string, unknown>>)[0] as
    | { id: string; item_id: string; location_id: string | null; quantity: number; status: string }
    | undefined
  if (!row) throw new StockError(404, 'Reservation not found')
  return row
}

/** Lepaskan reservasi aktif (stok kembali tersedia penuh). */
export async function releaseReservation(tx: Tx, tenantId: string, reservationId: string) {
  const locked = await lockReservation(tx, tenantId, reservationId)
  if (locked.status !== 'active') throw new StockError(409, 'Reservasi sudah tidak aktif')
  const [row] = await tx
    .update(stockReservations)
    .set({ status: 'released', updatedAt: new Date() })
    .where(sql`id = ${reservationId} and tenant_id = ${tenantId}`)
    .returning()
  return row
}

/**
 * Konsumsi reservasi: stok keluar sebesar kuantitas reservasi (lokasi dari
 * reservasi kecuali ditimpa), reservasi ditandai consumed. Movement
 * pengecualian reservasi lain tidak berlaku untuk reservasi ini sendiri
 * karena statusnya diubah dalam transaksi yang sama setelah movement.
 */
export async function consumeReservation(
  tx: Tx,
  tenantId: string,
  userId: string,
  reservationId: string,
  opts: { locationId?: string | null; movementType?: string; notes?: string | null; referencePoId?: string | null; referenceProjectId?: string | null } = {},
) {
  const locked = await lockReservation(tx, tenantId, reservationId)
  if (locked.status !== 'active') throw new StockError(409, 'Reservasi sudah tidak aktif')

  const applied = await applyStockMovement(tx, tenantId, {
    itemId: locked.item_id,
    delta: -Number(locked.quantity),
    locationId: opts.locationId !== undefined ? opts.locationId : locked.location_id,
    ignoreReservations: true,
    movementType: opts.movementType ?? 'out_reservation',
    performedBy: userId,
    notes: opts.notes ?? null,
    referencePoId: opts.referencePoId ?? null,
    referenceProjectId: opts.referenceProjectId ?? null,
  })

  const [row] = await tx
    .update(stockReservations)
    .set({ status: 'consumed', updatedAt: new Date() })
    .where(sql`id = ${reservationId} and tenant_id = ${tenantId}`)
    .returning()
  return { reservation: row, ...applied }
}

/**
 * Ketersediaan terhitung untuk satu item (total dan opsional per lokasi).
 * Tiga angka yang dibedakan untuk pemanggil:
 * - stockQuantity: saldo fisik.
 * - availableQuantity (alias availableForNewReservation/availableForCheckout):
 *   sisa yang boleh diambil reservasi baru maupun checkout tanpa reservasi.
 * - availableForCheckoutWithReservation (hanya bila reservationId diberikan):
 *   availableQuantity + kuantitas reservasi spesifik itu — karena konsumsi
 *   reservasi melepas tahanannya sendiri dalam transaksi yang sama.
 */
export async function stockAvailability(tx: Tx, tenantId: string, itemId: string, locationId?: string, reservationId?: string) {
  const item = await lockItemRow(tx, tenantId, itemId)
  const reserved = await reservedQuantities(tx, tenantId, itemId, locationId)
  const stockQuantity = Number(item.stock_quantity)
  let location: { quantity: number; reservedQuantity: number; availableQuantity: number } | null = null
  if (locationId) {
    const locQty = await lockLocationBalance(tx, tenantId, itemId, locationId)
    location = {
      quantity: locQty,
      reservedQuantity: reserved.atLocation,
      availableQuantity: locQty - reserved.atLocation,
    }
  }

  const availableQuantity = stockQuantity - reserved.total
  let availableForCheckoutWithReservation = availableQuantity
  if (reservationId) {
    const rows = await tx.execute(sql`
      select id, item_id, location_id, quantity, status
      from stock_reservations
      where id = ${reservationId} and tenant_id = ${tenantId}
      for update
    `)
    const reservation = (rows as unknown as Array<Record<string, unknown>>)[0] as
      | { id: string; item_id: string; location_id: string | null; quantity: number; status: string }
      | undefined
    if (!reservation) throw new StockError(404, 'Reservation not found')
    if (reservation.item_id !== itemId) throw new StockError(400, 'Reservasi tidak cocok dengan item')
    if (reservation.status !== 'active') throw new StockError(409, 'Reservasi sudah tidak aktif')
    availableForCheckoutWithReservation = availableQuantity + Number(reservation.quantity)
  }

  return {
    itemId,
    stockQuantity,
    reservedQuantity: reserved.total,
    availableQuantity,
    availableForNewReservation: availableQuantity,
    availableForCheckout: availableQuantity,
    availableForCheckoutWithReservation,
    location,
  }
}
