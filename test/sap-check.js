'use strict'
// "Check SAP connection" (srv/lib/sap-check.js) against a fake SAP that serves $metadata: complete, missing a field, unreachable.
// The sales order and billing APIs are only asked to answer, so an empty schema is enough for them.
const http = require('http')
const { NAMES } = require('../srv/lib/s4-map')
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }

const type = (name, props, navs = []) => `<EntityType Name="${name}">${props.map(p => `<Property Name="${p}" Type="Edm.String"/>`).join('')}${navs.map(n => `<NavigationProperty Name="${n}" Relationship="r" FromRole="a" ToRole="b"/>`).join('')}</EntityType>`
const xml = omit => ({
  API_SUPPLIERINVOICE_PROCESS_SRV: '<Schema>' + type('A_SupplierInvoiceType', [...NAMES.header, 'SupplierInvoice', 'FiscalYear'].filter(p => p !== omit), [NAMES.navPurchaseOrder, NAMES.navGlAccount]) + type('A_SuplrInvcItemPurOrdRefType', NAMES.purchaseOrderItem) + type('A_SupplierInvoiceItemGLAcctType', NAMES.glAccountItem) + '</Schema>',
  API_BUSINESS_PARTNER: '<Schema>' + type('A_SupplierType', ['Supplier', 'SupplierName', 'PostingIsBlocked']) + '</Schema>',
  API_PURCHASEORDER_PROCESS_SRV: '<Schema>' + type('A_PurchaseOrderType', ['PurchaseOrder', 'Supplier', 'DocumentCurrency', 'CompanyCode', 'PurchasingDocumentDeletionCode'], ['to_PurchaseOrderItem']) + type('A_PurchaseOrderItemType', ['PurchaseOrderItem', 'OrderQuantity', 'PurchaseOrderQuantityUnit', 'IsFinallyInvoiced', 'PurchasingDocumentDeletionCode']) + '</Schema>',
  API_SALES_ORDER_SRV: '<Schema/>',
  API_BILLING_DOCUMENT_SRV: '<Schema/>'
})
let omit = null
const server = http.createServer((req, res) => {
  const svc = Object.keys(xml(null)).find(s => req.url.includes('/' + s + '/$metadata'))
  if (!req.headers.authorization) { res.statusCode = 401; return res.end('{}') }
  if (!svc) { res.statusCode = 404; return res.end('{}') }
  res.setHeader('Content-Type', 'application/xml'); res.end(xml(omit)[svc])
})

server.listen(0, '127.0.0.1', async () => {
  const sapCheck = require('../srv/lib/sap-check')
  for (const k of Object.keys(process.env)) if (k.startsWith('S4_')) delete process.env[k]

  let r = await sapCheck.run()
  check('nothing configured: says so', r.length === 1 && !r[0].ok && /No SAP system is configured/.test(r[0].text))

  Object.assign(process.env, { S4_RISE_URL: `http://127.0.0.1:${server.address().port}`, S4_RISE_USER: 'u', S4_RISE_PASSWORD: 'p', S4_RISE_COMPANY_CODE: '1710', S4_RISE_TAX_CODE: 'V1', S4_RISE_GL_ACCOUNT: '600000', S4_RISE_BANK_GL_ACCOUNT: '113100' })
  r = await sapCheck.run()
  check('a complete system: every line passes', r.length > 3 && r.every(l => l.ok && l.target === 'RISE'), r.filter(l => !l.ok).map(l => l.text).join('; '))

  omit = 'SupplierInvoiceStatus'
  r = await sapCheck.run()
  const bad = r.filter(l => !l.ok)
  check('a missing field name is reported by name', bad.length === 1 && /SupplierInvoiceStatus/.test(bad[0].text), bad.map(l => l.text).join('; '))

  delete process.env.S4_RISE_TAX_CODE
  r = await sapCheck.run()
  check('missing posting setup is reported', r.some(l => !l.ok && /tax code/i.test(l.text)))

  process.env.S4_RISE_PASSWORD = 'p'; process.env.S4_RISE_URL = 'http://127.0.0.1:1'
  r = await sapCheck.run()
  check('unreachable SAP: one clear line, no crash', r.some(l => !l.ok && /Could not reach SAP/.test(l.text)), r.map(l => l.text).join(' | '))

  server.close()
  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})
