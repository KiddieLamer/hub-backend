import { pgTable, uuid, varchar, integer, decimal, timestamp, unique, jsonb, date } from 'drizzle-orm/pg-core'
import { tenants } from './tenants'
import { clients } from './clients'
import { users } from './users'
import { catalogItems } from './catalog-items'
import { catalogLocations } from './catalog-locations'
import { stockReservations } from './stock-reservations'
import { stockMovements } from './stock-movements'
import { posSessions, posTables, posStores, posGiftcards } from './pos-sessions'

/**
 * P1-c/P2-c — ledger penjualan POS. Checkout menulis sale + lines +
 * movement stok dalam satu transaksi; jurnal penjualan diposting dari
 * sale yang sama (sourceType 'pos_sale'). Harga/biaya adalah snapshot
 * master terkunci saat checkout.
 */
export const posSales = pgTable('pos_sales', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  saleNumber: varchar('sale_number', { length: 100 }).notNull(),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'set null' }),
  soldBy: uuid('sold_by').references(() => users.id, { onDelete: 'restrict' }).notNull(),
  sessionId: uuid('session_id').references(() => posSessions.id, { onDelete: 'set null' }),
  paymentMethod: varchar('payment_method', { length: 30 }).default('cash').notNull(),
  note: varchar('note', { length: 500 }).default('').notNull(),
  invoiceId: uuid('invoice_id'),
  total: decimal('total', { precision: 15, scale: 2 }).default('0.00').notNull(),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  taxRate: decimal('tax_rate', { precision: 5, scale: 2 }),
  refundedAmount: decimal('refunded_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  refundedTaxAmount: decimal('refunded_tax_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  orderDiscountPct: integer('order_discount_pct').default(0).notNull(),
  orderDiscountAmount: decimal('order_discount_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  pricelistId: uuid('pricelist_id'),
  tableId: uuid('table_id').references(() => posTables.id, { onDelete: 'set null' }),
  storeId: uuid('store_id').references(() => posStores.id, { onDelete: 'set null' }),
  kitchenStage: varchar('kitchen_stage', { length: 30 }).default('').notNull(),
  nextCourse: integer('next_course').default(1).notNull(),
  tipAmount: decimal('tip_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  shipLaterDate: date('ship_later_date'),
  status: varchar('status', { length: 20 }).default('posted').notNull(),
  soldAt: timestamp('sold_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  unique('pos_sales_tenant_number_unique').on(table.tenantId, table.saleNumber),
])

export type PosSale = typeof posSales.$inferSelect
export type NewPosSale = typeof posSales.$inferInsert

export const posSaleLines = pgTable('pos_sale_lines', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  posSaleId: uuid('pos_sale_id').references(() => posSales.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: uuid('catalog_item_id').references(() => catalogItems.id, { onDelete: 'restrict' }).notNull(),
  locationId: uuid('location_id').references(() => catalogLocations.id, { onDelete: 'set null' }),
  reservationId: uuid('reservation_id').references(() => stockReservations.id, { onDelete: 'set null' }),
  stockMovementId: uuid('stock_movement_id').references(() => stockMovements.id, { onDelete: 'set null' }),
  quantity: integer('quantity').notNull(),
  unitPrice: decimal('unit_price', { precision: 15, scale: 2 }).notNull(),
  unitCost: decimal('unit_cost', { precision: 15, scale: 2 }).default('0.00').notNull(),
  itemName: varchar('item_name', { length: 255 }).default('').notNull(),
  discountPct: integer('discount_pct').default(0).notNull(),
  discountAmount: decimal('discount_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  note: varchar('note', { length: 500 }).default('').notNull(),
  refundedQuantity: integer('refunded_quantity').default(0).notNull(),
  serialNumbers: jsonb('serial_numbers').$type<string[]>().default([]).notNull(),
  returnedSerialNumbers: jsonb('returned_serial_numbers').$type<string[]>().default([]).notNull(),
  course: integer('course').default(1).notNull(),
  lotAllocations: jsonb('lot_allocations').$type<Array<{ lotId: string; lotCode: string; quantity: number }>>().default([]).notNull(),
  refundedAmount: decimal('refunded_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

/**
 * Pembayaran per metode (split payment ala Odoo POS): satu penjualan
 * dapat dibayar tunai + QRIS + transfer sekaligus. Header pos_sales
 * tetap menyimpan metode utama ('split' bila >1) untuk kompatibilitas;
 * closing sesi membaca tabel ini (fallback ke header untuk penjualan
 * lama tanpa baris pembayaran).
 */
export const posSalePayments = pgTable('pos_sale_payments', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  posSaleId: uuid('pos_sale_id').references(() => posSales.id, { onDelete: 'cascade' }).notNull(),
  method: varchar('method', { length: 30 }).notNull(), // cash | transfer | qris | card | account | giftcard
  giftcardId: uuid('giftcard_id').references(() => posGiftcards.id, { onDelete: 'set null' }),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type PosSaleLine = typeof posSaleLines.$inferSelect
export type NewPosSaleLine = typeof posSaleLines.$inferInsert
export type PosSalePayment = typeof posSalePayments.$inferSelect
export type NewPosSalePayment = typeof posSalePayments.$inferInsert

/**
 * Buku akun pelanggan (ala Odoo Customer Account): deposit =
 * kredit pelanggan, charge = utang dari penjualan via akun,
 * settle memakai pembayaran pelunasan (settled_amount di charge).
 */
export const customerAccountEntries = pgTable('customer_account_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'cascade' }).notNull(),
  kind: varchar('kind', { length: 20 }).notNull(), // deposit | charge | settle
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  settledAmount: decimal('settled_amount', { precision: 15, scale: 2 }).default('0.00').notNull(),
  saleId: uuid('sale_id').references(() => posSales.id, { onDelete: 'set null' }),
  note: varchar('note', { length: 255 }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type CustomerAccountEntry = typeof customerAccountEntries.$inferSelect
export type NewCustomerAccountEntry = typeof customerAccountEntries.$inferInsert

/** Poin loyalitas: earn positif, redeem negatif. */
export const loyaltyEntries = pgTable('loyalty_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  clientId: uuid('client_id').references(() => clients.id, { onDelete: 'cascade' }).notNull(),
  kind: varchar('kind', { length: 20 }).notNull(), // earn | redeem
  points: integer('points').notNull(),
  saleId: uuid('sale_id').references(() => posSales.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export type LoyaltyEntry = typeof loyaltyEntries.$inferSelect
export type NewLoyaltyEntry = typeof loyaltyEntries.$inferInsert

/** Booking meja resto (reservasi sederhana dari POS). */
export const posTableBookings = pgTable('pos_table_bookings', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  tableId: uuid('table_id').references(() => posTables.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  phone: varchar('phone', { length: 50 }),
  startsAt: timestamp('starts_at').notNull(),
  guests: integer('guests').default(0).notNull(),
  status: varchar('status', { length: 30 }).default('booked').notNull(), // booked | checked_in | no_show | done | cancelled
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type PosTableBooking = typeof posTableBookings.$inferSelect
export type NewPosTableBooking = typeof posTableBookings.$inferInsert
