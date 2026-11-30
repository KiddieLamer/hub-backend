import { Hono } from 'hono'
import { and, eq, inArray, isNull, lt, lte, notInArray } from 'drizzle-orm'
import { db } from '../../db'
import {
  invoices,
  supportTickets,
  projects,
  projectMilestones,
  tasks,
  clientSubscriptions,
  catalogVouchers,
  catalogItems,
  stockCounts,
  assets,
  notifications,
  expenseClaims,
  departmentBudgets,
  financeDeposits,
  purchaseOrders,
  goodsReceipts,
  quotations,
  warrantiesInsurances,
  bookings,
} from '../../db/schema'
import { authMiddleware, type Variables } from '../../middleware/auth'
import { tenantMiddleware, type TenantVariables } from '../../middleware/tenant'

type CtxVariables = Variables & TenantVariables

const router = new Hono<{ Variables: CtxVariables }>()
router.use('*', authMiddleware)
router.use('*', tenantMiddleware)

type Severity = 'critical' | 'warning' | 'info'
interface Recommendation {
  id: string
  module: string
  kind: string
  title: string
  description: string
  severity: Severity
  count: number
  metric?: string
  href?: string
}

const today = () => new Date().toISOString().slice(0, 10)
const daysFromNow = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10)

/**
 * Agregasi sinyal nyata lintas modul untuk kartu rekomendasi Ranpo AI.
 * Semua query di-scope oleh tenant middleware. Tidak ada data mock.
 */
