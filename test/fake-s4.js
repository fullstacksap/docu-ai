'use strict'
/**
 * A tiny fake of the SAP APIs this app uses, for tests: supplier invoice, business partner (suppliers, customers,
 * customer sales areas), purchase order, sales order and billing document.
 * It checks what a real SAP checks that matters here: login, the CSRF token on POST, and the shape of the answers
 * (OData V2: d / d.results, __metadata, decimals as strings, dates as /Date(ms)/, expanded navigations as { results }).
 * It does NOT know SAP's field rules; only a real tenant can (npm run check:s4).
 */
const http = require('http')

const BASE = '/sap/opu/odata/sap'
const day = (y, m, d) => `/Date(${Date.UTC(y, m - 1, d)})/`

// ---- a small $filter / $select / $top / $orderby / $expand reader (only the forms this app sends) ----------------
const un = s => s.replace(/''/g, "'")
/** "A eq 'x' and B eq 'y' or substringof('z',C)": or-groups of and-terms. Unknown terms never match. */
function matches (filter, row) {
  if (!filter) return true
  return filter.split(/ or /).some(group => group.split(/ and /).every(term => {
    const eq = /^\s*(\w+) eq '(.*)'\s*$/.exec(term)
    if (eq) return String(row[eq[1]] ?? '') === un(eq[2])
    const sub = /^\s*substringof\('(.*)',(\w+)\)\s*$/.exec(term)
    if (sub) return String(row[sub[2]] ?? '').includes(un(sub[1]))
    return false
  }))
}

/** One entity as SAP sends it: __metadata, only the $select-ed fields, navigations deferred unless $expand-ed. */
function shape (service, set, keyOf, row, { select, expand = [], navs = {} } = {}) {
  const uri = `${BASE}/${service}/${set}(${keyOf(row)})`
  const out = { __metadata: { id: uri, uri, type: `${service}.${set}Type` } }
  const fields = select ? select.split(',') : Object.keys(row).filter(k => !(k in navs))
  for (const f of fields) if (f in row && !(f in navs)) out[f] = row[f]
  for (const [nav, many] of Object.entries(navs)) {
    if (select && !select.split(',').includes(nav)) continue
    out[nav] = expand.includes(nav) ? (many ? { results: row[nav] || [] } : row[nav]) : { __deferred: { uri: `${uri}/${nav}` } }
  }
  return out
}

function query (url) {
  const p = url.searchParams
  return {
    filter: p.get('$filter') || '',
    select: p.get('$select') || null,
    top: p.has('$top') ? Number(p.get('$top')) : Infinity,
    orderby: p.get('$orderby') || '',
    expand: (p.get('$expand') || '').split(',').filter(Boolean)
  }
}

function collection (rows, q) {
  let out = rows.filter(r => matches(q.filter, r))
  const ob = /^(\w+)( desc)?$/.exec(q.orderby)
  if (ob) out = [...out].sort((a, b) => String(a[ob[1]]).localeCompare(String(b[ob[1]]), undefined, { numeric: true }) * (ob[2] ? -1 : 1))
  return out.slice(0, q.top)
}

