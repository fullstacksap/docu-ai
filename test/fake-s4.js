'use strict'
/**
 * A tiny fake of the three SAP APIs this app uses (supplier invoice, business partner, purchase order), for tests.
 * It checks what a real SAP checks that matters here: login, the CSRF token on POST, and the shape of the answers.
 * It does NOT know SAP's field rules; only a real tenant can (npm run check:s4).
 */
const http = require('http')

const BASE = '/sap/opu/odata/sap'

function start ({ user = 'comm', password = 'secret' } = {}) {
  const state = {
    requests: [],
    posts: [],
    invoices: [],      // { SupplierInvoice, FiscalYear, SupplierInvoiceStatus, DocumentHeaderText, SupplierInvoiceIDByInvcgParty, InvoicingParty, CompanyCode }
    vendors: [
      { Supplier: '100001', SupplierName: 'TS SUPPLY ENTERPRISE', PostingIsBlocked: false },
      { Supplier: '100002', SupplierName: 'Blocked Trading', PostingIsBlocked: true },
      { Supplier: '100003', SupplierName: 'Twin Name', PostingIsBlocked: false },
      { Supplier: '100004', SupplierName: 'Twin Name', PostingIsBlocked: false },
      { Supplier: '100005', SupplierName: 'Other Vendor', PostingIsBlocked: false }
    ],
    orders: {
      4100000189: { PurchaseOrder: '4100000189', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000200: { PurchaseOrder: '4100000200', Supplier: '100002', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000300: { PurchaseOrder: '4100000300', Supplier: '100001', DocumentCurrency: 'EUR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000400: { PurchaseOrder: '4100000400', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }, { PurchaseOrderItem: '20', OrderQuantity: '2', PurchaseOrderQuantityUnit: 'PC' }, { PurchaseOrderItem: '30', OrderQuantity: '3', PurchaseOrderQuantityUnit: 'PC' }] } },
      4100000500: { PurchaseOrder: '4100000500', Supplier: '100001', DocumentCurrency: 'MYR', CompanyCode: '1710', PurchasingDocumentDeletionCode: 'L', to_PurchaseOrderItem: { results: [] } }
    },
    rejectAmount: '666.00'
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
  const sapError = (res, status, message, details = []) =>
    send(res, status, { error: { code: 'ERR/001', message: { lang: 'en', value: message }, innererror: { errordetails: details.map(m => ({ message: m, severity: 'error' })) } } })

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      state.requests.push({ method: req.method, path: url.pathname, query: url.search, headers: req.headers })
      const expected = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64')
      if (req.headers.authorization !== expected) return sapError(res, 401, 'Unauthorized')

      const filter = decodeURIComponent(url.searchParams.get('$filter') || '')

      if (url.pathname === `${BASE}/API_SUPPLIERINVOICE_PROCESS_SRV/` && req.method === 'GET') {
        return send(res, 200, '{}', { 'x-csrf-token': 'TOKEN-1', 'set-cookie': ['SAP_SESSION=abc; path=/; HttpOnly'] })
      }
      if (url.pathname === `${BASE}/API_BUSINESS_PARTNER/A_Supplier`) {
        // tolower(SupplierName) eq '...' (older lookup), SupplierName eq '...' and substringof('...',SupplierName) (s4-lookup.js)
        const lower = /tolower\(SupplierName\) eq '(.*)'/.exec(filter)
        const exact = !lower && /^SupplierName eq '(.*)'$/.exec(filter)
        const part = /substringof\('(.*?)',SupplierName\)/.exec(filter)
        const un = s => s.replace(/''/g, "'")
        const rows = lower ? state.vendors.filter(v => v.SupplierName.toLowerCase() === un(lower[1]))
          : exact ? state.vendors.filter(v => v.SupplierName === un(exact[1]))
            : part ? state.vendors.filter(v => v.SupplierName.includes(un(part[1])))
              : []
        return send(res, 200, { d: { results: rows } })
      }
      const po = /A_PurchaseOrder\('(\d+)'\)$/.exec(url.pathname)
      if (po) {
        const order = state.orders[po[1]]
        return order ? send(res, 200, { d: order }) : sapError(res, 404, `Purchase order ${po[1]} not found`)
      }
      if (url.pathname === `${BASE}/API_SUPPLIERINVOICE_PROCESS_SRV/A_SupplierInvoice` && req.method === 'GET') {
        const ref = /SupplierInvoiceIDByInvcgParty eq '(.*?)' and InvoicingParty eq '(.*?)'/.exec(filter)
        const rows = state.invoices.filter(i => ref && i.SupplierInvoiceIDByInvcgParty === ref[1] && i.InvoicingParty === ref[2])
        return send(res, 200, { d: { results: rows } })
      }
      if (url.pathname === `${BASE}/API_SUPPLIERINVOICE_PROCESS_SRV/A_SupplierInvoice` && req.method === 'POST') {
        if (req.headers['x-csrf-token'] !== 'TOKEN-1' || !/SAP_SESSION=abc/.test(req.headers.cookie || '')) return sapError(res, 403, 'CSRF token validation failed')
        const body = JSON.parse(raw)
        state.posts.push(body)
        if (body.InvoiceGrossAmount === state.rejectAmount) return sapError(res, 400, 'Document cannot be posted.', ['Tax code V9 is not defined.', 'Account 400000 is blocked.'])
        const inv = { SupplierInvoice: String(5105600000 + state.invoices.length + 1), FiscalYear: '2026', SupplierInvoiceStatus: body.SupplierInvoiceStatus || '5', DocumentHeaderText: body.DocumentHeaderText, SupplierInvoiceIDByInvcgParty: body.SupplierInvoiceIDByInvcgParty, InvoicingParty: body.InvoicingParty, CompanyCode: body.CompanyCode }
        state.invoices.push(inv)
        return send(res, 201, { d: inv })
      }
      return sapError(res, 404, 'Not found: ' + url.pathname)
    })
  })

  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    stop: () => new Promise(r => server.close(r))
  })))
}

module.exports = { start }