router.get('/', async (c) => {
  const tenant = c.get('tenant')
  const user = c.get('user')
  const tid = tenant.tenantId
  const t = today()
  const soon = daysFromNow(7)
  const warrantySoon = daysFromNow(30)
  const twoDaysAgo = new Date(Date.now() - 2 * 86400000)
  const now = new Date()
  const cards: Recommendation[] = []

  const [overdueInvoices] = await Promise.all([
    db.select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber, grandTotal: invoices.grandTotal, amountPaid: invoices.amountPaid })
      .from(invoices)
      .where(and(
        eq(invoices.tenantId, tid),
        lt(invoices.dueDate, t),
        notInArray(invoices.status, ['paid', 'cancelled', 'void']),
        isNull(invoices.deletedAt),
      ))
      .limit(20),
  ])
  if (overdueInvoices.length > 0) {
    const total = overdueInvoices.reduce((s, i) => s + Number(i.grandTotal ?? 0) - Number(i.amountPaid ?? 0), 0)
    cards.push({
      id: 'invoice-overdue', module: 'finance', kind: 'invoice',
      title: `${overdueInvoices.length} invoice jatuh tempo`,
      description: 'Tagihan sudah lewat due date dan belum lunas. Prioritaskan penagihan.',
      severity: 'critical', count: overdueInvoices.length,
      metric: `Rp${Math.round(total).toLocaleString('id-ID')}`, href: 'finance',
    })
  }

  const expiringQuotations = await db.select({ id: quotations.id }).from(quotations)
    .where(and(eq(quotations.tenantId, tid), lte(quotations.validUntil, soon), notInArray(quotations.status, ['accepted', 'declined', 'expired', 'converted_to_invoice'])))
  if (expiringQuotations.length > 0) {
    cards.push({
      id: 'quotation-expiring', module: 'crm', kind: 'quotation',
      title: `${expiringQuotations.length} penawaran hampir kadaluarsa`,
      description: 'Quotation perlu ditindaklanjuti sebelum valid until.',
      severity: 'warning', count: expiringQuotations.length, href: 'crm',
    })
  }

  const expiringWarranties = await db.select({ id: warrantiesInsurances.id }).from(warrantiesInsurances)
    .where(and(eq(warrantiesInsurances.tenantId, tid), lte(warrantiesInsurances.endDate, warrantySoon), eq(warrantiesInsurances.status, 'active')))
  if (expiringWarranties.length > 0) {
    cards.push({
      id: 'warranty-crm-expiring', module: 'crm', kind: 'warranty',
      title: `${expiringWarranties.length} garansi/asuransi klien hampir habis`,
      description: 'Perpanjang atau konfirmasi ulang dengan klien.',
      severity: 'warning', count: expiringWarranties.length, href: 'crm',
    })
  }

  const overdueBookings = await db.select({ id: bookings.id }).from(bookings)
    .where(and(eq(bookings.tenantId, tid), lt(bookings.date, t), notInArray(bookings.status, ['completed', 'cancelled'])))
  if (overdueBookings.length > 0) {
    cards.push({
      id: 'booking-overdue', module: 'crm', kind: 'booking',
      title: `${overdueBookings.length} booking belum diselesaikan`,
      description: 'Tanggal booking sudah lewat dan belum completed/cancelled.',
      severity: 'info', count: overdueBookings.length, href: 'crm',
    })
  }

  const submittedClaims = await db.select({ id: expenseClaims.id }).from(expenseClaims)
    .where(and(eq(expenseClaims.tenantId, tid), eq(expenseClaims.status, 'submitted')))
  if (submittedClaims.length > 0) {
    cards.push({
      id: 'expense-pending', module: 'finance', kind: 'expense',
      title: `${submittedClaims.length} klaim biaya menunggu approval`,
      description: 'Klaim karyawan perlu disetujui atau ditolak.',
      severity: 'warning', count: submittedClaims.length, href: 'finance',
    })
  }

  const currentMonth = Number(t.slice(5, 7))
  const currentYear = Number(t.slice(0, 4))
  const overBudget = await db.select({ id: departmentBudgets.id, allocatedBudget: departmentBudgets.allocatedBudget, usedBudget: departmentBudgets.usedBudget })
    .from(departmentBudgets)
    .where(and(eq(departmentBudgets.tenantId, tid), eq(departmentBudgets.periodMonth, currentMonth), eq(departmentBudgets.periodYear, currentYear)))
  const over = overBudget.filter((b) => Number(b.usedBudget) > Number(b.allocatedBudget))
  if (over.length > 0) {
    cards.push({
      id: 'budget-overrun', module: 'finance', kind: 'budget',
      title: `${over.length} anggaran departemen terlampaui`,
      description: 'Realisasi biaya melebihi alokasi bulan ini.',
      severity: 'critical', count: over.length, href: 'finance',
    })
  }

  const unallocatedDeposits = await db.select({ id: financeDeposits.id }).from(financeDeposits)
    .where(and(eq(financeDeposits.tenantId, tid), eq(financeDeposits.isAllocated, false)))
  if (unallocatedDeposits.length > 0) {
    cards.push({
      id: 'deposit-unallocated', module: 'finance', kind: 'deposit',
      title: `${unallocatedDeposits.length} uang muka belum dialokasi`,
      description: 'Deposit pelanggan belum dialokasikan ke tagihan.',
      severity: 'info', count: unallocatedDeposits.length, href: 'finance',
    })
  }

  const pendingPo = await db.select({ id: purchaseOrders.id }).from(purchaseOrders)
    .where(and(eq(purchaseOrders.tenantId, tid), eq(purchaseOrders.status, 'pending_approval'), isNull(purchaseOrders.deletedAt)))
  if (pendingPo.length > 0) {
    cards.push({
      id: 'po-pending', module: 'procurement', kind: 'po',
      title: `${pendingPo.length} PO menunggu approval`,
      description: 'Purchase order belum disetujui sehingga proses pengadaan tertunda.',
      severity: 'warning', count: pendingPo.length, href: 'procurement',
    })
  }

  const damagedGr = await db.select({ id: goodsReceipts.id }).from(goodsReceipts)
    .where(and(eq(goodsReceipts.tenantId, tid), eq(goodsReceipts.status, 'damaged_items')))
  if (damagedGr.length > 0) {
    cards.push({
      id: 'gr-damaged', module: 'procurement', kind: 'goods_receipt',
      title: `${damagedGr.length} barang diterima dalam kondisi rusak`,
      description: 'Goods receipt perlu Process Return ke supplier.',
      severity: 'warning', count: damagedGr.length, href: 'procurement',
    })
  }

  const breachedTickets = await db.select({ id: supportTickets.id })
    .from(supportTickets)
    .where(and(
      eq(supportTickets.tenantId, tid),
      lt(supportTickets.slaDueDate, now),
      notInArray(supportTickets.status, ['resolved', 'closed']),
    ))
    .limit(20)
  if (breachedTickets.length > 0) {
    cards.push({
      id: 'ticket-sla', module: 'support', kind: 'ticket',
      title: `${breachedTickets.length} tiket lewat SLA`,
      description: 'Tiket support belum selesai melewati batas waktu SLA.',
      severity: 'critical', count: breachedTickets.length, href: 'support',
    })
  }

  const overdueProjects = await db.select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(
      eq(projects.tenantId, tid),
      lt(projects.endDate, t),
      notInArray(projects.status, ['completed', 'cancelled']),
      isNull(projects.deletedAt),
    ))
    .limit(20)
  if (overdueProjects.length > 0) {
    cards.push({
      id: 'project-overdue', module: 'projects', kind: 'project',
      title: `${overdueProjects.length} project terlambat`,
      description: `Tanggal selesai sudah lewat: ${overdueProjects.slice(0, 2).map((p) => p.name).join(', ')}.`,
      severity: 'critical', count: overdueProjects.length, href: 'projects',
    })
  }

  const tenantProjectIds = (await db.select({ id: projects.id }).from(projects).where(eq(projects.tenantId, tid))).map((p) => p.id)
  const overdueMilestones = tenantProjectIds.length > 0
    ? await db.select({ id: projectMilestones.id, title: projectMilestones.title })
        .from(projectMilestones)
        .where(and(inArray(projectMilestones.projectId, tenantProjectIds), lt(projectMilestones.dueDate, t), eq(projectMilestones.status, 'open')))
        .limit(20)
    : []
  if (overdueMilestones.length > 0) {
    cards.push({
      id: 'milestone-overdue', module: 'projects', kind: 'milestone',
      title: `${overdueMilestones.length} milestone belum selesai`,
      description: 'Milestone sudah melewati tanggal target.',
      severity: 'warning', count: overdueMilestones.length, href: 'projects',
    })
  }

  const allTasks = tenantProjectIds.length > 0
    ? await db.select({ id: tasks.id, title: tasks.title, dueDate: tasks.dueDate, assignedTo: tasks.assignedTo, columnId: tasks.columnId })
        .from(tasks)
        .where(and(inArray(tasks.projectId, tenantProjectIds), isNull(tasks.deletedAt)))
        .limit(500)
    : []
  const overdueTasks = allTasks.filter((x) => x.dueDate && x.dueDate < now)
  if (overdueTasks.length > 0) {
    cards.push({
      id: 'task-overdue', module: 'projects', kind: 'task',
      title: `${overdueTasks.length} task terlambat`,
      description: 'Task dengan due date terlewat masih perlu ditindaklanjuti.',
      severity: 'warning', count: overdueTasks.length, href: 'projects',
    })
  }
  const unassigned = allTasks.filter((x) => !x.assignedTo)
  if (unassigned.length > 0) {
    cards.push({
      id: 'task-unassigned', module: 'projects', kind: 'task',
      title: `${unassigned.length} task tanpa penanggung jawab`,
      description: 'Tugas belum di-assign sehingga berisiko tidak dikerjakan.',
      severity: 'info', count: unassigned.length, href: 'projects',
    })
  }
  const expiringSubs = await db.select({ id: clientSubscriptions.id })
    .from(clientSubscriptions)
    .where(and(eq(clientSubscriptions.tenantId, tid), lte(clientSubscriptions.endDate, soon), eq(clientSubscriptions.status, 'active')))
  if (expiringSubs.length > 0) {
    cards.push({
      id: 'subscription-expiring', module: 'catalog', kind: 'subscription',
      title: `${expiringSubs.length} langganan segera berakhir`,
      description: 'Langganan aktif berakhir dalam 7 hari. Cek renewal / auto-renew.',
      severity: 'warning', count: expiringSubs.length, href: 'catalog',
    })
  }

  const expiringVouchers = await db.select({ id: catalogVouchers.id })
    .from(catalogVouchers)
    .where(and(eq(catalogVouchers.tenantId, tid), lte(catalogVouchers.endDate, soon), eq(catalogVouchers.status, 'active')))
  if (expiringVouchers.length > 0) {
    cards.push({
      id: 'voucher-expiring', module: 'catalog', kind: 'voucher',
      title: `${expiringVouchers.length} voucher hampir kedaluwarsa`,
      description: 'Voucher aktif berakhir dalam 7 hari.',
      severity: 'info', count: expiringVouchers.length, href: 'catalog',
    })
  }

  const lowStock = await db.select({ id: catalogItems.id, name: catalogItems.name, stockQuantity: catalogItems.stockQuantity })
    .from(catalogItems)
    .where(and(eq(catalogItems.tenantId, tid), eq(catalogItems.isTrackInventory, true), lte(catalogItems.stockQuantity, 5), eq(catalogItems.status, 'active')))
    .limit(20)
  if (lowStock.length > 0) {
    cards.push({
      id: 'low-stock', module: 'catalog', kind: 'stock',
      title: `${lowStock.length} item stoknya menipis`,
      description: 'Stok tersisa ≤ 5 unit. Segera tambah atau buat opname.',
      severity: 'warning', count: lowStock.length,
      metric: lowStock.slice(0, 2).map((i) => i.name).join(', '), href: 'catalog',
    })
  }

  const staleOpname = await db.select({ id: stockCounts.id, code: stockCounts.code })
    .from(stockCounts)
    .where(and(eq(stockCounts.tenantId, tid), eq(stockCounts.status, 'draft'), lt(stockCounts.createdAt, twoDaysAgo)))
  if (staleOpname.length > 0) {
    cards.push({
      id: 'opname-stale', module: 'catalog', kind: 'opname',
      title: `${staleOpname.length} sesi opname belum diselesaikan`,
      description: 'Sesi draft sudah lebih dari 2 hari. Selesaikan atau batalkan.',
      severity: 'info', count: staleOpname.length, href: 'catalog',
    })
  }

  const warrantyExpiring = await db.select({ id: assets.id, name: assets.name })
    .from(assets)
    .where(and(eq(assets.tenantId, tid), lte(assets.warrantyExpiryDate, warrantySoon), isNull(assets.deletedAt)))
    .limit(20)
  if (warrantyExpiring.length > 0) {
    cards.push({
      id: 'warranty-expiring', module: 'assets', kind: 'warranty',
      title: `${warrantyExpiring.length} aset garansi hampir habis`,
      description: 'Garansi berakhir dalam 30 hari. Cek perpanjangan atau klaim.',
      severity: 'warning', count: warrantyExpiring.length,
      metric: warrantyExpiring.slice(0, 2).map((a) => a.name).join(', '), href: 'assets',
    })
  }

  const brokenAssets = await db.select({ id: assets.id }).from(assets)
    .where(and(eq(assets.tenantId, tid), eq(assets.status, 'broken'), isNull(assets.deletedAt)))
  if (brokenAssets.length > 0) {
    cards.push({
      id: 'asset-broken', module: 'assets', kind: 'asset',
      title: `${brokenAssets.length} aset rusak`,
      description: 'Aset berstatus broken perlu perbaikan atau disposisi.',
      severity: 'warning', count: brokenAssets.length, href: 'assets',
    })
  }

  const unread = await db.select({ id: notifications.id }).from(notifications)
    .where(and(eq(notifications.userId, user.id), eq(notifications.read, false)))
  if (unread.length > 0) {
    cards.push({
      id: 'unread-notifications', module: 'notifications', kind: 'notification',
      title: `${unread.length} notifikasi belum dibaca`,
      description: 'Ada notifikasi baru dari modul lain yang belum dibaca.',
      severity: 'info', count: unread.length,
    })
  }

  const weight: Record<Severity, number> = { critical: 0, warning: 1, info: 2 }
  cards.sort((a, b) => weight[a.severity] - weight[b.severity] || b.count - a.count)

  return c.json({ recommendations: cards, generatedAt: new Date().toISOString() })
})

export default router
