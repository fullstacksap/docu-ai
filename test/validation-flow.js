'use strict'
/**
 * Demo validation inside the service: runs after extraction, can be re-run, and gates the submit.
 *   npm start      (in one terminal, with DOX_MODE=mock)
 *   node test/validation-flow.js
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
const J = { 'Content-Type': 'application/json' }
let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}
const api = async (method, url, body, headers = J) => {
  const res = await fetch(BASE + url, { method, headers, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + Math.random())
const doc = async ID => (await api('GET', `/Documents(${ID})`)).json
const waitFor = async (ID, test, ms = 15000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { const d = await doc(ID); if (test(d)) return d; await sleep(400) }
  return doc(ID)
}
const notes = async ID => (await api('GET', `/Notifications?$filter=documentID eq ${ID}&$orderby=createdAt`)).json.value || []
const field = async (ID, name) => (await api('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and name eq '${name}'`)).json.value[0]
const setField = async (ID, name, value) => api('PATCH', `/ExtractedFields(${(await field(ID, name)).ID})`, { value, reviewed: true })
const validate = (ID, target) => api('POST', `/Documents(${ID})/ReviewService.validate`, target ? { target } : {})
const submit = (ID, target) => api('POST', `/Documents(${ID})/ReviewService.submit`, { target })

;(async () => {
  const created = await api('POST', '/Documents', { fileName: 'validation-flow.pdf', mimeType: 'application/pdf', folder: 'Smoke' })
  const ID = created.json.ID
  await api('PUT', `/Documents(${ID})/content`, pdf(), { 'Content-Type': 'application/pdf' })

  // 1. automatic run after extraction
  const d1 = await waitFor(ID, d => d.validationStatus)
  check('validation ran by itself after extraction', d1.status === 'Extracted' && d1.validationStatus === 'Valid', `${d1.status} / ${d1.validationStatus}`)
  check('result stored: target Grow, hash, no issues, time', d1.validationTarget === 'Grow' && /^[0-9a-f]{64}$/.test(d1.payloadHash || '') && d1.validationIssues === '[]' && !!d1.validatedAt)
  check('a valid document adds no "validation failed" notification', (await notes(ID)).every(n => n.type !== 'ValidationFailed'))

  // 2. re-run against the other system: the sample PO has too little open amount there
  const r1 = await validate(ID, 'RISE')
  check('validate returns INVALID with the issue on the field', r1.status === 200 && r1.json.status === 'INVALID' && r1.json.errors.some(e => e.field === 'grossAmount' && e.code === 'po-amount'), `${r1.status} ${r1.json.status}`)
  check('the issue says it comes from the demo rules', r1.json.errors.find(e => e.code === 'po-amount')?.source === 'Demo rules')
  const d2 = await doc(ID)
  check('the document now shows Invalid for RISE', d2.validationStatus === 'Invalid' && d2.validationTarget === 'RISE', `${d2.validationStatus} ${d2.validationTarget}`)
  const stored = JSON.parse(d2.validationIssues || '[]')
  check('issues are stored as JSON on the document', stored.length === 1 && stored[0].field === 'grossAmount')
  const n2 = (await notes(ID)).filter(n => n.type === 'ValidationFailed')
  check('turning invalid -> exactly one notification', n2.length === 1, String(n2.length))
  check('the message has the document name and field labels, never values', /validation-flow\.pdf: validation failed/.test(n2[0]?.message) && /Gross Amount/.test(n2[0]?.message) && !/300|TS SUPPLY|4100000189/.test(n2[0]?.message), n2[0]?.message)
  await validate(ID, 'RISE')
  check('re-running while still invalid adds no second notification', (await notes(ID)).filter(n => n.type === 'ValidationFailed').length === 1)
  const back = await validate(ID, 'Grow')
  check('back on Grow it is VALID again', back.json.status === 'VALID' && (await doc(ID)).validationStatus === 'Valid')
  const asked = await validate(ID)
  check('no target given: the last one is kept', asked.json.status === 'VALID' && (await doc(ID)).validationTarget === 'Grow')
  const weird = await validate(ID, 'Nowhere')
  check('an unknown target is ignored, not stored', weird.status === 200 && (await doc(ID)).validationTarget === 'Grow', `status ${weird.status}`)

  // 3. an edit that SAP would reject: validate and submit both refuse
  await setField(ID, 'senderName', 'Nobody Trading Ltd')
  const v3 = await validate(ID, 'Grow')
  check('a wrong supplier is reported on senderName', v3.json.status === 'INVALID' && v3.json.errors.some(e => e.field === 'senderName' && e.code === 'vendor'))
  const bad = await submit(ID, 'Grow')
  check('submit refuses a document with errors', bad.status === 422 && /Cannot submit/.test(bad.json?.error?.message || ''), `${bad.status} ${bad.json?.error?.message || ''}`.slice(0, 140))
  const d3 = await doc(ID)
  check('the refused document is still not submitted', d3.status !== 'Submitted' && !d3.submittedRef, d3.status)

  // 4. fixed: the stored hash is the hash of what was sent
  await setField(ID, 'senderName', 'TS SUPPLY ENTERPRISE')
  const v4 = await validate(ID, 'Grow')
  check('fixed -> VALID', v4.json.status === 'VALID')
  const failedBefore = (await notes(ID)).filter(n => n.type === 'ValidationFailed').length   // RISE, then the wrong supplier: 2
  const ok = await submit(ID, 'Grow')
  const d4 = await doc(ID)
  check('submit succeeds once the problems are fixed', ok.status === 200 && d4.status === 'Submitted' && !!d4.submittedRef, `${ok.status} ${d4.status}`)
  check('the document keeps the hash that validate returned', d4.payloadHash === v4.json.payloadHash, d4.payloadHash?.slice(0, 12))
  check('turning invalid again after a pass gave a second notification, and submitting added none', failedBefore === 2 && (await notes(ID)).filter(n => n.type === 'ValidationFailed').length === 2, String(failedBefore))

  // 5. a submitted document cannot be validated again
  const late = await validate(ID, 'Grow')
  check('validate after submit is refused', late.status === 409, `status ${late.status}`)

  // 6. a value edited AFTER the last validation is caught at submit
  const c2 = await api('POST', '/Documents', { fileName: 'validation-late-edit.pdf', mimeType: 'application/pdf', folder: 'Smoke' })
  await api('PUT', `/Documents(${c2.json.ID})/content`, pdf(), { 'Content-Type': 'application/pdf' })
  await waitFor(c2.json.ID, d => d.validationStatus === 'Valid')
  await setField(c2.json.ID, 'currencyCode', 'XXX')
  const stale = await doc(c2.json.ID)
  check('the stored result is still Valid after the edit (it is old)', stale.validationStatus === 'Valid')
  const caught = await submit(c2.json.ID, 'Grow')
  check('submit checks the saved fields again and refuses', caught.status === 422, `${caught.status}`)

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()