function start ({ user = 'comm', password = 'secret' } = {}) {
  const state = {
    requests: [],
    posts: [],
    salesOrderPosts: [],
    invoices: [      // { SupplierInvoice, FiscalYear, SupplierInvoiceStatus, DocumentHeaderText, SupplierInvoiceIDByInvcgParty, InvoicingParty, CompanyCode, ... }
      { SupplierInvoice: '5105609999', FiscalYear: '2026', SupplierInvoiceStatus: '5', DocumentHeaderText: '', SupplierInvoiceIDByInvcgParty: 'SEEDED-1', InvoicingParty: '100005', CompanyCode: '1710', InvoiceGrossAmount: '1234.50', DocumentCurrency: 'MYR', PostingDate: day(2026, 10, 19), ReverseDocument: '', ReverseDocumentFiscalYear: '' },
      // posted by Docu AI for document "doc-own-1" (its retry marker in the header text), whose answer was lost
      { SupplierInvoice: '5105609998', FiscalYear: '2026', SupplierInvoiceStatus: 'A', DocumentHeaderText: 'DOX-docown1', SupplierInvoiceIDByInvcgParty: 'OWN-1', InvoicingParty: '100001', CompanyCode: '1710', InvoiceGrossAmount: '1250.00', DocumentCurrency: 'MYR', PostingDate: day(2026, 10, 19), ReverseDocument: '', ReverseDocumentFiscalYear: '' }
    ],
    vendors: [
      { Supplier: '100001', SupplierName: 'TS SUPPLY ENTERPRISE', PostingIsBlocked: false },
      { Supplier: '100002', SupplierName: 'Blocked Trading', PostingIsBlocked: true },
      { Supplier: '100003', SupplierName: 'Twin Name', PostingIsBlocked: false },
      { Supplier: '100004', SupplierName: 'Twin Name', PostingIsBlocked: false },
      { Supplier: '100005', SupplierName: 'Other Vendor', PostingIsBlocked: false }
    ],
    customers: [
      { Customer: '17100001', CustomerName: 'Acme Retail Sdn Bhd', PostingIsBlocked: false, OrderIsBlockedForCustomer: '', DeletionIndicator: false },
      { Customer: '17100002', CustomerName: 'Credit Risk Trading', PostingIsBlocked: false, OrderIsBlockedForCustomer: '', DeletionIndicator: false },
      { Customer: '17100003', CustomerName: 'Blocked Customer', PostingIsBlocked: false, OrderIsBlockedForCustomer: '01', DeletionIndicator: false }
    ],
    salesAreas: [
      { Customer: '17100001', SalesOrganization: '1710', DistributionChannel: '10', Division: '00', Currency: 'MYR' },
      { Customer: '17100002', SalesOrganization: '1710', DistributionChannel: '10', Division: '00', Currency: 'MYR' }
    ],
    orders: {
      4100000189: { PurchaseOrder: '4100000189', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000200: { PurchaseOrder: '4100000200', Supplier: '100002', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000300: { PurchaseOrder: '4100000300', Supplier: '100001', DocumentCurrency: 'EUR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000400: { PurchaseOrder: '4100000400', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }, { PurchaseOrderItem: '20', OrderQuantity: '2', PurchaseOrderQuantityUnit: 'PC' }, { PurchaseOrderItem: '30', OrderQuantity: '3', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000500: { PurchaseOrder: '4100000500', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', PurchasingDocumentDeletionCode: 'L', to_PurchaseOrderItem: { results: [] } },
      // Prices as SAP stores them: NetPriceAmount is the price for NetPriceQuantity units of OrderPriceUnit; the order
      // unit is PurchaseOrderQuantityUnit. (Decimals are strings in OData V2.)
      // 1000 PC at 125.00 per 100 PC = 1.25 per PC
      4100000600: { PurchaseOrder: '4100000600', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1000', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: '125.00', NetPriceQuantity: '100', Material: 'TG11' }] } },
      // 2 KG at 10.00 per KG (an invoice in G must be converted)
      4100000700: { PurchaseOrder: '4100000700', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '2', PurchaseOrderQuantityUnit: 'KG', OrderPriceUnit: 'KG', NetPriceAmount: '10.00', NetPriceQuantity: '1', Material: 'RAW1' }] } },
      // ordered in PC, priced per KG: the price cannot be compared per piece without SAP's conversion
      4100000800: { PurchaseOrder: '4100000800', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '5', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'KG', NetPriceAmount: '7.00', NetPriceQuantity: '1', OrderPriceUnitToOrderUnitNmrtr: '2', OrdPriceUnitToOrderUnitDnmntr: '1', Material: 'COIL1' }] } },
      // JPY has no decimals: 1000 per 3 PC = 333.33..., 333 in yen
      4100000900: { PurchaseOrder: '4100000900', Supplier: '100001', DocumentCurrency: 'JPY', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '3', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: '1000', NetPriceQuantity: '3', Material: 'TG12' }] } }
    },
    // API_SALES_ORDER_SRV A_SalesOrder with to_Item (A_SalesOrderItem)
    salesOrders: [
      { SalesOrder: '240', SalesOrderType: 'OR', SalesOrganization: '1710', DistributionChannel: '10', OrganizationDivision: '00', SoldToParty: '17100001', PurchaseOrderByCustomer: 'PO-ACME-1', CustomerPurchaseOrderDate: day(2026, 10, 1), TotalNetAmount: '1000.000', TransactionCurrency: 'MYR', TotalCreditCheckStatus: 'A', OverallTotalDeliveryStatus: 'C', OverallOrdReltdBillgStatus: 'C',
        to_Item: [{ SalesOrder: '240', SalesOrderItem: '10', Material: 'TG11', SalesOrderItemText: 'Trading good TG11', MaterialByCustomer: 'ACME-11', RequestedQuantity: '10', RequestedQuantityUnit: 'PC', NetAmount: '1000.000', TransactionCurrency: 'MYR' }] },
      { SalesOrder: '241', SalesOrderType: 'OR', SalesOrganization: '1710', DistributionChannel: '10', OrganizationDivision: '00', SoldToParty: '17100001', PurchaseOrderByCustomer: 'PO-ACME-0', CustomerPurchaseOrderDate: day(2026, 10, 5), TotalNetAmount: '750.000', TransactionCurrency: 'MYR', TotalCreditCheckStatus: 'A', OverallTotalDeliveryStatus: 'A', OverallOrdReltdBillgStatus: 'A',
        to_Item: [{ SalesOrder: '241', SalesOrderItem: '10', Material: 'MZ-FG-C990', SalesOrderItemText: 'Aluminium sheet 2mm', MaterialByCustomer: '', RequestedQuantity: '5', RequestedQuantityUnit: 'PC', NetAmount: '750.000', TransactionCurrency: 'MYR' }] }
    ],
    // API_BILLING_DOCUMENT_SRV A_BillingDocument / A_BillingDocumentItem
    billingDocuments: [
      { BillingDocument: '90000001', SoldToParty: '17100001', PayerParty: '17100001', TotalNetAmount: '1000.000', TaxAmount: '60.000', TransactionCurrency: 'MYR', CompanyCode: '1710', FiscalYear: '2026', AccountingDocument: '1800000001', AccountingPostingStatus: 'C', BillingDocumentIsCancelled: false, BillingDocumentDate: day(2026, 10, 15) },
      // SAP leaves FiscalYear empty here: the app takes the year from the billing date
      { BillingDocument: '90000002', SoldToParty: '17100001', PayerParty: '17100001', TotalNetAmount: '500.000', TaxAmount: '30.000', TransactionCurrency: 'MYR', CompanyCode: '1710', FiscalYear: '', AccountingDocument: '1800000002', AccountingPostingStatus: 'C', BillingDocumentIsCancelled: false, BillingDocumentDate: day(2026, 10, 16) },
      { BillingDocument: '90000003', SoldToParty: '17100001', PayerParty: '17100001', TotalNetAmount: '10.000', TaxAmount: '0.000', TransactionCurrency: 'MYR', CompanyCode: '1710', FiscalYear: '', AccountingDocument: '', AccountingPostingStatus: 'A', BillingDocumentIsCancelled: false, BillingDocumentDate: day(2026, 10, 17) },
      { BillingDocument: '90000004', SoldToParty: '17100001', PayerParty: '17100001', TotalNetAmount: '20.000', TaxAmount: '0.000', TransactionCurrency: 'MYR', CompanyCode: '1710', FiscalYear: '2026', AccountingDocument: '1800000004', AccountingPostingStatus: 'C', BillingDocumentIsCancelled: true, BillingDocumentDate: day(2026, 10, 18) }
    ],
    billingItems: [
      { BillingDocument: '90000001', BillingDocumentItem: '10', SalesDocument: '240', SalesDocumentItem: '10', NetAmount: '600.000', TransactionCurrency: 'MYR' },
      { BillingDocument: '90000001', BillingDocumentItem: '20', SalesDocument: '240', SalesDocumentItem: '10', NetAmount: '400.000', TransactionCurrency: 'MYR' }
    ],
    rejectAmount: '666.00',
    rejectSalesOrderRef: 'PO-REJECT',
    bearer: null,      // also accept "Authorization: Bearer <this>" (a destination with OAuth2ClientCredentials)
    delayTokenMs: 0,   // how slow the CSRF token fetch and the POST answer (timeout tests)
    delayPostMs: 0,
    failNextGets: 0    // answer the next N GET requests with 500 (SAP down in the middle of something)
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
  const sapError = (res, status, message, details = []) =>
    send(res, status, { error: { code: 'ERR/001', message: { lang: 'en', value: message }, innererror: { errordetails: details.map(m => ({ message: m, severity: 'error' })) } } })
  const later = (ms, fn) => (ms ? setTimeout(fn, ms) : fn())
  const csrfOk = req => req.headers['x-csrf-token'] === 'TOKEN-1' && /SAP_SESSION=abc/.test(req.headers.cookie || '')

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      state.requests.push({ method: req.method, path: url.pathname, query: url.search, headers: req.headers })
      const expected = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64')
      if (req.headers.authorization !== expected && !(state.bearer && req.headers.authorization === `Bearer ${state.bearer}`)) return sapError(res, 401, 'Unauthorized')

      if (req.method === 'GET' && state.failNextGets > 0) { state.failNextGets--; return sapError(res, 500, 'Internal Server Error (fake SAP: failNextGets)') }

      const filter = decodeURIComponent(url.searchParams.get('$filter') || '')
      const q = query(url)
      const path = url.pathname

      // CSRF token fetch: GET on any service root
      const root = new RegExp(`^${BASE}/(\\w+)/$`).exec(path)
      if (root && req.method === 'GET') {
        // like SAP: a token only when asked for one ("x-csrf-token: fetch", any case)
        const asked = String(req.headers['x-csrf-token'] || '').toLowerCase() === 'fetch'
        return later(state.delayTokenMs, () => send(res, 200, '{}', asked ? { 'x-csrf-token': 'TOKEN-1', 'set-cookie': ['SAP_SESSION=abc; path=/; HttpOnly'] } : {}))
      }

      // ---- API_BUSINESS_PARTNER
      const P = 'API_BUSINESS_PARTNER'
      if (path === `${BASE}/${P}/A_Supplier`) {
        // tolower(SupplierName) eq '...' (older lookup), SupplierName eq '...' and substringof('...',SupplierName) (s4-lookup.js)
        const lower = /tolower\(SupplierName\) eq '(.*)'/.exec(filter)
        const exact = !lower && /^SupplierName eq '(.*)'$/.exec(filter)
        const part = /substringof\('(.*?)',SupplierName\)/.exec(filter)
        const rows = lower ? state.vendors.filter(v => v.SupplierName.toLowerCase() === un(lower[1]))
          : exact ? state.vendors.filter(v => v.SupplierName === un(exact[1]))
            : part ? state.vendors.filter(v => v.SupplierName.includes(un(part[1])))
              : []
        return send(res, 200, { d: { results: rows } })
      }
      let m = new RegExp(`^${BASE}/${P}/A_Supplier\\('(\\w+)'\\)$`).exec(path)
      if (m) {
        const v = state.vendors.find(r => r.Supplier === m[1])
        return v ? send(res, 200, { d: shape(P, 'A_Supplier', r => `'${r.Supplier}'`, v, q) }) : sapError(res, 404, `Supplier ${m[1]} not found`)
      }
      if (path === `${BASE}/${P}/A_Customer`) {
        return send(res, 200, { d: { results: collection(state.customers, { ...q, filter }).map(r => shape(P, 'A_Customer', r => `'${r.Customer}'`, r, q)) } })
      }
      m = new RegExp(`^${BASE}/${P}/A_Customer\\('(\\w+)'\\)$`).exec(path)
      if (m) {
        const c = state.customers.find(r => r.Customer === m[1])
        return c ? send(res, 200, { d: shape(P, 'A_Customer', r => `'${r.Customer}'`, c, q) }) : sapError(res, 404, `Customer ${m[1]} not found`)
      }
      if (path === `${BASE}/${P}/A_CustomerSalesArea`) {
        const key = r => `Customer='${r.Customer}',SalesOrganization='${r.SalesOrganization}',DistributionChannel='${r.DistributionChannel}',Division='${r.Division}'`
        return send(res, 200, { d: { results: collection(state.salesAreas, { ...q, filter }).map(r => shape(P, 'A_CustomerSalesArea', key, r, q)) } })
      }

      // ---- API_PURCHASEORDER_PROCESS_SRV
      if (path === `${BASE}/API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrder` && req.method === 'GET') {
        // a vendor's purchase orders ($filter Supplier / CompanyCode, $orderby, $top); items only when $expand-ed
        const rows = collection(Object.values(state.orders), { ...q, filter })
        return send(res, 200, { d: { results: rows.map(o => q.expand.includes('to_PurchaseOrderItem') ? o : { ...o, to_PurchaseOrderItem: { __deferred: {} } }) } })
      }
      const po = /A_PurchaseOrder\('(\d+)'\)$/.exec(path)
      if (po) {
        const order = state.orders[po[1]]
        return order ? send(res, 200, { d: order }) : sapError(res, 404, `Purchase order ${po[1]} not found`)
      }

      // ---- API_SUPPLIERINVOICE_PROCESS_SRV
      const I = 'API_SUPPLIERINVOICE_PROCESS_SRV'
      if (path === `${BASE}/${I}/A_SupplierInvoice` && req.method === 'GET') {
        const ref = /SupplierInvoiceIDByInvcgParty eq '(.*?)' and InvoicingParty eq '(.*?)'/.exec(filter)
        const rows = state.invoices.filter(i => ref && i.SupplierInvoiceIDByInvcgParty === ref[1] && i.InvoicingParty === ref[2])
        return send(res, 200, { d: { results: rows } })
      }
      m = new RegExp(`^${BASE}/${I}/A_SupplierInvoice\\(SupplierInvoice='(\\w+)',FiscalYear='(\\d{4})'\\)$`).exec(path)
      if (m && req.method === 'GET') {
        const inv = state.invoices.find(i => i.SupplierInvoice === m[1] && i.FiscalYear === m[2])
        const key = r => `SupplierInvoice='${r.SupplierInvoice}',FiscalYear='${r.FiscalYear}'`
        return inv ? send(res, 200, { d: shape(I, 'A_SupplierInvoice', key, inv, q) }) : sapError(res, 404, `Invoice ${m[1]} ${m[2]} not found`)
      }
      if (path === `${BASE}/${I}/A_SupplierInvoice` && req.method === 'POST') {
        if (!csrfOk(req)) return sapError(res, 403, 'CSRF token validation failed')
        const body = JSON.parse(raw)
        state.posts.push(body)
        if (body.InvoiceGrossAmount === state.rejectAmount) return sapError(res, 400, 'Document cannot be posted.', ['Tax code V9 is not defined.', 'Account 400000 is blocked.'])
        const inv = { SupplierInvoice: String(5105600000 + state.invoices.length), FiscalYear: '2026', SupplierInvoiceStatus: body.SupplierInvoiceStatus || '5', DocumentHeaderText: body.DocumentHeaderText, SupplierInvoiceIDByInvcgParty: body.SupplierInvoiceIDByInvcgParty, InvoicingParty: body.InvoicingParty, CompanyCode: body.CompanyCode, InvoiceGrossAmount: body.InvoiceGrossAmount, DocumentCurrency: body.DocumentCurrency, PostingDate: body.PostingDate, ReverseDocument: '', ReverseDocumentFiscalYear: '' }
        state.invoices.push(inv)
        return later(state.delayPostMs, () => send(res, 201, { d: inv }))
      }

      // ---- API_SALES_ORDER_SRV
      const S = 'API_SALES_ORDER_SRV'
      const soNavs = { to_Item: true }
      const soShape = r => shape(S, 'A_SalesOrder', x => `'${x.SalesOrder}'`, r, { ...q, navs: soNavs })
      if (path === `${BASE}/${S}/A_SalesOrder` && req.method === 'GET') {
        return send(res, 200, { d: { results: collection(state.salesOrders, { ...q, filter }).map(soShape) } })
      }
      m = new RegExp(`^${BASE}/${S}/A_SalesOrder\\('(\\w+)'\\)$`).exec(path)
      if (m && req.method === 'GET') {
        const so = state.salesOrders.find(r => r.SalesOrder === m[1])
        return so ? send(res, 200, { d: soShape(so) }) : sapError(res, 404, `Sales order ${m[1]} does not exist`)
      }
      if (path === `${BASE}/${S}/A_SalesOrder` && req.method === 'POST') {
        if (!csrfOk(req)) return sapError(res, 403, 'CSRF token validation failed')
        const body = JSON.parse(raw)
        state.salesOrderPosts.push(body)
        if (body.PurchaseOrderByCustomer === state.rejectSalesOrderRef) return sapError(res, 400, 'Sales order could not be created.', ['Material TG11 is not defined for sales area 1710/10/00.'])
        const number = String(247 + state.salesOrderPosts.length - 1)
        const items = (body.to_Item || []).map(i => ({ SalesOrder: number, ...i }))
        const so = { ...body, SalesOrder: number, TransactionCurrency: 'MYR', TotalNetAmount: '0.000', TotalCreditCheckStatus: body.SoldToParty === '17100002' ? 'B' : 'A', OverallTotalDeliveryStatus: 'A', OverallOrdReltdBillgStatus: 'A', to_Item: items }
        state.salesOrders.push(so)
        return later(state.delayPostMs, () => send(res, 201, { d: shape(S, 'A_SalesOrder', x => `'${x.SalesOrder}'`, so, { navs: soNavs, expand: ['to_Item'] }) }))
      }

      // ---- API_BILLING_DOCUMENT_SRV
      const B = 'API_BILLING_DOCUMENT_SRV'
      if (path === `${BASE}/${B}/A_BillingDocument`) {
        return send(res, 200, { d: { results: collection(state.billingDocuments, { ...q, filter }).map(r => shape(B, 'A_BillingDocument', x => `'${x.BillingDocument}'`, r, q)) } })
      }
      m = new RegExp(`^${BASE}/${B}/A_BillingDocument\\('(\\w+)'\\)$`).exec(path)
      if (m) {
        const b = state.billingDocuments.find(r => r.BillingDocument === m[1])
        return b ? send(res, 200, { d: shape(B, 'A_BillingDocument', x => `'${x.BillingDocument}'`, b, q) }) : sapError(res, 404, `Resource not found for segment 'A_BillingDocumentType'`)
      }
      if (path === `${BASE}/${B}/A_BillingDocumentItem`) {
        const key = r => `BillingDocument='${r.BillingDocument}',BillingDocumentItem='${r.BillingDocumentItem}'`
        return send(res, 200, { d: { results: collection(state.billingItems, { ...q, filter }).map(r => shape(B, 'A_BillingDocumentItem', key, r, q)) } })
      }

      return sapError(res, 404, 'Not found: ' + path)
    })
  })

  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    stop: () => new Promise(r => server.close(r))
  })))
}

module.exports = { start }
