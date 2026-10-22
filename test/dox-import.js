'use strict'
// Loads one saved DOX job (dox-export/<id>.json) into the local database. No DOX call.
// Usage: node test/dox-import.js dox-export/<jobId>.json [status]
const cds = require('@sap/cds')
const fs = require('fs')
const { toFieldRows } = require('../srv/lib/dox')

;(async () => {
  const [file, statusArg] = process.argv.slice(2)
  if (!file) { console.error('Usage: node test/dox-import.js dox-export/<jobId>.json [status]'); process.exit(1) }
  const job = JSON.parse(fs.readFileSync(file, 'utf8'))

  cds.model = cds.linked(await cds.load('*'))
  const find = suffix => Object.values(cds.model.definitions)
    .find(d => d.kind === 'entity' && d.name.endsWith(suffix) && !d.name.startsWith('ReviewService'))
  const Documents = find('.Documents')
  const Fields = find('.ExtractedFields')
  if (!Documents || !Fields) { console.error('Entities not found. Paste db/schema.cds and I will adjust.'); process.exit(1) }

  const docEls = Documents.elements
  console.log('Documents elements:', Object.keys(docEls).join(', '))
  if (docEls.status?.enum) console.log('status values:', Object.keys(docEls.status.enum).join(', '))

  // the link from ExtractedFields back to Documents
  const link = Object.values(Fields.elements).find(e => e.isAssociation && e.target && e.target.endsWith('.Documents'))
  if (!link) { console.error('No association to Documents in ExtractedFields. Paste db/schema.cds.'); process.exit(1) }
  const fk = `${link.name}_ID`

  const doc = { ID: cds.utils.uuid() }
  const set = (k, v) => { if (docEls[k]) doc[k] = v }
  set('fileName', job.fileName)
  set('mimeType', 'application/pdf')
  set('extractAttempts', 1)
  set('status', statusArg || 'Extracted')
set('doxJobId', job.id)
set('schemaName', 'SAP_invoice_schema')
set('pageCount', job.extraction?.pageCount ?? null)
const hf = n => (job.extraction?.headerFields || []).find(f => f.name === n)?.value ?? null
set('supplierName', hf('senderName'))
set('purchaseOrderNumber', hf('purchaseOrderNumber'))
  if (docEls.status?.enum && !(doc.status in docEls.status.enum)) {
    console.error(`Status "${doc.status}" is not valid. Run again with one of the values above.`); process.exit(1)
  }

  const rows = toFieldRows(job).map(r => ({ ID: cds.utils.uuid(), [fk]: doc.ID, ...r }))
  const db = await cds.connect.to('db')
  await db.run(INSERT.into(Documents).entries(doc))
  await db.run(INSERT.into(Fields).entries(rows))
  console.log(`Imported ${job.fileName}: 1 document, ${rows.length} field rows`)
  process.exit(0)
})().catch(e => { console.error(e.message); process.exit(1) })