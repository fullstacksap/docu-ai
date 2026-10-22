'use strict'
/**
 * Offline check of the demo validation (srv/lib/validate.js). No server, no network, no DOX.
 *   npm run test:validate
 */
const fs = require('fs')
const path = require('path')
const dox = require('../srv/lib/dox')
const { validate } = require('../srv/lib/validate')

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}

// the real DOX sample the mock mode serves, as ExtractedFields rows
const job = JSON.parse(fs.readFileSync(path.join(__dirname, '../test-data/sample-dox-job.json'), 'utf8'))
const sample = () => dox.toFieldRows(job).map(r => ({ ...r }))
const change = (fields, name, value) => fields.map(f => (f.name === name && !f.lineNo ? { ...f, value } : f))
const codes = r => r.issues.map(i => `${i.field}:${i.code}`).join(', ')
const has = (r, field, code) => r.issues.some(i => i.field === field && i.code === code)
const TODAY = new Date(2026, 9, 19)

// 1. the sample invoice
const ok = validate('invoice', sample(), { target: 'Grow', today: TODAY })
check('sample invoice is valid on Grow', ok.valid && ok.issues.length === 0, codes(ok))
check('payload has header and items', JSON.parse(ok.payload).header.documentNumber === 'TEST1' && JSON.parse(ok.payload).items.length === 1)
const rise = validate('invoice', sample(), { target: 'RISE', today: TODAY })
check('the target matters: on RISE the open PO amount is too small', !rise.valid && has(rise, 'grossAmount', 'po-amount'), codes(rise))

// 2. the hash
const again = validate('invoice', sample(), { target: 'Grow', today: TODAY })
check('same input gives the same payloadHash', ok.payloadHash === again.payloadHash && /^[0-9a-f]{64}$/.test(ok.payloadHash))
const shuffled = validate('invoice', sample().reverse(), { target: 'Grow', today: TODAY })
check('field order does not change the hash', ok.payloadHash === shuffled.payloadHash)
const edited = validate('invoice', change(sample(), 'documentNumber', 'TEST2'), { target: 'Grow', today: TODAY })
check('a changed value changes the hash', ok.payloadHash !== edited.payloadHash)
check('the hash ignores confidence and coordinates', ok.payloadHash === validate('invoice', sample().map(f => ({ ...f, confidence: 0.1, x: 0 })), { target: 'Grow', today: TODAY }).payloadHash)

// 3. format rules (source Mapping)
let r = validate('invoice', change(sample(), 'documentNumber', ''), { today: TODAY })
check('empty required field is an error naming the field', !r.valid && has(r, 'documentNumber', 'required'), codes(r))
r = validate('invoice', sample().filter(f => f.name !== 'senderName'), { today: TODAY })
check('missing required field is an error for the whole document', has(r, null, 'required'), codes(r))
r = validate('invoice', change(sample(), 'documentNumber', 'INV-2026-0000000001'), { today: TODAY })
check('reference longer than 16 characters is an error', has(r, 'documentNumber', 'length'), codes(r))
r = validate('invoice', change(sample(), 'currencyCode', 'RM'), { today: TODAY })
check('currency must be 3 letters', has(r, 'currencyCode', 'format'), codes(r))
r = validate('invoice', change(sample(), 'purchaseOrderNumber', '12345'), { today: TODAY })
check('PO number must be 10 digits', has(r, 'purchaseOrderNumber', 'format'), codes(r))
r = validate('invoice', change(sample(), 'documentDate', '31/02/2026'), { today: TODAY })
check('impossible date is an error', has(r, 'documentDate', 'format'), codes(r))
r = validate('invoice', change(sample(), 'grossAmount', '3OO'), { today: TODAY })
check('amount that is not a number is an error', has(r, 'grossAmount', 'format'), codes(r))
r = validate('invoice', change(sample(), 'grossAmount', '350'), { today: TODAY })
// the issue sits on the one of the three amounts DOX was least sure about (taxAmount in this sample)
check('net + tax must equal gross', r.issues.some(i => i.code === 'total'), codes(r))
r = validate('invoice', change(sample(), 'netAmount', '290'), { today: TODAY })
check('line items must add up to net', has(r, 'netAmount', 'lines'), codes(r))
r = validate('invoice', change(sample(), 'dueDate', '2025-01-01'), { today: TODAY })
check('due date before invoice date is an error', has(r, 'dueDate', 'dates'), codes(r))

// 4. warnings do not block
r = validate('invoice', change(change(sample(), 'documentDate', '2027-01-01'), 'dueDate', '2027-02-01'), { today: TODAY })
check('future invoice date is a warning, not an error', r.valid && r.issues.some(i => i.code === 'future' && i.severity === 'warning'), codes(r))

// 5. demo master data (source Demo rules)
r = validate('invoice', change(sample(), 'senderName', 'TS SUPLY ENTERPRISE'), { today: TODAY })
check('unknown vendor is an error from the demo rules', has(r, 'senderName', 'vendor') && r.issues.find(i => i.code === 'vendor').source === 'Demo rules', codes(r))
r = validate('invoice', change(sample(), 'purchaseOrderNumber', '4100000190'), { today: TODAY })
check('closed PO is an error', has(r, 'purchaseOrderNumber', 'po-closed'), codes(r))
r = validate('invoice', change(sample(), 'purchaseOrderNumber', '4999999999'), { today: TODAY })
check('unknown PO is an error', has(r, 'purchaseOrderNumber', 'po-missing'), codes(r))
r = validate('invoice', change(sample(), 'currencyCode', 'EUR'), { target: 'Grow', today: TODAY })
check('currency not set up in the target is an error', has(r, 'currencyCode', 'currency'), codes(r))
r = validate('invoice', change(change(sample(), 'grossAmount', '9000'), 'netAmount', '9000'), { today: TODAY })
check('amount above the open PO amount is an error', has(r, 'grossAmount', 'po-amount'), codes(r))
r = validate('invoice', change(sample(), 'senderName', 'Orion Aviation Supplies Sdn Bhd'), { today: TODAY })
check('vendor that does not own the PO is an error', has(r, 'senderName', 'po-vendor'), codes(r))

// 6. not an invoice: extract and review only, no invoice rules
for (const type of ['po', 'paymentAdvice']) {
  const empty = validate(type, [], { today: TODAY })
  check(`${type}: no invoice errors even with no fields`, empty.valid && empty.issues.length === 0 && empty.postable === false, codes(empty))
  check(`${type}: no payload to send`, empty.payload === null && empty.payloadHash === null)
  const broken = validate(type, change(sample(), 'documentNumber', ''), { today: TODAY })
  check(`${type}: invoice rules do not run on it`, broken.valid && broken.issues.length === 0, codes(broken))
}
check('an invoice is still postable', ok.postable === undefined && ok.payload !== null)

// 7. shape
const bad = validate('invoice', change(sample(), 'documentNumber', ''), { today: TODAY })
check('issues use the spec 03 shape', bad.issues.every(i => ['error', 'warning'].includes(i.severity) && i.code && i.message && 'field' in i))
check('errors are listed before warnings', (() => { const s = bad.issues.map(i => i.severity); return s.join() === [...s].sort((a, b) => (a === b ? 0 : a === 'error' ? -1 : 1)).join() })())

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)