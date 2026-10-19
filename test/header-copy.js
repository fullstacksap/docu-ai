'use strict'
/**
 * Supplier and PO number are copied onto Documents (so search and Ask AI can filter on a column).
 *   npm start      (in one terminal, with DOX_MODE=mock)
 *   node test/header-copy.js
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
const waitFor = async (ID, wanted, ms = 15000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await api('GET', `/Documents(${ID})`)
    if (wanted.includes(r.json.status)) return r.json
    await sleep(500)
  }
  return (await api('GET', `/Documents(${ID})`)).json
}
const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + Math.random())

;(async () => {
  const created = await api('POST', '/Documents', { fileName: 'header-copy.pdf', mimeType: 'application/pdf', folder: 'Smoke' })
  const ID = created.json.ID
  await api('PUT', `/Documents(${ID})/content`, pdf(), { 'Content-Type': 'application/pdf' })
  const doc = await waitFor(ID, ['Extracted', 'Failed'])
  check('extracted', doc.status === 'Extracted', doc.status)
  check('supplier copied onto the document', doc.supplierName === 'TS SUPPLY ENTERPRISE', doc.supplierName)
  check('PO number copied onto the document', doc.purchaseOrderNumber === '4100000189', doc.purchaseOrderNumber)

  const hit = await api('GET', `/Documents?$filter=supplierName eq 'TS SUPPLY ENTERPRISE' and ID eq ${ID}`)
  check('$filter on supplierName finds it', hit.json.value?.length === 1, `status ${hit.status}`)
  const hit2 = await api('GET', `/Documents?$filter=contains(purchaseOrderNumber,'41000') and ID eq ${ID}`)
  check('$filter with contains() on the PO number works', hit2.json.value?.length === 1, `status ${hit2.status}`)

  // a corrected supplier must reach the column, or search would show the old name
  const f = (await api('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and name eq 'senderName'`)).json.value[0]
  await api('PATCH', `/ExtractedFields(${f.ID})`, { value: 'Orion Aviation Supplies Sdn Bhd', reviewed: true })
  const after = (await api('GET', `/Documents(${ID})`)).json
  check('a corrected supplier updates the column', after.supplierName === 'Orion Aviation Supplies Sdn Bhd', after.supplierName)
  const g = (await api('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and name eq 'purchaseOrderNumber'`)).json.value[0]
  await api('PATCH', `/ExtractedFields(${g.ID})`, { value: '', reviewed: true })
  const cleared = (await api('GET', `/Documents(${ID})`)).json
  check('an emptied PO number clears the column', cleared.purchaseOrderNumber === null, String(cleared.purchaseOrderNumber))

  const before = (await api('GET', `/Documents(${ID})`)).json
  const ro = await api('PATCH', `/Documents(${ID})`, { supplierName: 'hacked', payloadHash: 'x', validationStatus: 'Valid' })
  const still = (await api('GET', `/Documents(${ID})`)).json
  check('the copied and validation columns cannot be set through the service',
    still.supplierName === before.supplierName && still.payloadHash === before.payloadHash && still.validationStatus === before.validationStatus, `status ${ro.status}`)

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()
