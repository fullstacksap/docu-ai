'use strict'
/** Header columns per document type. No server needed:  node test/header-map.js */
const { headerColumns, copiedNames } = require('../srv/lib/header-map')

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}
const rows = [
  { name: 'senderName', value: 'ACME SDN BHD' },
  { name: 'purchaseOrderNumber', value: '4500000175' },
  { name: 'documentNumber', value: 'DOC-1' }
]

const inv = headerColumns('invoice', rows)
check('invoice: supplier is senderName', inv.supplierName === 'ACME SDN BHD', inv.supplierName)
check('invoice: PO number is purchaseOrderNumber', inv.purchaseOrderNumber === '4500000175', inv.purchaseOrderNumber)

const po = headerColumns('purchaseOrder', rows)
check('purchase order: the buyer is NOT copied as supplier', po.supplierName === null, String(po.supplierName))
check('purchase order: PO number is documentNumber', po.purchaseOrderNumber === 'DOC-1', po.purchaseOrderNumber)

const noType = headerColumns(undefined, rows)
check('no type behaves as invoice', noType.supplierName === 'ACME SDN BHD' && noType.purchaseOrderNumber === '4500000175')
const other = headerColumns('custom', rows)
check('a type without rules behaves as invoice', other.supplierName === 'ACME SDN BHD')
const pa = headerColumns('paymentAdvice', rows)
check('payment advice: the payer is not copied as supplier and no PO number', pa.supplierName === null && pa.purchaseOrderNumber === null)

const blank = headerColumns('invoice', [{ name: 'senderName', value: '' }, { name: 'purchaseOrderNumber', value: null }])
check('empty values clear the columns', blank.supplierName === null && blank.purchaseOrderNumber === null)
check('no rows gives empty columns', JSON.stringify(headerColumns('invoice', [])) === '{"supplierName":null,"purchaseOrderNumber":null}')
check('copiedNames covers both types', ['senderName', 'purchaseOrderNumber', 'documentNumber'].every(n => copiedNames().includes(n)), copiedNames().join(','))

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)