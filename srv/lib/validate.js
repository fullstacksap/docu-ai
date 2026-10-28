'use strict'
/**
 * DEMO VALIDATION. Hardcoded rules and fake SAP master data, for demos only.
 *
 * It follows the contract of spec 03 (validation service), so the real service can replace this one file
 * later and nothing else changes (the same way s4.js stands in for the real submit):
 *
 *   validate(documentType, fields, options) -> { valid, payload, payloadHash, issues }
 *
 *   fields   rows like docx.ExtractedFields: { lineNo, name, label, value, confidence }
 *            (lineNo 0 = header field, 1..n = line item)
 *   options  { target: 'Grow' | 'RISE', today: Date (for tests), skipDemo: true to leave out the fake master-data checks }
 *   payload  JSON string of exactly what would be sent to SAP: { header, items } with sorted keys. The same shape s4.submit() takes.
 *   issues   [{ field, severity: 'error' | 'warning', code, message, source }]
 *            source: 'Mapping' = format and consistency rules, 'Demo rules' = the fake SAP master data below.
 *            Do NOT present 'Demo rules' issues as real SAP checks.
 *
 * Pure function: no database, no network, same input -> same output (and the same payloadHash).
 * The format rules are the same as app/ui5/webapp/model/validation.js (the browser copy). Keep them in step.
 */
const crypto = require('crypto')

const INVOICE = 'invoice'               // -> supplier invoice (API_SUPPLIERINVOICE_PROCESS_SRV)
const PURCHASE_ORDER = 'purchaseOrder'  // a customer's order -> sales order (API_SALES_ORDER_SRV)
const PAYMENT_ADVICE = 'paymentAdvice'  // a customer's payment -> incoming payment + clearing (Journal Entry SOAP APIs)
const POSTABLE = [INVOICE, PURCHASE_ORDER, PAYMENT_ADVICE]
const MAX_CUSTOMER_REFERENCE_LENGTH = 35 // sales order field PurchaseOrderByCustomer (BSTKD)
const MAX_PAYMENT_REFERENCE_LENGTH = 16  // journal entry reference (XBLNR)
const REQUIRED = ['documentNumber', 'documentDate', 'senderName', 'grossAmount', 'currencyCode']
const MAX_REFERENCE_LENGTH = 16 // SAP's invoice reference (XBLNR) holds 16 characters
const PO_PATTERN = /^\d{10}$/
const AMOUNT_PATTERN = /^[+-]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/
const TOLERANCE = 0.01
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

// ---- fake SAP master data (DEMO). Grow and RISE differ on purpose, so the target matters. ----------
// The first vendor and PO are the ones in test-data/sample-dox-job.json, so the sample invoice passes.
const DEMO_SAP = {
  Grow: {
    name: 'SAP Grow (demo data)',
    currencies: ['MYR', 'SGD', 'USD'],
    vendors: ['TS SUPPLY ENTERPRISE', 'Orion Aviation Supplies Sdn Bhd', 'Skyline Ground Handling Sdn Bhd'],
    purchaseOrders: {
      4100000189: { vendor: 'TS SUPPLY ENTERPRISE', currency: 'MYR', open: true, openAmount: 5000 },
      4100000190: { vendor: 'TS SUPPLY ENTERPRISE', currency: 'MYR', open: false, openAmount: 0 },
      4500012873: { vendor: 'Orion Aviation Supplies Sdn Bhd', currency: 'MYR', open: true, openAmount: 12500 },
      4500012990: { vendor: 'Skyline Ground Handling Sdn Bhd', currency: 'MYR', open: false, openAmount: 0 }
    }
  },
  RISE: {
    name: 'SAP RISE (demo data)',
    currencies: ['MYR', 'SGD', 'USD', 'EUR'],
    vendors: ['TS SUPPLY ENTERPRISE', 'Orion Aviation Supplies Sdn Bhd', 'Changi Cabin Services Pte Ltd'],
    purchaseOrders: {
      4100000189: { vendor: 'TS SUPPLY ENTERPRISE', currency: 'MYR', open: true, openAmount: 250 }, // less than the sample total on purpose
      4500012873: { vendor: 'Orion Aviation Supplies Sdn Bhd', currency: 'MYR', open: true, openAmount: 11000 },
      4500013100: { vendor: 'Changi Cabin Services Pte Ltd', currency: 'SGD', open: true, openAmount: 8000 }
    }
  }
}

