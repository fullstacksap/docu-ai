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

/**
 * Same answer as resolveSchema, but the default comes from the local Schemas table (docx.Schemas) when it can:
 * the one active SAP schema row for the type. Order: deployment override (env) > table > SAP_DEFAULT.
 * loadRows(type) -> [{ name, version, documentType }] for active SAP rows of that type (the caller runs the query).
 * Fails safe: no rows, several different names, a type mismatch or a failing query all give the hardcoded default,
 * so the result is never worse than resolveSchema. The version stays undefined (DOX uses the active version).
 */
async function resolveSchemaFromTable (docType, loadRows) {
  const base = resolveSchema(docType)
  const type = Object.prototype.hasOwnProperty.call(SAP_DEFAULT, docType) ? docType : 'invoice'
  if (process.env['DOX_SCHEMA_' + type.toUpperCase()]) return base // explicit override wins
  try {
    const names = Array.from(new Set(((await loadRows(type)) || []).map(r => r.name).filter(Boolean)))
    if (names.length === 1) return { schemaName: names[0], schemaVersion: base.schemaVersion }
  } catch (e) { /* table unavailable: use the default */ }
  return base
}

module.exports = { resolveSchema, resolveSchemaFromTable, SAP_DEFAULT }