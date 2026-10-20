'use strict'
/**
 * Checks the SAP field names this app sends and reads against a system's $metadata.
 * Used by `npm run check:s4` (against the connected tenant) and by test/s4-metadata.js (against sample XML).
 */
const { NAMES } = require('./s4-map')

/** { EntityTypeName: { props: Set, navs: Set } } from an OData V2 $metadata document. */
function parse (xml) {
  const types = {}
  const re = /<EntityType\s+Name="([^"]+)"[^>]*>([\s\S]*?)<\/EntityType>/g
  let m
  while ((m = re.exec(xml))) {
    types[m[1]] = {
      props: new Set([...m[2].matchAll(/<Property\s+Name="([^"]+)"/g)].map(x => x[1])),
      navs: new Set([...m[2].matchAll(/<NavigationProperty\s+Name="([^"]+)"/g)].map(x => x[1]))
    }
  }
  return types
}

const find = (types, fragment) => Object.entries(types).find(([name]) => name.includes(fragment))

/**
 * @param {{invoice: string, partner: string, order: string}} xml  $metadata text of the three services
 * @returns {{ok: boolean, text: string}[]}
 */
function verify (xml) {
  const out = []
  const expect = (label, ok) => out.push({ ok, text: label })
  const need = (service, typeFragment, props = [], navs = []) => {
    const hit = find(parse(xml[service]), typeFragment)
    if (!hit) { expect(`${service}: entity type "${typeFragment}" exists`, false); return }
    const [, t] = hit
    for (const p of props) expect(`${service}: ${typeFragment}.${p}`, t.props.has(p))
    for (const n of navs) expect(`${service}: ${typeFragment} navigation ${n}`, t.navs.has(n))
  }
  need('invoice', 'A_SupplierInvoiceType', NAMES.header, [NAMES.navPurchaseOrder, NAMES.navGlAccount])
  need('invoice', 'A_SuplrInvcItemPurOrdRefType', NAMES.purchaseOrderItem)
  need('invoice', 'SupplierInvoiceItemGLAcct', NAMES.glAccountItem)
  need('invoice', 'A_SupplierInvoiceType', ['SupplierInvoice', 'FiscalYear'])
  need('partner', 'A_SupplierType', ['Supplier', 'SupplierName', 'PostingIsBlocked'])
  need('order', 'A_PurchaseOrderType', ['PurchaseOrder', 'Supplier', 'DocumentCurrency', 'CompanyCode', 'PurchasingDocumentDeletionCode'], ['to_PurchaseOrderItem'])
  need('order', 'A_PurchaseOrderItemType', ['PurchaseOrderItem', 'OrderQuantity', 'PurchaseOrderQuantityUnit', 'IsFinallyInvoiced', 'PurchasingDocumentDeletionCode'])
  return out
}

module.exports = { parse, verify }
