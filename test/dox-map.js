'use strict'
/**
 * Unit test for app/ui5/webapp/model/doxMap.js. No server needed:  node test/dox-map.js
 * doxMap is a UI5 module, so a tiny sap.ui.define stub loads it in plain node.
 */
const fs = require('fs'), path = require('path')
let mod
global.sap = { ui: { define: (deps, fn) => { mod = fn() } } }
eval(fs.readFileSync(path.join(__dirname, '../app/ui5/webapp/model/doxMap.js'), 'utf8'))

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}
const cell = (name, rawValue) => ({ name, rawValue, value: rawValue, confidence: 0.9, page: 1 })
const job = lineItems => ({ extraction: { headerFields: [], lineItems } })

// 1. blank page: one row, every cell empty -> no phantom line
check('all-empty row is skipped',
  mod.map(job([[cell('description', ''), cell('quantity', ''), cell('netAmount', '')]])).lineItems.length === 0)
check('whitespace-only row is skipped',
  mod.map(job([[cell('description', '  '), cell('quantity', ' ')]])).lineItems.length === 0)

// 2. a real zero must survive
const zero = mod.map(job([[cell('description', ''), cell('quantity', '0'), cell('netAmount', '0.00')]])).lineItems
check('a row holding 0 is kept', zero.length === 1 && zero[0].qty === '0')

// 3. numbering follows kept rows, not original positions
const mixed = mod.map(job([[cell('description', '')], [cell('description', 'Bolt')], [cell('description', 'Nut')]])).lineItems
check('line numbers are 1..n over kept rows', mixed.length === 2 && mixed[0].no === 1 && mixed[1].no === 2)

// 4. new line fields, trailing comma stripped
const l = mod.map(job([[cell('description', 'Bolt'), cell('materialNumber', 'MAT-1'),
  cell('unitOfMeasure', 'EA'), cell('purchaseOrderNumber', '4500000175,')]])).lineItems[0]
check('materialNumber mapped', l.materialNumber === 'MAT-1', l.materialNumber)
check('unitOfMeasure mapped', l.unit === 'EA', l.unit)
check('line PO trailing comma stripped', l.poNumber === '4500000175', l.poNumber)
const none = mod.map(job([[cell('description', 'Bolt')]])).lineItems[0]
check('missing new fields become empty strings', none.materialNumber === '' && none.unit === '' && none.poNumber === '')

// 5. bank account field
const f = mod.map({ extraction: { headerFields: [cell('senderBankAccount', '123'), cell('senderBankName', 'X')], lineItems: [] } }).fields
check('senderBankAccount lands in Payment', f[0].group === 'Payment' && f[0].label === 'Remit-to bank account')
check('old senderBankName is no longer special', f[1].group === 'Other')

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)