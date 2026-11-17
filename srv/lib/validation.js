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
const { validate, INVOICE, PURCHASE_ORDER, PAYMENT_ADVICE } = require('./validate')
const sales = require('./s4-sales')
const payment = require('./s4-payment')
const strict = require('./strict')
const cfgOf = require('./s4-config')
const lookup = require('./s4-lookup')
const { planPurchaseOrder, netTotal, marker } = require('./s4-map')
const match = require('./match-rules')
const { parseAmount } = require('./validate')

/**
 * options: { target, party, documentId, localDuplicates }
 *   party            the SAP supplier / customer picked on the review screen (Documents.sapSupplier)
 *   documentId       the document being checked: an invoice SAP has with ITS retry marker is its own, not a duplicate
 *   localDuplicates  async ({ number, supplier, name }) -> [{ fileName, status }]: other Docu AI documents with this
 *                    supplier and invoice number (the handler asks the database; left out at submit)
 *
 * Invoices against a real SAP system also get the matching rules (match-rules.js, build step 4): price and quantity
 * against the PO items, po-unit, po-absent, the SAP duplicate, duplicate-local. And the answer carries `facts`: what
 * was read from SAP (vendor, vendor matches, the PO with its items, a duplicate), for the agent. Not stored.
 */
async function check (documentType, fields, options = {}) {
  const type = documentType || INVOICE
  // not a postable type: nothing to check and nothing to ask SAP (validate() returns the postable: false answer)
  if (![INVOICE, PURCHASE_ORDER, PAYMENT_ADVICE].includes(type)) return validate(type, fields, options)

  // strict mode without a SAP system: format checks only, never the fake vendors and purchase orders
  if (cfgOf.mode() === 'mock') return validate(type, fields, strict.on() ? { ...options, skipDemo: true } : options)
  if (type !== INVOICE) return checkCustomerDocument(type, fields, options)

  const target = cfgOf.forcedTarget() || options.target || 'Grow'
  const cfg = cfgOf.settings(target)
  const base = validate(documentType, fields, { ...options, target, skipDemo: true })
  const { header, items } = JSON.parse(base.payload)
  const issues = base.issues.slice()
  const add = (field, code, message, source = 'SAP', severity = 'error') => issues.push({ field, severity, code, message, source })
  const po = header.purchaseOrderNumber
  const facts = { target: cfg.target, vendor: null, vendorMatches: [], purchaseOrder: null, duplicate: null, lines: [] }

  const problems = cfgOf.setupProblems(cfg, { hasPurchaseOrder: !!po })
  problems.forEach(p => add(null, 'setup', p, 'Setup'))
  if (problems.some(p => p.includes('not connected'))) return finish(base, issues, facts)

  const gross = parseAmount(header.grossAmount)
  if (gross !== null && gross < 0) add('grossAmount', 'credit-note', 'Credit notes are not supported yet. Create this one in SAP.', 'Mapping')
  if (gross !== null && netTotal(header) === null) add('netAmount', 'net-missing', 'The net amount is needed to create the invoice lines.', 'Mapping')

  // vendor: the one picked on the review screen (or proposed by the agent) wins, as at submit; else by the printed name
  let vendor = null
  if (options.party) {
    const picked = await lookup.getParty(cfg, 'supplier', options.party)
    facts.vendorMatches = picked ? [{ ...picked, how: 'picked' }] : []
    if (!picked) add('senderName', 'vendor', `Supplier ${options.party}, picked for this invoice, was not found in ${cfg.target}. Pick the supplier again.`)
    else if (picked.blocked) add('senderName', 'vendor-blocked', `Supplier ${picked.name} (${picked.supplier}), picked for this invoice, is blocked for posting in ${cfg.target}.`)
    else vendor = { ...picked, how: 'picked' }
  } else if (header.senderName) {
    const found = await lookup.findVendors(cfg, header.senderName)
    facts.vendorMatches = found
    if (!found.length) add('senderName', 'vendor', `Vendor "${header.senderName}" was not found in ${cfg.target}. Check the spelling, or ask master data to create the vendor.`)
    else if (found.length > 1) add('senderName', 'vendor-ambiguous', `More than one vendor in ${cfg.target} is called "${header.senderName}". Master data has to make the name unique.`)
    else if (found[0].blocked) add('senderName', 'vendor-blocked', `Vendor "${header.senderName}" is blocked for posting in ${cfg.target}.`)
    else vendor = found[0]
  }
  facts.vendor = vendor

  // purchase order
  if (!po) {
    // no PO number: booked as a non-PO invoice to the G/L account. Allowed unless the deployment requires a PO (Q8).
    const required = process.env.MATCH_PO_REQUIRED === 'true'
    add('purchaseOrderNumber', 'po-absent', required
      ? 'The invoice has no purchase order number, and this system only accepts invoices against a purchase order. Add the number.'
      : 'The invoice has no purchase order number, so it is booked without one, to the G/L account set for this system. If it belongs to a purchase order, add the number.',
    'Mapping', required ? 'error' : 'warning')
  } else if (/^\d{10}$/.test(po)) {
    const order = await lookup.getPurchaseOrder(cfg, po)
    facts.purchaseOrder = order
    if (!order) add('purchaseOrderNumber', 'po-missing', `Purchase order ${po} was not found in ${cfg.target}.`)
    else if (order.deleted) add('purchaseOrderNumber', 'po-closed', `Purchase order ${po} is deleted in ${cfg.target}.`)
    else {
      if (vendor && order.supplier && order.supplier !== vendor.supplier) add('senderName', 'po-vendor', `Purchase order ${po} belongs to vendor ${order.supplier}, not ${vendor.supplier} (${vendor.name}).`)
      const sameCurrency = !header.currencyCode || !order.currency || order.currency === header.currencyCode
      if (!sameCurrency) add('currencyCode', 'po-currency', `Purchase order ${po} is in ${order.currency}, but the invoice is in ${header.currencyCode}.`)
      if (cfg.companyCode && order.companyCode && order.companyCode !== cfg.companyCode) add('purchaseOrderNumber', 'po-company', `Purchase order ${po} belongs to company code ${order.companyCode}, but this system books in ${cfg.companyCode}.`)
      const plan = planPurchaseOrder(header, items, order.items)
      if (!plan.ok) add('purchaseOrderNumber', order.items.length ? 'po-lines' : 'po-closed', plan.reason)
      else if (sameCurrency) {
        // price and quantity of each line against its PO item (match-rules.js)
        // facts.lines: the numbers behind each price, quantity and unit issue, for the agent's exact check
        match.checkLines(plan.pairs, { purchaseOrder: po, currency: order.currency || header.currencyCode, mode: cfg.mode, tolerance: match.tolerances() }, facts.lines)
          .forEach(i => issues.push(i))
      }
    }
  }

  // does SAP already have this invoice? (decision D12: found here, when the document arrives, and again at submit)
  const supplier = vendor?.supplier || options.party
  if (supplier && header.documentNumber && cfg.companyCode) {
    const existing = await lookup.findInvoice(cfg, { companyCode: cfg.companyCode, supplier, reference: header.documentNumber })
    // SAP's invoice with THIS document's retry marker is its own (a submit whose answer was lost): submit picks it up
    const own = existing && options.documentId && existing.headerText === marker(options.documentId)
    if (existing && !own) {
      facts.duplicate = existing
      add('documentNumber', 'duplicate', `SAP already has invoice ${header.documentNumber} from this vendor (${existing.number}/${existing.fiscalYear}). Submitting it would create a duplicate.`)
    }
  }

  // the same invoice in another Docu AI document (another file, so the file-hash check did not catch it)
  if (options.localDuplicates && header.documentNumber) {
    const others = await options.localDuplicates({ number: header.documentNumber, supplier: supplier || null, name: header.senderName || '' })
    if (others.length) {
      const list = others.slice(0, 3).map(d => `${d.fileName} (${d.status})`).join(', ') + (others.length > 3 ? ', ...' : '')
      add('documentNumber', 'duplicate-local', `${others.length === 1 ? 'Another document' : `${others.length} other documents`} in Docu AI ${others.length === 1 ? 'has' : 'have'} the same supplier and invoice number ${header.documentNumber}: ${list}. Check that this is not the same invoice twice.`, 'Docu AI', 'warning')
    }
  }
  return finish(base, issues, facts)
}

