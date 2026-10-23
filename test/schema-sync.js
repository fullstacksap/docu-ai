'use strict'
/** Plain node, no server and no DOX: rowsFromDox. Run: node test/schema-sync.js */
const fs = require('fs'); const path = require('path')
const { rowsFromDox } = require('../srv/lib/schemas')
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
const dir = path.join(__dirname, '../srv/lib/schemas')
const sap = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
const custom = { name: 'My_custom', version: '2', id: 'x', documentType: 'invoice', predefined: false, state: 'inactive', headerFields: [{ name: 'a', formattingType: 'string' }], lineItemFields: [] }

const rows = rowsFromDox([...sap, custom, sap[0], { name: 'no_version' }, null])
check('SAP schemas stay SAP', rows.filter(r => r.isSAP).length === sap.length, String(rows.filter(r => r.isSAP).length))
check('the custom one is isSAP=false, inactive, 1 header field', rows.some(r => r.name === 'My_custom' && !r.isSAP && !r.active && r.fieldCount === 1))
check('duplicates and entries without version are dropped', rows.length === sap.length + 1, String(rows.length))
check('not an array -> no rows', rowsFromDox(undefined).length === 0 && rowsFromDox({}).length === 0)
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
