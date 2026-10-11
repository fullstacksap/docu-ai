'use strict'
/**
 * End-to-end smoke test of the backend in mock mode.
 *   npm start      (in one terminal, with DOX_MODE=mock)
 *   npm test       (in another)
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/documents'
const J = { 'Content-Type': 'application/json' }

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + Math.random()
)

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

async function upload (fileName, pdf) {
  const draft = await api('POST', '/Documents', { fileName, mimeType: 'application/pdf' })
  const ID = draft.json.ID
  const put = await api('PUT', `/Documents(ID=${ID},IsActiveEntity=false)/content`, pdf, { 'Content-Type': 'application/pdf' })
  const act = await api('POST', `/Documents(ID=${ID},IsActiveEntity=false)/DocumentService.draftActivate`, {})
  return { ID, put: put.status, act: act.status }
}
async function waitFor (ID, wanted, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await api('GET', `/Documents(ID=${ID},IsActiveEntity=true)`)
    if (wanted.includes(r.json.status)) return r.json
    await sleep(500)
  }
  return (await api('GET', `/Documents(ID=${ID},IsActiveEntity=true)`)).json
}

;(async () => {
  console.log('Base:', BASE)

  // 1. upload + activate -> background extraction
  const a = await upload('invoice-A.pdf', MINIMAL_PDF)
  check('upload content (PUT)', [200, 204].includes(a.put), 'status ' + a.put)
  check('draft activate', [200, 201].includes(a.act), 'status ' + a.act)

  const doc = await waitFor(a.ID, ['Extracted', 'Failed', 'Duplicate'])
  check('status becomes Extracted', doc.status === 'Extracted', `${doc.status} ${doc.errorText || ''}`)
  check('file hash + size stored', !!doc.fileHash && doc.fileSize === MINIMAL_PDF.length)
  check('schema name stored', doc.schemaName === 'SAP_invoice_schema', doc.schemaName)

  // 2. fields
  const f = await api('GET', `/ExtractedFields?$filter=document_ID eq ${a.ID}&$top=100`)
  const rows = f.json.value || []
  const header = rows.filter(r => r.lineNo === 0)
  const lines = rows.filter(r => r.lineNo === 1)
  check('header fields stored', header.length === 17, String(header.length))
  check('line item fields stored', lines.length === 6, String(lines.length))
  const gross = rows.find(r => r.name === 'grossAmount')
  check('value mapped (grossAmount = 300)', gross?.value === '300', gross?.value)
  check('coordinates stored as fractions', gross && Number(gross.x) > 0 && Number(gross.x) < 1)
  const low = rows.find(r => r.name === 'taxName')
  check('low confidence flagged (critical = 1 or 2)', low && [1, 2].includes(low.confidenceCriticality), String(low?.confidenceCriticality))

  // 3. media download (what WebViewer will load)
  const media = await fetch(`${BASE}/Documents(ID=${a.ID},IsActiveEntity=true)/content`)
  const bytes = Buffer.from(await media.arrayBuffer())
  check('PDF downloadable for the viewer', media.status === 200 && bytes.equals(MINIMAL_PDF), `${media.status}, ${bytes.length} bytes`)

  // 4. submit
  const sub = await api('POST', `/Documents(ID=${a.ID},IsActiveEntity=true)/DocumentService.submit`, {})
  check('submit succeeds', sub.status === 200, JSON.stringify(sub.json).slice(0, 120))
  const after = await waitFor(a.ID, ['Submitted'], 3000)
  check('status Submitted + reference', after.status === 'Submitted' && /^MOCK-/.test(after.submittedRef || ''), after.submittedRef)
  const again = await api('POST', `/Documents(ID=${a.ID},IsActiveEntity=true)/DocumentService.submit`, {})
  check('second submit is idempotent (same ref)', again.status === 200 && again.json.submittedRef === after.submittedRef)
  const reExtract = await api('POST', `/Documents(ID=${a.ID},IsActiveEntity=true)/DocumentService.extract`, {})
  check('re-extract blocked after submit', reExtract.status === 409, 'status ' + reExtract.status)

  // 5. duplicate upload
  const b = await upload('invoice-A-again.pdf', MINIMAL_PDF)
  const dup = await waitFor(b.ID, ['Duplicate', 'Extracted', 'Failed'])
  check('same file uploaded twice -> Duplicate', dup.status === 'Duplicate', `${dup.status} ${dup.errorText || ''}`)

  // 6. submit validation (blank a required field in a new document)
  const c = await upload('invoice-C.pdf', Buffer.concat([MINIMAL_PDF, Buffer.from('different')]))
  const docC = await waitFor(c.ID, ['Extracted', 'Failed'])
  check('third distinct file extracted', docC.status === 'Extracted', docC.status)
  // edit through a draft, the way the Fiori app does it
  const edit = await api('POST', `/Documents(ID=${c.ID},IsActiveEntity=true)/DocumentService.draftEdit`, { PreserveChanges: true })
  check('draftEdit (open for editing)', [200, 201].includes(edit.status), 'status ' + edit.status)
  const fc = (await api('GET', `/Documents(ID=${c.ID},IsActiveEntity=false)/fields?$filter=name eq 'documentNumber'`)).json.value[0]
  const patch = await api('PATCH', `/ExtractedFields(ID=${fc.ID},IsActiveEntity=false)`, { value: '' })
  check('edit a field value in the draft', [200, 204].includes(patch.status), 'status ' + patch.status)
  const save = await api('POST', `/Documents(ID=${c.ID},IsActiveEntity=false)/DocumentService.draftActivate`, {})
  check('save the draft', [200, 201].includes(save.status), 'status ' + save.status)
  const reviewed = (await api('GET', `/Documents(ID=${c.ID},IsActiveEntity=true)`)).json
  check('saving an edited document marks it Reviewed', reviewed.status === 'Reviewed', reviewed.status)
  const kept = (await api('GET', `/ExtractedFields?$filter=document_ID eq ${c.ID} and name eq 'documentNumber'`)).json.value[0]
  check('original DOX value kept next to the correction', kept.extractedValue === 'TEST1' && (kept.value === '' || kept.value === null), `extracted=${kept.extractedValue} value=${kept.value}`)
  const bad = await api('POST', `/Documents(ID=${c.ID},IsActiveEntity=true)/DocumentService.submit`, {})
  check('submit blocked when a required field is empty', bad.status === 422, `${bad.status} ${bad.json?.error?.message || ''}`)

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