// ---- parsing ---------------------------------------------------------------------------------
const parseAmount = text => {
  const s = String(text == null ? '' : text).trim()
  return AMOUNT_PATTERN.test(s) ? parseFloat(s.replace(/,/g, '')) : null
}

const validDay = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null
}

// 2026-10-02, 02/10/2026 (day first), 02-10-2026, 02.10.2026, 02 Oct 2026. null = not a real calendar date.
const parseDate = text => {
  const s = String(text == null ? '' : text).trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (m) return validDay(+m[1], +m[2], +m[3])
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s)
  if (m) return validDay(+m[3], +m[2], +m[1])
  m = /^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/.exec(s)
  if (m) {
    const mon = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase())
    return mon >= 0 ? validDay(+m[3], mon + 1, +m[1]) : null
  }
  return null
}

const money = n => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const sameName = (a, b) => {
  const n = x => String(x || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  return n(a) === n(b)
}

// Same value always gives the same text, whatever the order the keys were added in (needed for a stable hash).
const stable = v => {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']'
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
  }
  return JSON.stringify(v === undefined ? null : v)
}

// ---- the check -------------------------------------------------------------------------------
/** fields -> { header: {name: value}, items: [{name: value}] } (the shape s4.submit() takes), plus confidence and labels. */
function split (fields) {
  const header = {}
  const lines = {}
  const confidence = {}
  const label = {}
  for (const f of fields || []) {
    const value = f.value == null ? '' : String(f.value).trim()
    if (!f.lineNo) {
      header[f.name] = value
      confidence[f.name] = f.confidence == null ? 1 : Number(f.confidence)
      label[f.name] = f.label || f.name
    } else {
      (lines[f.lineNo] ||= {})[f.name] = value
    }
  }
  const items = Object.keys(lines).map(Number).sort((a, b) => a - b).map(n => lines[n])
  return { header, items, confidence, label }
}

const result = (header, items, issues) => {
  // errors first, then warnings; the order inside each group stays as found, so the output is stable
  issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
  const payload = stable({ header, items }) // what would be sent; the target only decides where
  const payloadHash = crypto.createHash('sha256').update(payload).digest('hex')
  return { valid: !issues.some(i => i.severity === 'error'), payload, payloadHash, issues }
}

function validate (documentType, fields, options = {}) {
  // A type that cannot be posted (a custom schema): nothing to check. postable: false tells callers this is not a check result.
  const type = documentType || INVOICE
  if (!POSTABLE.includes(type)) return { valid: true, postable: false, payload: null, payloadHash: null, issues: [] }
  if (type === PURCHASE_ORDER) return validateOrder(fields, options)
  if (type === PAYMENT_ADVICE) return validatePayment(fields, options)

  const target = DEMO_SAP[options.target] ? options.target : 'Grow'
  const sap = DEMO_SAP[target]
  const { header, items, confidence, label } = split(fields)

  const issues = []
  const add = (field, code, message, severity = 'error', source = 'Mapping') => {
    issues.push({ field, severity, code, message, source })
  }
  const lab = key => label[key] || key

  // --- required fields
  for (const key of REQUIRED) {
    if (!(key in header)) add(null, 'required', `No ${key} was extracted. SAP needs it to create the invoice.`)
    else if (!header[key]) add(key, 'required', `${lab(key)} is empty. SAP needs it to create the invoice.`)
  }

  // --- formats
  const ref = header.documentNumber || ''
  if (ref.length > MAX_REFERENCE_LENGTH) {
    add('documentNumber', 'length', `${lab('documentNumber')} is ${ref.length} characters. SAP accepts at most ${MAX_REFERENCE_LENGTH}.`)
  }
  const cur = header.currencyCode || ''
  if (cur && !CURRENCY_PATTERN.test(cur)) {
    add('currencyCode', 'format', `${lab('currencyCode')} "${cur}" should be a 3-letter code such as MYR or SGD.`)
  }
  const po = header.purchaseOrderNumber || ''
  if (po && !PO_PATTERN.test(po)) {
    add('purchaseOrderNumber', 'format', `${lab('purchaseOrderNumber')} "${po}" should be 10 digits.`)
  }

  const dates = {}
  for (const key of ['documentDate', 'dueDate']) {
    const v = header[key]
    if (!v) continue
    dates[key] = parseDate(v)
    if (!dates[key]) add(key, 'format', `${lab(key)} "${v}" is not a date SAP can read. Use a form like 02 Oct 2026 or 2026-10-02.`)
  }

  const amounts = {}
  for (const key of ['netAmount', 'taxAmount', 'grossAmount']) {
    const v = header[key]
    if (!v) continue
    amounts[key] = parseAmount(v)
    if (amounts[key] === null) {
      add(key, 'format', `${lab(key)} "${v}" is not a plain amount. Use digits with an optional decimal point, like 1,234.50.`)
    } else if (amounts[key] < 0) {
      add(key, 'negative', `${lab(key)} is negative. Check that this is a credit note.`, 'warning')
    }
  }

  // --- consistency
  const { netAmount: net, taxAmount: tax, grossAmount: gross } = amounts
  if (net != null && tax != null && gross != null && Math.abs(net + tax - gross) >= TOLERANCE) {
    // Which of the three is wrong is unknown. The one the extraction was least sure about is the best guess.
    const key = ['netAmount', 'taxAmount', 'grossAmount'].reduce((best, k) => (confidence[k] < confidence[best] ? k : best), 'grossAmount')
    add(key, 'total', `${lab('netAmount')} ${money(net)} + ${lab('taxAmount')} ${money(tax)} is ${money(net + tax)}, but ${lab('grossAmount')} is ${money(gross)} (off by ${money(Math.abs(net + tax - gross))}). Check the value this field was read from.`)
  }

  const lineAmounts = items.map(l => (l.netAmount ? parseAmount(l.netAmount) : null))
  if (net != null && lineAmounts.length && lineAmounts.every(n => n !== null)) {
    const sum = lineAmounts.reduce((a, b) => a + b, 0)
    if (Math.abs(sum - net) >= TOLERANCE) {
      add('netAmount', 'lines', `Line items add up to ${money(sum)}, but ${lab('netAmount')} is ${money(net)}.`)
    }
  }

  if (dates.documentDate && dates.dueDate && dates.dueDate < dates.documentDate) {
    add('dueDate', 'dates', `${lab('dueDate')} is before ${lab('documentDate')}.`)
  }
  const now = options.today || new Date()
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  if (dates.documentDate && dates.documentDate.getTime() > todayUtc) {
    add('documentDate', 'future', `${lab('documentDate')} is in the future.`, 'warning')
  }

  // --- DEMO "SAP" checks against the fake master data above
  // options.skipDemo: real SAP master data is checked elsewhere (srv/lib/validation.js), so the fake data is not used
  const demo = (field, code, message) => { if (!options.skipDemo) add(field, code, message, 'error', 'Demo rules') }
  const vendor = header.senderName || ''
  const vendorKnown = !!vendor && sap.vendors.some(v => sameName(v, vendor))
  if (vendor && !vendorKnown) {
    demo('senderName', 'vendor', `Vendor "${vendor}" is not in ${sap.name}. Check the spelling, or ask master data to create the vendor.`)
  }
  if (CURRENCY_PATTERN.test(cur) && !sap.currencies.includes(cur)) {
    demo('currencyCode', 'currency', `Currency ${cur} is not set up in ${sap.name}.`)
  }
  if (PO_PATTERN.test(po)) {
    const order = sap.purchaseOrders[po]
    if (!order) {
      demo('purchaseOrderNumber', 'po-missing', `Purchase order ${po} was not found in ${sap.name}.`)
    } else if (!order.open) {
      demo('purchaseOrderNumber', 'po-closed', `Purchase order ${po} is closed. Nothing more can be invoiced against it.`)
    } else {
      if (vendorKnown && !sameName(order.vendor, vendor)) {
        demo('senderName', 'po-vendor', `Purchase order ${po} belongs to ${order.vendor}, not ${vendor}.`)
      }
      if (CURRENCY_PATTERN.test(cur) && order.currency !== cur) {
        demo('currencyCode', 'po-currency', `Purchase order ${po} is in ${order.currency}, but the invoice is in ${cur}.`)
      }
      if (gross != null && gross > order.openAmount) {
        demo('grossAmount', 'po-amount', `Invoice total ${money(gross)} is more than the ${money(order.openAmount)} still open on purchase order ${po}.`)
      }
    }
  }

  return result(header, items, issues)
}

// ---- a customer's purchase order -> sales order ---------------------------------------------------
// SAP prices the order itself and takes the currency from the customer, so amounts are only checked for consistency.
// What SAP needs: who orders (senderName -> SAP customer), their order number, and per line a material and a quantity.
const lineLabel = (l, i) => `Line ${i + 1}${l.description ? ` ("${String(l.description).slice(0, 40)}")` : ''}`

function validateOrder (fields, options = {}) {
  const { header, items, label } = split(fields)
  const issues = []
  const lab = key => label[key] || key
  const add = (field, code, message, severity = 'error') => issues.push({ field, severity, code, message, source: 'Mapping' })

  for (const key of ['documentNumber', 'documentDate', 'senderName']) {
    const what = { documentNumber: 'the customer\'s order number', documentDate: 'the order date', senderName: 'the customer' }[key]
    if (!(key in header)) add(null, 'required', `No ${key} was extracted. SAP needs ${what} to create the sales order.`)
    else if (!header[key]) add(key, 'required', `${lab(key)} is empty. SAP needs ${what} to create the sales order.`)
  }
  const ref = header.documentNumber || ''
  if (ref.length > MAX_CUSTOMER_REFERENCE_LENGTH) add('documentNumber', 'length', `${lab('documentNumber')} is ${ref.length} characters. SAP accepts at most ${MAX_CUSTOMER_REFERENCE_LENGTH}.`)
  const cur = header.currencyCode || ''
  if (cur && !CURRENCY_PATTERN.test(cur)) add('currencyCode', 'format', `${lab('currencyCode')} "${cur}" should be a 3-letter code such as MYR or SGD.`)

  const dates = {}
  for (const key of ['documentDate', 'deliveryDate']) {
    if (!header[key]) continue
    dates[key] = parseDate(header[key])
    if (!dates[key]) add(key, 'format', `${lab(key)} "${header[key]}" is not a date SAP can read. Use a form like 02 Oct 2026 or 2026-10-02.`)
  }
  if (dates.documentDate && dates.deliveryDate && dates.deliveryDate < dates.documentDate) add('deliveryDate', 'dates', `${lab('deliveryDate')} is before ${lab('documentDate')}.`, 'warning')

  for (const key of ['netAmount', 'grossAmount']) {
    if (header[key] && parseAmount(header[key]) === null) add(key, 'format', `${lab(key)} "${header[key]}" is not a plain amount. Use digits with an optional decimal point, like 1,234.50.`)
  }

  if (!items.length) add(null, 'lines', 'No order lines were extracted. A sales order needs at least one line with a material and a quantity.')
  items.forEach((l, i) => {
    const q = parseAmount(l.quantity)
    if (!l.quantity) add(null, 'line-quantity', `${lineLabel(l, i)} has no quantity.`)
    else if (q === null || q <= 0) add(null, 'line-quantity', `${lineLabel(l, i)}: quantity "${l.quantity}" is not a positive number.`)
    if (!l.materialNumber && !l.customerMaterialNumber && !l.senderMaterialNumber && !l.description) {
      add(null, 'line-material', `${lineLabel(l, i)} has neither a material number nor a description, so the material cannot be found.`)
    }
  })

  // consistency of the printed amounts (SAP prices the order itself, so these only warn)
  const net = header.netAmount ? parseAmount(header.netAmount) : null
  const lineAmounts = items.map(l => (l.netAmount ? parseAmount(l.netAmount) : null))
  if (net !== null && lineAmounts.length && lineAmounts.every(a => a !== null)) {
    const sum = lineAmounts.reduce((a, b) => a + b, 0)
    if (Math.abs(sum - net) >= TOLERANCE) add('netAmount', 'lines', `Order lines add up to ${money(sum)}, but ${lab('netAmount')} is ${money(net)}.`, 'warning')
  }
  return result(header, items, issues)
}

