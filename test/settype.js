'use strict'
/**
 * setType through the service (mock DOX). Start the server with:
 *   CLASSIFY_ENABLED=1 CLASSIFY_MODULE=test/fake-classify.js npm start      then  node test/settype.js
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
const J = { 'Content-Type': 'application/json' }
let failures = 0
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  -> ' + x : ''}`); if (!ok) failures++ }
const api = async (method, url, body, headers = J) => {
  const res = await fetch(BASE + url, { method, headers, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) })
  const t = await res.text(); let json; try { json = JSON.parse(t) } catch { json = t }
  return { status: res.status, json }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const pdf = m => Buffer.from(`%PDF-1.4\n${m}\n%%EOF\n` + Math.random())
const get = async ID => (await api('GET', `/Documents(${ID})`)).json
async function upload (name, buf) {
  const { json } = await api('POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Smoke' })
  await api('PUT', `/Documents(${json.ID})/content`, buf, { 'Content-Type': 'application/pdf' })
  return json.ID
}
async function wait (ID, ok = ['Extracted', 'Needs type', 'Failed', 'Duplicate']) {
  const end = Date.now() + 15000
  while (Date.now() < end) { const d = await get(ID); if (ok.includes(d.status)) return d; await sleep(500) }
  return get(ID)
}
const setType = (ID, docType) => api('POST', `/Documents(${ID})/ReviewService.setType`, { docType })

;(async () => {
  const ID = await upload('st-unsure.pdf', pdf('MARK_UNSURE'))
  let d = await wait(ID)
  check('starts as Needs type, no DOX job', d.status === 'Needs type' && !d.doxJobId, d.status)

  let r = await setType(ID, 'salesOrder')
  check('unknown type rejected (400)', r.status === 400, String(r.status))
  check('document untouched after the rejection', (await get(ID)).status === 'Needs type')

  r = await setType(ID, 'purchaseOrder')
  d = await get(ID)
  check('setType purchaseOrder -> Extracted with that type', d.status === 'Extracted' && d.docType === 'purchaseOrder' && !!d.doxJobId, `${r.status} ${d.status} ${d.docType}`)
  check('classifier suggestion is kept', d.suggestedType === 'invoice')
  check('fields exist', Number(d.fieldCount || 0) > 0, `fieldCount=${d.fieldCount}`)

  r = await setType(ID, 'invoice')
  d = await get(ID)
  check('switch back to invoice re-extracts', d.status === 'Extracted' && d.docType === 'invoice' && Number(d.fieldCount || 0) > 0, `${d.status} ${d.docType}`)

  const same = pdf('MARK_PO')
  await wait(await upload('st-orig.pdf', same))
  const dupID = await upload('st-copy.pdf', same)
  await wait(dupID, ['Duplicate'])
  r = await setType(dupID, 'invoice')
  check('Duplicate cannot be given a type (409)', r.status === 409, String(r.status))

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()