// A customer's purchase order or payment advice: the format rules, then what SAP says (s4-sales.js / s4-payment.js prepare).
async function checkCustomerDocument (type, fields, options) {
  const target = cfgOf.forcedTarget() || options.target || 'Grow'
  const cfg = cfgOf.settings(target)
  const base = validate(type, fields, { ...options, target, skipDemo: true })
  const issues = base.issues.slice()
  const kind = type === PURCHASE_ORDER ? 'salesOrder' : 'payment'
  const problems = cfgOf.setupProblems(cfg, { kind })
  problems.forEach(p => issues.push({ field: null, severity: 'error', code: 'setup', message: p, source: 'Setup' }))
  if (problems.length) return finish(base, issues)
  // the SAP checks need readable lines; with format errors they would only repeat them
  if (issues.some(i => i.severity === 'error' && /^line-|^lines$|^required$/.test(i.code))) return finish(base, issues)

  const payload = JSON.parse(base.payload)
  const ready = await (kind === 'salesOrder' ? sales : payment).prepare(cfg, payload, { customer: options.party })
  ready.problems.forEach(p => issues.push({ field: p.field || null, severity: p.severity, code: p.code, message: p.message, source: 'SAP' }))
  return finish(base, issues)
}

function finish (base, issues, facts) {
  issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
  return { ...base, issues, valid: !issues.some(i => i.severity === 'error'), ...(facts ? { facts } : {}) }
}

module.exports = { check }