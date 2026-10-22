'use strict'
/**
 * The check a document goes through before submit.
 *
 *   mock  - srv/lib/validate.js alone, with its fake master data (local runs, tests).
 *   real  - the same format and consistency rules, plus what only SAP knows: is the vendor there and not blocked,
 *           does the purchase order exist, is it open, is it this vendor's and in this currency, can the lines be
 *           matched, and is everything the posting needs set up.
 *
 * Same answer shape in both modes: { valid, payload, payloadHash, issues }. Async, because the real one asks SAP.
 */
const { validate, INVOICE } = require('./validate')
const strict = require('./strict')
const cfgOf = require('./s4-config')
const lookup = require('./s4-lookup')
const { planPurchaseOrder, netTotal } = require('./s4-map')
const { parseAmount } = require('./validate')

async function check (documentType, fields, options = {}) {
  // not an invoice: nothing to check and nothing to ask SAP (validate() returns the postable: false answer)
  if (documentType !== INVOICE) return validate(documentType, fields, options)

  // strict mode without a SAP system: format checks only, never the fake vendors and purchase orders
  if (cfgOf.mode() === 'mock') return validate(documentType, fields, strict.on() ? { ...options, skipDemo: true } : options)

  const target = cfgOf.forcedTarget() || options.target || 'Grow'
  const cfg = cfgOf.settings(target)
  const base = validate(documentType, fields, { ...options, target, skipDemo: true })
  const { header, items } = JSON.parse(base.payload)
  const issues = base.issues.slice()
  const add = (field, code, message, source = 'SAP') => issues.push({ field, severity: 'error', code, message, source })
  const po = header.purchaseOrderNumber

  const problems = cfgOf.setupProblems(cfg, { hasPurchaseOrder: !!po })
  problems.forEach(p => add(null, 'setup', p, 'Setup'))
  if (problems.some(p => p.includes('not connected'))) return finish(base, issues)

  const gross = parseAmount(header.grossAmount)
  if (gross !== null && gross < 0) add('grossAmount', 'credit-note', 'Credit notes are not supported yet. Create this one in SAP.', 'Mapping')
  if (gross !== null && netTotal(header) === null) add('netAmount', 'net-missing', 'The net amount is needed to create the invoice lines.', 'Mapping')

  // vendor
  let vendor = null
  if (header.senderName) {
    const found = await lookup.findVendors(cfg, header.senderName)
    if (!found.length) add('senderName', 'vendor', `Vendor "${header.senderName}" was not found in ${cfg.target}. Check the spelling, or ask master data to create the vendor.`)
    else if (found.length > 1) add('senderName', 'vendor-ambiguous', `More than one vendor in ${cfg.target} is called "${header.senderName}". Master data has to make the name unique.`)
    else if (found[0].blocked) add('senderName', 'vendor-blocked', `Vendor "${header.senderName}" is blocked for posting in ${cfg.target}.`)
    else vendor = found[0]
  }

  // purchase order
  if (/^\d{10}$/.test(po || '')) {
    const order = await lookup.getPurchaseOrder(cfg, po)
    if (!order) add('purchaseOrderNumber', 'po-missing', `Purchase order ${po} was not found in ${cfg.target}.`)
    else if (order.deleted) add('purchaseOrderNumber', 'po-closed', `Purchase order ${po} is deleted in ${cfg.target}.`)
    else {
      if (vendor && order.supplier && order.supplier !== vendor.supplier) add('senderName', 'po-vendor', `Purchase order ${po} belongs to vendor ${order.supplier}, not ${vendor.supplier} (${vendor.name}).`)
      if (header.currencyCode && order.currency && order.currency !== header.currencyCode) add('currencyCode', 'po-currency', `Purchase order ${po} is in ${order.currency}, but the invoice is in ${header.currencyCode}.`)
      if (cfg.companyCode && order.companyCode && order.companyCode !== cfg.companyCode) add('purchaseOrderNumber', 'po-company', `Purchase order ${po} belongs to company code ${order.companyCode}, but this system books in ${cfg.companyCode}.`)
      const plan = planPurchaseOrder(header, items, order.items)
      if (!plan.ok) add('purchaseOrderNumber', order.items.length ? 'po-lines' : 'po-closed', plan.reason)
    }
  }
  return finish(base, issues)
}

function finish (base, issues) {
  issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
  return { ...base, issues, valid: !issues.some(i => i.severity === 'error') }
}

module.exports = { check }