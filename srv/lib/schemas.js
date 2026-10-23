'use strict'
/**
 * The local copy of the DOX schemas (docx.Schemas).
 *   seedSchemas(db, Schemas)  loads the three SAP schema files in srv/lib/schemas/ (invoice, purchaseOrder,
 *                             paymentAdvice). Safe to run at every start: rows are matched on name + version.
 *   rowsFromDox(list)         schemas read from DOX (full JSON each) -> Schemas rows; skips entries without name/version.
 *   syncSchemas(db, Schemas, dox)  read-only copy of the DOX schema list into the table (upsert, never deletes).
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

function rowsFromDox (list) {
  const seen = new Set()
  const rows = []
  for (const json of Array.isArray(list) ? list : []) {
    if (!json || !json.name || json.version == null) continue
    const row = toRow(json)
    const key = row.name + '@' + row.version
    if (seen.has(key)) continue
    seen.add(key)
    rows.push(row)
  }
  return rows
}

/**
 * Reads the schema list from DOX (no extraction attempt is used) and upserts it. SAP schemas stay isSAP = true
 * (DOX marks them predefined); everything else is stored with isSAP = false, so resolveSchema never picks it.
 * Rows are never deleted or deactivated here; a schema DOX no longer lists simply keeps its old syncedAt.
 */
async function syncSchemas (db, Schemas, dox) {
  const list = await dox.listSchemas()
  if (list === null) return { fetched: 0, upserted: 0, custom: 0, note: 'DOX is in mock mode: nothing to sync' }
  const rows = rowsFromDox(list)
  if (rows.length) await db.run(UPSERT.into(Schemas).entries(rows))
  return { fetched: list.length, upserted: rows.length, custom: rows.filter(r => !r.isSAP).length, note: '' }
}

module.exports = { seedSchemas, syncSchemas, rowsFromDox, toRow, readSeedFiles }