// ---- a customer's payment advice -> incoming payment that clears their invoices ---------------------
// Each line names one of OUR invoices (billing document) and what was paid for it. Cash discounts and deductions
// would leave a residual item, which this app does not post: those advices are cleared by hand in SAP.
/** What the customer paid for one advice line: the line amount minus discount and deduction. */
const paidOf = l => {
  const net = parseAmount(l.netAmount)
  if (net === null) return null
  const minus = k => (l[k] ? parseAmount(l[k]) || 0 : 0)
  return net - minus('discountAmount') - minus('deductionAmount')
}

function validatePayment (fields, options = {}) {
  const { header, items, label } = split(fields)
  const issues = []
  const lab = key => label[key] || key
  const add = (field, code, message, severity = 'error') => issues.push({ field, severity, code, message, source: 'Mapping' })

  for (const key of ['documentNumber', 'documentDate', 'senderName', 'grossAmount', 'currencyCode']) {
    if (!(key in header)) add(null, 'required', `No ${key} was extracted. SAP needs it to post the payment.`)
    else if (!header[key]) add(key, 'required', `${lab(key)} is empty. SAP needs it to post the payment.`)
  }
  const ref = header.documentNumber || ''
  if (ref.length > MAX_PAYMENT_REFERENCE_LENGTH) add('documentNumber', 'length', `${lab('documentNumber')} is ${ref.length} characters. SAP accepts at most ${MAX_PAYMENT_REFERENCE_LENGTH}.`)
  const cur = header.currencyCode || ''
  if (cur && !CURRENCY_PATTERN.test(cur)) add('currencyCode', 'format', `${lab('currencyCode')} "${cur}" should be a 3-letter code such as MYR or SGD.`)
  if (header.documentDate && !parseDate(header.documentDate)) add('documentDate', 'format', `${lab('documentDate')} "${header.documentDate}" is not a date SAP can read. Use a form like 02 Oct 2026 or 2026-10-02.`)
  const gross = header.grossAmount ? parseAmount(header.grossAmount) : null
  if (header.grossAmount && gross === null) add('grossAmount', 'format', `${lab('grossAmount')} "${header.grossAmount}" is not a plain amount. Use digits with an optional decimal point, like 1,234.50.`)
  else if (gross !== null && gross <= 0) add('grossAmount', 'negative', `${lab('grossAmount')} must be more than zero.`)

  if (!items.length) add(null, 'lines', 'No paid invoices were extracted. The advice must list which invoices are paid.')
  const seen = new Set()
  items.forEach((l, i) => {
    const name = `Line ${i + 1}${l.documentNumber ? ` (invoice ${l.documentNumber})` : ''}`
    if (!l.documentNumber) add(null, 'line-invoice', `${name} has no invoice number, so SAP cannot tell which invoice is paid.`)
    else if (seen.has(l.documentNumber)) add(null, 'line-invoice', `${name} appears twice.`)
    seen.add(l.documentNumber)
    if (!l.netAmount) add(null, 'line-amount', `${name} has no amount.`)
    else if (parseAmount(l.netAmount) === null) add(null, 'line-amount', `${name}: amount "${l.netAmount}" is not a plain amount.`)
    for (const k of ['discountAmount', 'deductionAmount']) {
      if (!l[k]) continue
      const v = parseAmount(l[k])
      if (v === null) add(null, 'line-amount', `${name}: ${k === 'discountAmount' ? 'discount' : 'deduction'} "${l[k]}" is not a plain amount.`)
      else if (Math.abs(v) >= TOLERANCE) add(null, 'deduction', `${name} has a ${k === 'discountAmount' ? 'discount' : 'deduction'} of ${money(v)}. Payments with discounts or deductions are cleared by hand in SAP (this app clears full payments only).`)
    }
  })

  const paid = items.map(paidOf)
  if (gross !== null && paid.length && paid.every(p => p !== null)) {
    const sum = paid.reduce((a, b) => a + b, 0)
    if (Math.abs(sum - gross) >= TOLERANCE) add('grossAmount', 'lines', `The paid invoices add up to ${money(sum)}, but ${lab('grossAmount')} is ${money(gross)}.`)
  }
  return result(header, items, issues)
}

module.exports = { validate, split, paidOf, INVOICE, PURCHASE_ORDER, PAYMENT_ADVICE, POSTABLE, DEMO_SAP, parseAmount, parseDate }