'use strict'
/** Plain node, no server: resolveSchemaFromTable. Run: node test/resolve-table.js */
const { resolveSchema, resolveSchemaFromTable } = require('../srv/lib/resolve-schema')
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
;(async () => {
  for (const k of Object.keys(process.env)) if (k.startsWith('DOX_SCHEMA_')) delete process.env[k]
  const row = n => [{ name: n, version: '1', documentType: 'invoice' }]

  check('table row is used', (await resolveSchemaFromTable('invoice', async () => row('SAP_invoice_schema_v2'))).schemaName === 'SAP_invoice_schema_v2')
  check('no rows -> hardcoded default', (await resolveSchemaFromTable('purchaseOrder', async () => [])).schemaName === 'SAP_purchaseOrder_schema')
  check('two different names -> hardcoded default', (await resolveSchemaFromTable('invoice', async () => [...row('A'), ...row('B')])).schemaName === 'SAP_invoice_schema')
  check('same name twice (two versions) -> that name', (await resolveSchemaFromTable('invoice', async () => [...row('SAP_invoice_schema'), ...row('SAP_invoice_schema')])).schemaName === 'SAP_invoice_schema')
  check('failing query -> hardcoded default', (await resolveSchemaFromTable('invoice', async () => { throw new Error('no such table') })).schemaName === 'SAP_invoice_schema')
  check('unknown type is an invoice', (await resolveSchemaFromTable('nonsense', async t => (t === 'invoice' ? row('X') : []))).schemaName === 'X')
  process.env.DOX_SCHEMA_INVOICE = 'MY_CUSTOM'
  process.env.DOX_SCHEMA_INVOICE_VERSION = '3'
  const o = await resolveSchemaFromTable('invoice', async () => row('FROM_TABLE'))
  check('env override beats the table, version kept', o.schemaName === 'MY_CUSTOM' && o.schemaVersion === '3', JSON.stringify(o))
  check('resolveSchema itself is unchanged', resolveSchema('invoice').schemaName === 'MY_CUSTOM')
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()
