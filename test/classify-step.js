'use strict'
/** Plain node, no server:  node test/classify-step.js */
const { classifyDocument } = require('../srv/lib/classify-step')
const { resolveSchema } = require('../srv/lib/resolve-schema')
let failures = 0
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  -> ' + x : ''}`); if (!ok) failures++ }
const fake = r => ({ classify: async () => r })
const buf = Buffer.from('x')

;(async () => {
  delete process.env.CLASSIFY_ENABLED
  let called = false
  let c = await classifyDocument(buf, fake({ docType: 'invoice', confidence: 0.95, method: 'rules' }))
  check('no flag: classification is on by default', c.ran && !c.needsType && c.docType === 'invoice')

  process.env.CLASSIFY_ENABLED = '0'
  c = await classifyDocument(buf, { classify: async () => { called = true; return {} } })
  check('flag off: classifier not called, treated as invoice', !called && !c.ran && !c.needsType && c.docType === 'invoice')

  process.env.CLASSIFY_ENABLED = '1'
  c = await classifyDocument(buf, fake({ docType: 'purchaseOrder', confidence: 0.95, method: 'rules' }))
  check('0.95 purchaseOrder accepted', c.ran && !c.needsType && c.docType === 'purchaseOrder' && c.classifyMethod === 'rules')
  c = await classifyDocument(buf, fake({ docType: 'paymentAdvice', confidence: 0.8, method: 'llm' }))
  check('0.8 is accepted (inclusive)', !c.needsType && c.docType === 'paymentAdvice')
  c = await classifyDocument(buf, fake({ docType: 'invoice', confidence: 0.79, method: 'llm' }))
  check('0.79 -> Needs type, suggestion kept', c.needsType && c.docType === null && c.suggestedType === 'invoice' && c.classifyConfidence === 0.79)
  c = await classifyDocument(buf, fake({ docType: null, suggestion: 'purchaseOrder', confidence: 0.792, method: 'rules' }))
  check('docType null + suggestion -> Needs type, suggestion stored', c.needsType && c.docType === null && c.suggestedType === 'purchaseOrder' && c.classifyConfidence === 0.792)
  c = await classifyDocument(buf, fake({ docType: null, suggestion: 'salesOrder', confidence: 0.5, method: 'rules' }))
  check('unsupported suggestion is dropped', c.needsType && c.suggestedType === null)
  c = await classifyDocument(buf, fake({ docType: null, suggestion: 'invoice', confidence: 0.99, method: 'rules' }))
  check('a suggestion alone never auto-accepts, even at high confidence', c.needsType && c.docType === null)
  c = await classifyDocument(buf, fake({ docType: null, confidence: 0, method: 'none', reason: 'no text layer' }))
  check('no text layer -> Needs type', c.needsType && c.suggestedType === null && c.classifyMethod === 'none')
  c = await classifyDocument(buf, fake({ docType: 'salesOrder', confidence: 0.99, method: 'rules' }))
  check('unsupported type -> Needs type', c.needsType && c.suggestedType === null)
  c = await classifyDocument(buf, { classify: async () => { throw new Error('boom') } })
  check('classifier error -> Needs type', c.needsType && /boom/.test(c.reason))
  c = await classifyDocument(buf, fake({ docType: 'invoice', confidence: 7, method: 'x' }))
  check('confidence clamped to 1, bad method -> none', c.classifyConfidence === 1 && c.classifyMethod === 'none')
  c = await classifyDocument(buf, fake(undefined))
  check('empty result -> Needs type', c.needsType)

  for (const k of Object.keys(process.env)) if (k.startsWith('DOX_SCHEMA_')) delete process.env[k]
  check('invoice default', resolveSchema('invoice').schemaName === 'SAP_invoice_schema')
  check('purchaseOrder default', resolveSchema('purchaseOrder').schemaName === 'SAP_purchaseOrder_schema')
  check('paymentAdvice default', resolveSchema('paymentAdvice').schemaName === 'SAP_paymentAdvice_schema')
  check('unknown or missing type -> invoice', resolveSchema('x').schemaName === 'SAP_invoice_schema' && resolveSchema().schemaName === 'SAP_invoice_schema' && resolveSchema('toString').schemaName === 'SAP_invoice_schema')
  check('no version by default', resolveSchema('invoice').schemaVersion === undefined)
  process.env.DOX_SCHEMA_INVOICE = 'My_invoice'; process.env.DOX_SCHEMA_INVOICE_VERSION = '2'
  check('env override with version', resolveSchema('invoice').schemaName === 'My_invoice' && resolveSchema('invoice').schemaVersion === '2')
  check('override is per type', resolveSchema('purchaseOrder').schemaName === 'SAP_purchaseOrder_schema')

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()