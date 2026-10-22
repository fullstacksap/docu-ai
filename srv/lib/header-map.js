'use strict'
/**
 * Which extracted header fields are copied onto Documents columns (supplierName, purchaseOrderNumber),
 * per document type. The same DOX field means different things on different documents:
 *   invoice        senderName = the supplier, purchaseOrderNumber = the PO it refers to
 *   paymentAdvice  nothing is copied (senderName is the payer)
 *   purchaseOrder  documentNumber = the PO number itself; senderName is the buyer, so it is NOT copied to
 *                  supplierName (the PO schema has no supplier name field, so that column stays empty)
 * An unknown or missing type behaves as an invoice, which is what the app did before types existed.
 */
const COPIED_BY_TYPE = {
  invoice: { senderName: 'supplierName', purchaseOrderNumber: 'purchaseOrderNumber' },
  purchaseOrder: { documentNumber: 'purchaseOrderNumber' },
  // the sender is the payer, not a supplier, and there is no PO number: nothing is copied
  paymentAdvice: {}
}

const rulesFor = docType => (docType in COPIED_BY_TYPE ? COPIED_BY_TYPE[docType] : COPIED_BY_TYPE.invoice)

/** Every header field name that can be copied for some type (used to decide whether an edit needs a sync). */
const copiedNames = () => [...new Set(Object.values(COPIED_BY_TYPE).flatMap(r => Object.keys(r)))]

/** rows: [{ name, value }] header fields of one document -> the Documents columns to set. */
function headerColumns (docType, rows) {
  const rules = rulesFor(docType)
  const set = { supplierName: null, purchaseOrderNumber: null }
  for (const r of rows || []) if (rules[r.name]) set[rules[r.name]] = r.value || null
  return set
}

module.exports = { headerColumns, copiedNames }