'use strict'
/** The $metadata checker, on sample XML: npm run test:s4-metadata */
const { verify, parse } = require('../srv/lib/s4-metadata')
const { NAMES } = require('../srv/lib/s4-map')
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }

const type = (name, props, navs = []) => `<EntityType Name="${name}">${props.map(p => `<Property Name="${p}" Type="Edm.String"/>`).join('')}${navs.map(n => `<NavigationProperty Name="${n}" Relationship="r" FromRole="a" ToRole="b"/>`).join('')}</EntityType>`
const xml = (omit = null) => ({
  invoice: '<Schema>' +
    type('A_SupplierInvoiceType', [...NAMES.header, 'SupplierInvoice', 'FiscalYear'].filter(p => p !== omit), [NAMES.navPurchaseOrder, NAMES.navGlAccount]) +
    type('A_SuplrInvcItemPurOrdRefType', NAMES.purchaseOrderItem) +
    type('A_SupplierInvoiceItemGLAcctType', NAMES.glAccountItem) + '</Schema>',
  partner: '<Schema>' + type('A_SupplierType', ['Supplier', 'SupplierName', 'PostingIsBlocked']) + '</Schema>',
  order: '<Schema>' + type('A_PurchaseOrderType', ['PurchaseOrder', 'Supplier', 'DocumentCurrency', 'CompanyCode', 'PurchasingDocumentDeletionCode'], ['to_PurchaseOrderItem']) +
    type('A_PurchaseOrderItemType', ['PurchaseOrderItem', 'OrderQuantity', 'PurchaseOrderQuantityUnit', 'IsFinallyInvoiced', 'PurchasingDocumentDeletionCode']) + '</Schema>'
})

check('parser reads properties and navigation properties', parse(xml().order).A_PurchaseOrderType.navs.has('to_PurchaseOrderItem') && parse(xml().order).A_PurchaseOrderType.props.has('Supplier'))
check('a complete system passes', verify(xml()).every(r => r.ok))
const missing = verify(xml('SupplierInvoiceStatus')).filter(r => !r.ok)
check('a missing field name is reported by name', missing.length === 1 && /SupplierInvoiceStatus/.test(missing[0].text), missing.map(m => m.text).join())
check('a missing entity type is reported', verify({ ...xml(), partner: '<Schema/>' }).some(r => !r.ok && /A_SupplierType/.test(r.text)))
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
