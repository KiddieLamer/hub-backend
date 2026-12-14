import { pgTable, uuid, varchar, text, timestamp, integer, boolean, date } from 'drizzle-orm/pg-core'

export const tenants = pgTable('tenants', {
  // 1. Identitas & Profil Perusahaan
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  slug: varchar('slug', { length: 100 }).notNull().unique(),
  website: varchar('website', { length: 255 }),
  customDomain: varchar('custom_domain', { length: 255 }).unique(),
  logoUrl: text('logo_url'),
  // Document Layout per tenant (padanan Odoo General Settings >
  // Companies > Document Layout): varian tampilan dokumen cetak
  // (quotation/invoice preview) + warna/identitas dokumen.
  docLayout: varchar('doc_layout', { length: 20 }).default('light').notNull(),
  docPrimaryColor: varchar('doc_primary_color', { length: 7 }).default('#714B67').notNull(),
  docSecondaryColor: varchar('doc_secondary_color', { length: 7 }).default('#111827').notNull(),
  docTagline: text('doc_tagline'),
  docFooter: text('doc_footer'),
  // Pengaturan Invoicing/Sales per tenant (padanan blok Settings Odoo).
  defaultSaleTaxId: uuid('default_sale_tax_id'),
  currency: varchar('currency', { length: 10 }).default('IDR').notNull(),
  lockDate: date('lock_date'),
  defaultPurchaseTaxId: uuid('default_purchase_tax_id'),
  quotationValidityDays: integer('quotation_validity_days').default(30).notNull(),
  saleWarningsEnabled: boolean('sale_warnings_enabled').default(true).notNull(),
  lockConfirmedSales: boolean('lock_confirmed_sales').default(true).notNull(),
  showMargins: boolean('show_margins').default(false).notNull(),
  phoneNumber: varchar('phone_number', { length: 20 }),
  email: varchar('email', { length: 255 }),

  // 2. Isolasi Multi-Tenant
  // Model: shared-schema + kolom tenant_id di tiap tabel tenant-scoped.
  // TIDAK pakai schema-per-tenant (backup/restore per-tenant tidak scalable).
  // Keamanan isolasi di-enforce di query layer (filter tenant_id) + middleware.

  // Industry category for role/position templates (Fase 2).
  // jasa-lapangan | hotel | konsultan | umum
  category: varchar('category', { length: 50 }).default('umum').notNull(),

  // Fase 3: nominal (rupiah) yang menaikkan approval ke owner.
  approvalThreshold: integer('approval_threshold').default(10000000).notNull(),

  // 3. Legalitas & Kepatuhan
  taxId: varchar('tax_id', { length: 50 }),
  address: text('address'),
  gmapLink: text('gmap_link'),
  gdriveLink: text('gdrive_link'),

  // 3b. Rekening operasional (dipakai kartu Saldo Kas di window Finance)
  bankName: varchar('bank_name', { length: 100 }),
  bankAccountNumber: varchar('bank_account_number', { length: 50 }),

  // 3c. Awal tahun fiskal (P2-reporting): bulan 1–12, default Januari (kalender).
  fiscalYearStartMonth: integer('fiscal_year_start_month').default(1).notNull(),

  // 3a. Akun sosial media perusahaan (URL profil).
  tiktokUrl: text('tiktok_url'),
  instagramUrl: text('instagram_url'),
  facebookUrl: text('facebook_url'),
  youtubeUrl: text('youtube_url'),
  xUrl: text('x_url'),
  threadsUrl: text('threads_url'),

  // 4. Paket & Status Subskripsi
  plan: varchar('plan', { length: 50 }).default('free').notNull(),
  status: varchar('status', { length: 20 }).default('active').notNull(),
  maxUsers: integer('max_users').default(5).notNull(),
  trialEndsAt: timestamp('trial_ends_at'),

  // 5. Hub-admin platform scope.
  // Tenant "platform" hanya untuk hub-admin (mis. "Hub Platform"). Dipakai
  // sebagai workspace pribadi hub-admin dan TIDAK muncul di daftar company
  // member biasa. Digunakan untuk memfilter tenant platform di listing.
  isPlatformTenant: boolean('is_platform_tenant').default(false).notNull(),

  // 6. Audit & Tracking
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
})

export type Tenant = typeof tenants.$inferSelect
export type NewTenant = typeof tenants.$inferInsert
