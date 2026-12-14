import { Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from './db'
import { corsMiddleware } from './middleware/cors'
import { handleError } from './middleware/error'
import { securityHeadersMiddleware } from './middleware/security'
import { globalRateLimit } from './middleware/rateLimit'
import { APP_VERSION } from './lib/version'

// UMAS
import auth from './routes/umas/auth'
import usersRouter from './routes/umas/users'
import tenantsRouter from './routes/umas/tenants'
import membersRouter from './routes/umas/members'
import rolesRouter from './routes/umas/roles'
import positionsRouter from './routes/umas/positions'

// Core - CRM
import clientsRouter from './routes/core/crm/clients'
import bookingsRouter from './routes/core/crm/bookings'
import warrantiesRouter from './routes/core/crm/warranties'
import quotationRouter from './routes/core/crm/quotations'
import leadsRouter from './routes/core/crm/leads'
import documentMessagesRouter from './routes/core/crm/document-messages'

// Core - HRIS
import attendancesRouter from './routes/core/hris/attendances'
import leavesRouter from './routes/core/hris/leaves'
import overtimeRouter from './routes/core/hris/overtime'
import payrollRouter from './routes/core/hris/payroll'
import hrContractsRouter from './routes/core/hris/contracts'

// Core - Finance
import expenseCategoriesRouter from './routes/core/finance/expense-categories'
import expenseClaimsRouter from './routes/core/finance/expense-claims'
import departmentBudgetsRouter from './routes/core/finance/department-budgets'
import invoicesRouter from './routes/core/finance/invoices'
import { vendorBillsRouter } from './routes/core/finance/vendor-bills'
import { paymentTermsRouter } from './routes/core/finance/payment-terms'
import { loansRouter } from './routes/core/finance/loans'
import { fxRouter } from './routes/core/finance/fx'
import { fiscalPositionsRouter } from './routes/core/finance/fiscal-positions'
import { accountsRouter, journalEntriesRouter } from './routes/core/finance/journal'
import { reportsRouter } from './routes/core/finance/reports'
import contractsRouter from './routes/core/finance/partner-contracts'
import bankStatementsRouter from './routes/core/finance/bank-statements'
import socialPostsRouter from './routes/core/social/posts'
import { analyticAccountsRouter } from './routes/core/finance/analytic-accounts'
import { posSalesRouter } from './routes/core/procurement/pos-sales'
import { posPublicRouter } from './routes/core/procurement/pos-public'
import posSessionsRouter from './routes/core/procurement/pos-sessions'
import pickingsRouter from './routes/core/procurement/pickings'
import { reservationsRouter } from './routes/core/catalog/reservations'
import {
  financeScenariosRouter,
  financeDepositsRouter,
  financeTaxCodesRouter,
  financePayrollComponentsRouter,
  financeCompensationsRouter,
  financeBusinessCasesRouter,
  financeRisksRouter,
} from './routes/core/finance/finance-extras'

// Core - Compliance
import auditLogsRouter from './routes/core/compliance/audit-logs'
import supportTicketsRouter from './routes/core/compliance/support-tickets'

// Core - Project
import projectsRouter from './routes/core/project/projects'
import tasksRouter from './routes/core/project/tasks'
import tagsRouter from './routes/core/project/tags'

// Core - Catalog
import catalogCategoriesRouter from './routes/core/catalog/categories'
import catalogItemsRouter from './routes/core/catalog/items'
import catalogLocationsRouter from './routes/core/catalog/locations'
import catalogGeocodeRouter from './routes/core/catalog/geocode'
import catalogVouchersRouter from './routes/core/catalog/vouchers'
import catalogAmenitiesRouter from './routes/core/catalog/amenities'
import catalogRecipesRouter from './routes/core/catalog/recipes'
import catalogAmenityGroupsRouter from './routes/core/catalog/amenity-groups'
import stockCountsRouter from './routes/core/catalog/stock-counts'
import ranpoRecommendationsRouter from './routes/fast/ranpo-recommendations'
import chatRouter from './routes/fast/chat'
import aiRouter from './routes/fast/ai'
import catalogUploadsRouter from './routes/core/catalog/uploads'
import { serveStatic } from '@hono/node-server/serve-static'
import { UPLOAD_BASE } from './lib/uploads'
import subscriptionsRouter from './routes/core/catalog/subscriptions'

// Core - Procurement
import suppliersRouter from './routes/core/procurement/suppliers'
import posRouter from './routes/core/procurement/pos'
import stockMovementsRouter from './routes/core/procurement/stock-movements'

// Fast
import shiftsRouter from './routes/fast/shifts'
import notifications from './routes/fast/notifications'
import approvalsRouter from './routes/fast/approvals'

// Complimentary
import assetsRouter from './routes/complimentary/assets'
import purchaseRequestsRouter from './routes/complimentary/procurement/purchase-requests'
import vendorsRouter from './routes/complimentary/procurement/vendors'
import purchaseOrdersRouter from './routes/complimentary/procurement/purchase-orders'
import rfqsRouter from './routes/core/procurement/rfqs'
import goodsReceiptsRouter from './routes/complimentary/procurement/goods-receipts'

const app = new Hono()

app.use('*', corsMiddleware)
// Hono only funnels handler throws into `onError`; a try/catch middleware
// does NOT see downstream throws. ZodError -> 400, else -> 500.
app.onError(handleError)
app.use('*', securityHeadersMiddleware)
// Global abuse dampening: ~600 req/min per IP across all API paths.
// Registered before route handlers; /health and / are exempt inside the limiter.
// (100/menit terlalu ketat sejak window Finance memuat ~22 request paralel
// saat dibuka + burst desktop — burst sah user tunggal kerap menembus 100.)
app.use('*', globalRateLimit({ windowMs: 60_000, max: 600 }))

app.get('/', (c) => {
  return c.json({ name: 'hub-backend', version: APP_VERSION, status: 'ok' })
})

// Liveness + readiness in one. Must confirm the DB is reachable, otherwise a
// load balancer keeps routing traffic at an instance that can't serve it.
app.get('/health', async (c) => {
  try {
    await db.execute(sql`SELECT 1`)
    return c.json({ status: 'ok', db: 'up', timestamp: new Date().toISOString() })
  } catch {
    return c.json({ status: 'degraded', db: 'down', timestamp: new Date().toISOString() }, 503)
  }
})

// ============ UMAS ============
app.route('/api/auth', auth)
app.route('/api/users', usersRouter)
app.route('/api/tenants', tenantsRouter)
app.route('/api/members', membersRouter)
app.route('/api/roles', rolesRouter)
app.route('/api/positions', positionsRouter)

// ============ CORE ============
app.route('/api/clients', clientsRouter)
app.route('/api/bookings', bookingsRouter)
app.route('/api/warranties', warrantiesRouter)
app.route('/api/quotations', quotationRouter)
app.route('/api/crm/leads', leadsRouter)
app.route('/api/crm/document-messages', documentMessagesRouter)
app.route('/api/hris/attendances', attendancesRouter)
app.route('/api/hris/leaves', leavesRouter)
app.route('/api/hris/overtime', overtimeRouter)
app.route('/api/hris/payroll', payrollRouter)
app.route('/api/hris/contracts', hrContractsRouter)
app.route('/api/finance/expense-categories', expenseCategoriesRouter)
app.route('/api/finance/expense-claims', expenseClaimsRouter)
app.route('/api/finance/department-budgets', departmentBudgetsRouter)
app.route('/api/finance/invoices', invoicesRouter)
app.route('/api/finance/vendor-bills', vendorBillsRouter)
app.route('/api/finance/payment-terms', paymentTermsRouter)
app.route('/api/finance/loans', loansRouter)
app.route('/api/finance/fx', fxRouter)
app.route('/api/finance/fiscal-positions', fiscalPositionsRouter)
app.route('/api/finance/accounts', accountsRouter)
app.route('/api/finance/journal-entries', journalEntriesRouter)
app.route('/api/finance/reports', reportsRouter)
app.route('/api/finance/partner-contracts', contractsRouter)
app.route('/api/finance/bank-statements', bankStatementsRouter)
app.route('/api/social/posts', socialPostsRouter)
app.route('/api/finance/analytic-accounts', analyticAccountsRouter)
app.route('/api/finance/scenarios', financeScenariosRouter)
app.route('/api/finance/deposits', financeDepositsRouter)
app.route('/api/finance/tax-codes', financeTaxCodesRouter)
app.route('/api/finance/payroll-components', financePayrollComponentsRouter)
app.route('/api/finance/compensations', financeCompensationsRouter)
app.route('/api/finance/business-cases', financeBusinessCasesRouter)
app.route('/api/finance/risks', financeRisksRouter)
app.route('/api/compliance/audit-logs', auditLogsRouter)
app.route('/api/compliance/tickets', supportTicketsRouter)
app.route('/api/projects', projectsRouter)
app.route('/api/tasks', tasksRouter)
app.route('/api/tags', tagsRouter)
app.route('/api/catalog/categories', catalogCategoriesRouter)
app.route('/api/catalog/items', catalogItemsRouter)
app.route('/api/catalog/locations', catalogLocationsRouter)
app.route('/api/catalog/geocode', catalogGeocodeRouter)
app.route('/api/catalog/vouchers', catalogVouchersRouter)
app.route('/api/catalog/uploads', catalogUploadsRouter)
app.route('/api/catalog/amenities', catalogAmenitiesRouter)
app.route('/api/catalog/amenity-groups', catalogAmenityGroupsRouter)
app.route('/api/catalog/stock-counts', stockCountsRouter)
app.route('/api/catalog/reservations', reservationsRouter)
app.route('/api/catalog/recipes', catalogRecipesRouter)
app.route('/api/catalog/subscriptions', subscriptionsRouter)
app.route('/api/suppliers', suppliersRouter)
app.route('/api/pos', posRouter)
app.route('/api/pos-sales', posSalesRouter)
app.route('/api/public-pos', posPublicRouter)
app.route('/api/pos-sessions', posSessionsRouter)
app.route('/api/stock-pickings', pickingsRouter)
app.route('/api/stock-movements', stockMovementsRouter)

// ============ FAST ============
app.route('/api/hris/shifts', shiftsRouter)
app.route('/api/notifications', notifications)
app.route('/api/ranpo/recommendations', ranpoRecommendationsRouter)
app.route('/api/chat', chatRouter)
app.route('/api/ai', aiRouter)
app.route('/api/approvals', approvalsRouter)

// ============ COMPLIMENTARY ============
app.route('/api/assets', assetsRouter)
app.route('/api/procurement/purchase-requests', purchaseRequestsRouter)
app.route('/api/procurement/vendors', vendorsRouter)
app.route('/api/procurement/purchase-orders', purchaseOrdersRouter)
app.route('/api/procurement/rfqs', rfqsRouter)
app.route('/api/procurement/goods-receipts', goodsReceiptsRouter)

// Gambar yang diunggah ke katalog (tanpa API key / object storage).
app.get('/uploads/*', serveStatic({ root: UPLOAD_BASE }))

export default app
