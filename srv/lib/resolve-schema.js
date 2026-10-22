'use strict'
/**
 * resolveSchema(docType) -> { schemaName, schemaVersion }
 * The SAP schema for the type, unless the deployment overrides it:
 *   DOX_SCHEMA_INVOICE / DOX_SCHEMA_PURCHASEORDER / DOX_SCHEMA_PAYMENTADVICE / DOX_SCHEMA_CUSTOM
 *   DOX_SCHEMA_<TYPE>_VERSION (optional; left out so DOX uses the active version)
 * A missing or unknown type is treated as an invoice, on purpose.
 */
const SAP_DEFAULT = {
  invoice: 'SAP_invoice_schema',
  purchaseOrder: 'SAP_purchaseOrder_schema',
  paymentAdvice: 'SAP_paymentAdvice_schema',
  custom: 'SAP_OCROnly_schema'
}

function resolveSchema (docType) {
  const type = Object.prototype.hasOwnProperty.call(SAP_DEFAULT, docType) ? docType : 'invoice'
  const key = 'DOX_SCHEMA_' + type.toUpperCase()
  return { schemaName: process.env[key] || SAP_DEFAULT[type], schemaVersion: process.env[key + '_VERSION'] || undefined }
}

module.exports = { resolveSchema, SAP_DEFAULT }
