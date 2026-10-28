'use strict'
/**
 * Submit target (SAP Grow / RISE).
 *
 *   mock  - nothing is configured (see s4-config.js): returns a MOCK-... reference. Used by local runs and the tests.
 *   real  - creates the supplier invoice through the SAP API. By default it is PARKED (a draft for the AP clerk).
 *
 * Same signature in both modes, so the caller does not change.
 */
const crypto = require('crypto')
const strict = require('./strict')
const cfgOf = require('./s4-config')
const client = require('./s4-client')
const lookup = require('./s4-lookup')
const { mapInvoice, marker } = require('./s4-map')
const sales = require('./s4-sales')
const payment = require('./s4-payment')
const { PURCHASE_ORDER, PAYMENT_ADVICE } = require('./validate')

/**
 * @param {object} payload  { header: {name: value}, items: [{name: value}] }
 * @param {string} idempotencyKey  stable key per document, so a retry never posts twice
 * @param {{target?: string, supplier?: string, docType?: string, paymentRef?: string, onPosted?: Function}} [options]
 *   supplier: SAP supplier (invoice) or customer (purchase order, payment advice) number picked on the review screen
 *   docType:  invoice (default) -> supplier invoice, purchaseOrder -> sales order (s4-sales.js), paymentAdvice -> payment (s4-payment.js)
 * @returns {Promise<{reference: string}>}
 */
const NAMES = { Grow: 'SAP Grow', RISE: 'SAP RISE' }

async function submit (payload, idempotencyKey, options = {}) {
  const target = options.target || cfgOf.forcedTarget() || 'Grow'
  if (cfgOf.mode() === 'mock' && strict.on() && process.env.S4_MOCK_FAIL !== 'true') throw strict.refuse('The connection to ' + (NAMES[target] || 'SAP'))
  if (cfgOf.mode() === 'mock') {
    await new Promise(r => setTimeout(r, 500))
    if (process.env.S4_MOCK_FAIL === 'true') throw new Error('SAP rejected the invoice (mock failure, S4_MOCK_FAIL=true)')   // for tests
    const ref = 'MOCK-' + crypto.createHash('sha1').update(idempotencyKey).digest('hex').slice(0, 10).toUpperCase()
    return { reference: ref }
  }

  const cfg = cfgOf.settings(target)
  const { header } = payload
  if (options.docType === PURCHASE_ORDER || options.docType === PAYMENT_ADVICE) {
    const kind = options.docType === PURCHASE_ORDER ? 'salesOrder' : 'payment'
    const missing = cfgOf.setupProblems(cfg, { kind })
    if (missing.length) throw new client.S4Error(missing.join(' '))
    return kind === 'salesOrder'
      ? sales.submit(cfg, payload, { customer: options.supplier })
      : payment.submit(cfg, payload, idempotencyKey, { customer: options.supplier, paymentRef: options.paymentRef, onPosted: options.onPosted })
  }
  const problems = cfgOf.setupProblems(cfg, { hasPurchaseOrder: !!header.purchaseOrderNumber })
  if (problems.length) throw new client.S4Error(problems.join(' '))

  // the SAP supplier picked on the review screen wins; otherwise the name on the invoice (s4-lookup.js findVendors)
  let supplier = options.supplier
  if (!supplier) {
    const vendors = await lookup.findVendors(cfg, header.senderName)
    if (vendors.length !== 1) {
      throw new client.S4Error(vendors.length
        ? `More than one SAP supplier matches "${header.senderName}". Pick the right one under "SAP supplier" on the review screen.`
        : `No SAP supplier is called "${header.senderName}". Pick the right one under "SAP supplier" on the review screen.`)
    }
    supplier = vendors[0].supplier
  }

  // Does SAP already have this invoice? Ours (a retry after a lost answer): hand back its reference.
  // Somebody else's with the same number: stop, this would be a duplicate.
  const existing = await lookup.findInvoice(cfg, { companyCode: cfg.companyCode, supplier, reference: header.documentNumber })
  if (existing) {
    const ref = `${existing.number}/${existing.fiscalYear}`
    if (existing.headerText === marker(idempotencyKey)) return { reference: describe(ref, existing.status) }
    throw new client.S4Error(`SAP already has an invoice ${header.documentNumber} from this vendor (${ref}). Not creating a duplicate.`)
  }

  const po = header.purchaseOrderNumber ? await lookup.getPurchaseOrder(cfg, header.purchaseOrderNumber) : null
  const body = mapInvoice(payload, { cfg, supplier, po, key: idempotencyKey })
  const created = await client.post(cfg, 'invoice', '/A_SupplierInvoice', body)
  return { reference: describe(`${created.SupplierInvoice}/${created.FiscalYear}`, created.SupplierInvoiceStatus || (cfg.mode === 'park' ? 'A' : '')) }
}

// "5105600123/2026 (parked)": the person reading it knows whether SAP still needs a click
const describe = (ref, status) => (status === 'A' ? `${ref} (parked)` : ref)

module.exports = { submit }
