'use strict'
/**
 * The local copy of the DOX schemas (docx.Schemas).
 *   seedSchemas(db, Schemas)  loads the three SAP schema files in srv/lib/schemas/ (invoice, purchaseOrder,
 *                             paymentAdvice). Safe to run at every start: rows are matched on name + version.
 *   toRow(json)               one DOX schema JSON -> one Schemas row. predefined = SAP schema; anything else is custom.
 */
const fs = require('fs')
const path = require('path')

const DIR = path.join(__dirname, 'schemas')
const slim = fields => (fields || []).map(f => ({ name: f.name, formattingType: f.formattingType || 'string' }))

function toRow (json) {
  return {
    name: json.name,
    version: String(json.version),
    schemaId: json.id || null,
    documentType: json.documentType || 'custom',
    isSAP: json.predefined === true,
    active: json.state ? json.state === 'active' : true,
    fieldCount: (json.headerFields || []).length,
    lineFieldCount: (json.lineItemFields || []).length,
    fieldsJson: JSON.stringify({ headerFields: slim(json.headerFields), lineItemFields: slim(json.lineItemFields) }),
    syncedAt: new Date().toISOString()
  }
}

const readSeedFiles = (dir = DIR) =>
  fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))

async function seedSchemas (db, Schemas, dir) {
  const rows = readSeedFiles(dir).map(toRow)
  await db.run(UPSERT.into(Schemas).entries(rows))
  return rows.length
}

module.exports = { seedSchemas, toRow, readSeedFiles }
