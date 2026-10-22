'use strict'
/**
 * Labels per document type (srv/lib/dox.js toFieldRows). No server needed:  node test/dox-labels.js
 */
const dox = require('../srv/lib/dox')

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}
const fld = (name, extra = {}) => ({ name, category: 'x', value: 'v', type: 'string', confidence: 0.9, page: 1, ...extra })
const job = (documentType, headerFields, lineItems = []) => ({ documentType, extraction: { headerFields, lineItems } })
const label = (rows, name) => (rows.find(r => r.name === name) || {}).label

const inv = dox.toFieldRows(job('invoice', [fld('senderName'), fld('documentNumber'), fld('senderBankAccount')]))
check('invoice: senderName is the supplier', label(inv, 'senderName') === 'Supplier Name', label(inv, 'senderName'))
check('invoice: documentNumber is the invoice number', label(inv, 'documentNumber') === 'Invoice Number')
check('invoice: senderBankAccount has its own label', label(inv, 'senderBankAccount') === 'Remit-to Bank Account')

const po = dox.toFieldRows(job('purchaseOrder', [fld('senderName'), fld('documentNumber'), fld('shipToCity'), fld('deliveryDate')],
  [[fld('itemNumber'), fld('supplierMaterialNumber'), fld('unitPrice')]]))
check('purchase order: senderName is the buyer', label(po, 'senderName') === 'Buyer Name', label(po, 'senderName'))
check('purchase order: documentNumber is the PO number', label(po, 'documentNumber') === 'PO Number')
check('purchase order: ship-to and delivery date labelled', label(po, 'shipToCity') === 'Ship-to City' && label(po, 'deliveryDate') === 'Delivery Date')
check('purchase order: line fields labelled', label(po, 'itemNumber') === 'Item Number' && label(po, 'supplierMaterialNumber') === 'Supplier Material Number')
check('purchase order: unlisted name is humanized', label(po, 'unitPrice') === 'Unit Price', label(po, 'unitPrice'))

const explicit = dox.toFieldRows(job('invoice', [fld('senderName')]), 'purchaseOrder')
check('an explicit docType wins over the job documentType', label(explicit, 'senderName') === 'Buyer Name')
const none = dox.toFieldRows(job(undefined, [fld('senderName')]))
check('no document type uses the invoice labels', label(none, 'senderName') === 'Supplier Name')
const unknown = dox.toFieldRows(job('custom', [fld('senderName')]))
check('a type without its own labels uses the invoice labels', label(unknown, 'senderName') === 'Supplier Name')
const pa = dox.toFieldRows(job('paymentAdvice', [fld('senderName'), fld('documentNumber'), fld('grossAmount')],
  [[fld('documentNumber'), fld('discountAmount'), fld('deductionAmount')]]))
const paLine = pa.find(r => r.lineNo === 1 && r.name === 'documentNumber')
check('payment advice: senderName is the payer', label(pa, 'senderName') === 'Payer Name', label(pa, 'senderName'))
check('payment advice: header documentNumber is the advice number', pa.find(r => r.lineNo === 0 && r.name === 'documentNumber').label === 'Payment Advice Number')
check('payment advice: a line documentNumber refers to the paid document', paLine.label === 'Referenced Document', paLine.label)
check('payment advice: discount and deduction labelled', label(pa, 'discountAmount') === 'Discount Amount' && label(pa, 'deductionAmount') === 'Deduction Amount')
const poLine = dox.toFieldRows(job('purchaseOrder', [], [[fld('documentDate')]]))
check('purchase order lines keep the type labels', label(poLine, 'documentDate') === 'PO Date')
const own = dox.toFieldRows(job('purchaseOrder', [fld('senderName', { label: 'Issuer' })]))
check('a label supplied by DOX is kept', label(own, 'senderName') === 'Issuer')
check('rows keep the technical name and line numbers', po.every(r => r.name) && po.find(r => r.name === 'itemNumber').lineNo === 1 && po[0].lineNo === 0)

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)