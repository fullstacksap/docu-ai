'use strict'
/**
 * Through the service. Start two servers, one per mode (DOX_MODE=mock):
 *   CLASSIFY_ENABLED=1 CLASSIFY_MODULE=test/fake-classify.js npm start   then  node test/classify-flow.js on
 *   npm start (flag unset)                                               then  node test/classify-flow.js off
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
const mode = process.argv[2] || 'on'
const J = { 'Content-Type': 'application/json' }
let failures = 0
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  -> ' + x : ''}`); if (!ok) failures++ }
const api = async (method, url, body, headers = J) => {
  const res = await fetch(BASE + url, { method, headers, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) })
  const t = await res.text(); let json; try { json = JSON.parse(t) } catch { json = t }
  return { status: res.status, json }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const pdf = marker => Buffer.from(`%PDF-1.4\n${marker}\n%%EOF\n` + Math.random())
async function run (name, marker) {
  const { json } = await api('POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Smoke' })
  await api('PUT', `/Documents(${json.ID})/content`, pdf(marker), { 'Content-Type': 'application/pdf' })
  const end = Date.now() + 15000
  while (Date.now() < end) {
    const d = (await api('GET', `/Documents(${json.ID})`)).json
    if (['Extracted', 'Needs type', 'Failed', 'Duplicate'].includes(d.status)) return d
    await sleep(500)
  }
  return (await api('GET', `/Documents(${json.ID})`)).json
}

;(async () => {
  if (mode === 'off') {
    const d = await run('off-po.pdf', 'MARK_PO') // the marker must be ignored while the flag is off
    check('flag off: extracted as invoice, classifier ignored', d.status === 'Extracted' && d.docType === 'invoice' && d.suggestedType == null, `${d.status} ${d.docType} ${d.suggestedType}`)
    check('flag off: schema is the invoice schema', d.schemaName === 'SAP_invoice_schema', d.schemaName)
  } else {
    let d = await run('on-po.pdf', 'MARK_PO')
    check('purchase order extracted with the PO type', d.status === 'Extracted' && d.docType === 'purchaseOrder' && d.suggestedType === 'purchaseOrder', `${d.status} ${d.docType}`)
    check('classification saved', Number(d.classifyConfidence) === 0.95 && d.classifyMethod === 'rules', `${d.classifyConfidence} ${d.classifyMethod}`)
    check('PO schema requested (only visible with fake-dox, mock echoes the sample)', !!d.schemaName, d.schemaName)
    d = await run('on-advice.pdf', 'MARK_ADVICE')
    check('0.8 is accepted (inclusive)', d.status === 'Extracted' && d.docType === 'paymentAdvice', `${d.status} ${d.docType}`)
    d = await run('on-unsure.pdf', 'MARK_UNSURE')
    check('0.79 -> Needs type, no DOX job', d.status === 'Needs type' && !d.doxJobId, `${d.status} ${d.doxJobId}`)
    check('suggestion kept for the UI', d.suggestedType === 'invoice' && Number(d.classifyConfidence) === 0.79 && d.classifyMethod === 'llm')
    d = await run('on-scan.pdf', 'MARK_SCAN')
    check('no text layer -> Needs type', d.status === 'Needs type' && d.classifyMethod === 'none' && !d.doxJobId, `${d.status} ${d.classifyMethod}`)
    d = await run('on-plain.pdf', 'plain')
    check('invoice 0.9 extracted as invoice', d.status === 'Extracted' && d.docType === 'invoice', `${d.status} ${d.docType}`)
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()