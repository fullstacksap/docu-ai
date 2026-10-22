'use strict'
/**
 * The Schemas table and its seed, on an in-memory SQLite (no server, no DOX, no network):
 *   node test/schemas.js        (needs @sap/cds and @cap-js/sqlite, already dependencies of the app)
 * Also proves db/schema.cds compiles with the new Documents columns and the Needs type status.
 */
const path = require('path')
process.chdir(path.join(__dirname, '..'))
const cds = require('@sap/cds')
const { seedSchemas, toRow } = require('../srv/lib/schemas')

let failures = 0
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  -> ' + x : ''}`); if (!ok) failures++ }

;(async () => {
  const csn = await cds.load('db/schema.cds')
  const model = cds.linked(csn)
  const db = await cds.connect.to('db', { kind: 'sqlite', credentials: { url: ':memory:' } })
  const { Schemas, Documents } = model.entities('docx') // before deploy, which changes the model object
  await cds.deploy(model).to(db)

  const docCols = Object.keys(Documents.elements)
  check('Documents has the classification columns', ['suggestedType', 'classifyConfidence', 'classifyMethod'].every(c => docCols.includes(c)))
  const statuses = Object.values(Documents.elements.status.enum || {}).map(v => v.val ?? v)
  check('status enum has "Needs type"', statuses.includes('Needs type') || Object.keys(Documents.elements.status.enum || {}).includes('NeedsType'), JSON.stringify(Object.keys(Documents.elements.status.enum || {})))

  check('seeds the 3 SAP schemas', (await seedSchemas(db, Schemas)) === 3)
  let rows = await db.run(SELECT.from(Schemas).orderBy('name'))
  check('3 rows stored', rows.length === 3, rows.map(r => r.name).join(', '))
  const by = Object.fromEntries(rows.map(r => [r.documentType, r]))
  check('all flagged as SAP and active', rows.every(r => r.isSAP === true && r.active === true))
  check('invoice 40 header / 7 line fields', by.invoice?.fieldCount === 40 && by.invoice?.lineFieldCount === 7, `${by.invoice?.fieldCount}/${by.invoice?.lineFieldCount}`)
  check('purchaseOrder 40 header / 12 line fields', by.purchaseOrder?.fieldCount === 40 && by.purchaseOrder?.lineFieldCount === 12, `${by.purchaseOrder?.fieldCount}/${by.purchaseOrder?.lineFieldCount}`)
  check('paymentAdvice 7 header / 5 line fields', by.paymentAdvice?.fieldCount === 7 && by.paymentAdvice?.lineFieldCount === 5, `${by.paymentAdvice?.fieldCount}/${by.paymentAdvice?.lineFieldCount}`)
  const f = JSON.parse(by.invoice.fieldsJson)
  check('fieldsJson is readable and keeps the types', f.headerFields.some(x => x.name === 'grossAmount' && x.formattingType === 'number') && f.lineItemFields.length === 7)

  await seedSchemas(db, Schemas)
  check('running the seed again adds no duplicates', (await db.run(SELECT.from(Schemas))).length === 3)

  await db.run(UPSERT.into(Schemas).entries([toRow({ name: 'homecrew_invoice_schema', version: '1', documentType: 'invoice', predefined: false, state: 'active', headerFields: [], lineItemFields: [] })]))
  const custom = await db.run(SELECT.one.from(Schemas).where({ name: 'homecrew_invoice_schema' }))
  check('a non-predefined schema is flagged custom (isSAP = false)', custom?.isSAP === false)
  await seedSchemas(db, Schemas)
  check('re-seeding leaves the custom row alone', (await db.run(SELECT.one.from(Schemas).where({ name: 'homecrew_invoice_schema' })))?.isSAP === false && (await db.run(SELECT.from(Schemas))).length === 4)

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })