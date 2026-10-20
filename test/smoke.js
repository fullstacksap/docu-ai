'use strict'
/**
 * End-to-end smoke test of the backend in mock mode.
 *   npm start      (in one terminal, with DOX_MODE=mock)
 *   npm test       (in another)
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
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

// same two calls the UI5 app makes: POST the document, then PUT the file (extraction starts after the PUT)
async function upload (fileName, pdf) {
  const created = await api('POST', '/Documents', { fileName, mimeType: 'application/pdf', folder: 'Smoke' })
  const ID = created.json.ID
  const put = await api('PUT', `/Documents(${ID})/content`, pdf, { 'Content-Type': 'application/pdf' })
  return { ID, post: created.status, put: put.status }
}
async function waitFor (ID, wanted, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await api('GET', `/Documents(${ID})`)
    if (wanted.includes(r.json.status)) return r.json
    await sleep(500)
  }
  return (await api('GET', `/Documents(${ID})`)).json
}

;(async () => {
  console.log('Base:', BASE)

  // 1. upload + activate -> background extraction
  const a = await upload('invoice-A.pdf', MINIMAL_PDF)
  check('upload content (PUT)', [200, 204].includes(a.put), 'status ' + a.put)
  check('create document (POST)', a.post === 201, 'status ' + a.post)

  const doc = await waitFor(a.ID, ['Extracted', 'Failed', 'Duplicate'])
  check('status becomes Extracted', doc.status === 'Extracted', `${doc.status} ${doc.errorText || ''}`)
  check('file hash + size stored', !!doc.fileHash && doc.fileSize === MINIMAL_PDF.length)
  check('schema name stored', doc.schemaName === 'SAP_invoice_schema', doc.schemaName)
  check('folder stored', doc.folder === 'Smoke', doc.folder)
  check('counts for the stage bar (17 header fields, some flagged, not submitted)',
    Number(doc.fieldCount) === 17 && Number(doc.flaggedCount) > 0 && doc.submitted === false,
    `fieldCount=${doc.fieldCount} flaggedCount=${doc.flaggedCount} submitted=${doc.submitted}`)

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
  check('low confidence field has confidence < 0.85', low && Number(low.confidence) < 0.85, String(low?.confidence))

  // 3. media download (what WebViewer will load)
  const media = await fetch(`${BASE}/Documents(${a.ID})/content`)
  const bytes = Buffer.from(await media.arrayBuffer())
  check('PDF downloadable for the viewer', media.status === 200 && bytes.equals(MINIMAL_PDF), `${media.status}, ${bytes.length} bytes`)

  // 4. submit
  const sub = await api('POST', `/Documents(${a.ID})/ReviewService.submit`, { target: 'Grow' })
  check('submit succeeds', sub.status === 200, JSON.stringify(sub.json).slice(0, 120))
  const after = await waitFor(a.ID, ['Submitted'], 3000)
  check('status Submitted + reference', after.status === 'Submitted' && /^MOCK-/.test(after.submittedRef || ''), after.submittedRef)
  const again = await api('POST', `/Documents(${a.ID})/ReviewService.submit`, { target: 'Grow' })
  check('second submit is idempotent (same ref)', again.status === 200 && again.json.submittedRef === after.submittedRef)
  const reExtract = await api('POST', `/Documents(${a.ID})/ReviewService.extract`, {})
  check('re-extract blocked after submit', reExtract.status === 409, 'status ' + reExtract.status)

  // 5. duplicate upload
  const b = await upload('invoice-A-again.pdf', MINIMAL_PDF)
  const dup = await waitFor(b.ID, ['Duplicate', 'Extracted', 'Failed'])
  check('same file uploaded twice -> Duplicate', dup.status === 'Duplicate', `${dup.status} ${dup.errorText || ''}`)

  // 6. submit validation (blank a required field in a new document)
  const c = await upload('invoice-C.pdf', Buffer.concat([MINIMAL_PDF, Buffer.from('different')]))
  const docC = await waitFor(c.ID, ['Extracted', 'Failed'])
  check('third distinct file extracted', docC.status === 'Extracted', docC.status)
  // edit one field the way the UI does: PATCH the field with { value, reviewed: true }
  const fc = (await api('GET', `/ExtractedFields?$filter=document_ID eq ${c.ID} and name eq 'documentNumber'`)).json.value[0]
  const patch = await api('PATCH', `/ExtractedFields(${fc.ID})`, { value: '', reviewed: true })
  check('edit a field value (PATCH)', [200, 204].includes(patch.status), 'status ' + patch.status)
  const reviewed = (await api('GET', `/Documents(${c.ID})`)).json
  check('saving an edited field marks the document Reviewed', reviewed.status === 'Reviewed', reviewed.status)
  const kept = (await api('GET', `/ExtractedFields?$filter=document_ID eq ${c.ID} and name eq 'documentNumber'`)).json.value[0]
  check('original DOX value kept next to the correction', kept.extractedValue === 'TEST1' && (kept.value === '' || kept.value === null) && kept.reviewed === true, `extracted=${kept.extractedValue} value=${kept.value} reviewed=${kept.reviewed}`)
  const ro = await api('PATCH', `/ExtractedFields(${fc.ID})`, { extractedValue: 'hacked', confidence: 1 })
  const still = (await api('GET', `/ExtractedFields(${fc.ID})`)).json
  check('read-only columns cannot be changed', still.extractedValue === 'TEST1' && Number(still.confidence) !== 1, `status ${ro.status}`)
  const del = await api('DELETE', `/ExtractedFields(${fc.ID})`)
  check('fields cannot be deleted through the service', del.status >= 400, 'status ' + del.status)
  const bad = await api('POST', `/Documents(${c.ID})/ReviewService.submit`, { target: 'Grow' })
  check('submit blocked when a required field is empty', bad.status === 422, `${bad.status} ${bad.json?.error?.message || ''}`)

  // 8. Notifications (the bell): one per real status change, for the owner, read-only except mark-as-read
  const notes = async id => ((await api('GET', `/Notifications?$filter=documentID eq ${id}&$orderby=createdAt`)).json.value || [])
  const ofType = (list, t) => list.filter(n => n.type === t)
  const nA = await notes(a.ID)
  check('extraction finished -> exactly one notification', ofType(nA, 'ExtractionFinished').length === 1, nA.map(n => n.type).join(','))
  check('submitted -> exactly one notification (the repeated submit adds none)', ofType(nA, 'SubmitSucceeded').length === 1, nA.map(n => n.type).join(','))
  check('message is the document name and a short text only', nA.every(n => n.message.startsWith('invoice-A.pdf') && n.message.length <= 300 && !/300|TEST1/.test(n.message)), nA[0]?.message)
  const nB = await notes(b.ID)
  check('duplicate upload -> one DuplicateFound, no ExtractionFinished', ofType(nB, 'DuplicateFound').length === 1 && ofType(nB, 'ExtractionFinished').length === 0, nB.map(n => n.type).join(','))
  const nC = await notes(c.ID)
  check('editing a field (status Reviewed) adds no notification', nC.length === 1 && nC[0].type === 'ExtractionFinished', nC.map(n => n.type).join(','))
  check('new notifications start unread, recipient is the owner', nA.every(n => n.isRead === false && !!n.recipient), nA[0]?.recipient)
  const wr = await api('POST', '/Notifications', { recipient: 'x', type: 'SubmitFailed', message: 'fake' })
  const wr2 = await api('PATCH', `/Notifications(${nA[0].ID})`, { message: 'changed' })
  const wr3 = await api('DELETE', `/Notifications(${nA[0].ID})`)
  check('notifications cannot be created, edited or deleted through the service', wr.status >= 400 && wr2.status >= 400 && wr3.status >= 400, `${wr.status}/${wr2.status}/${wr3.status}`)
  const unreadCount = async () => (await api('GET', '/Notifications?$filter=isRead eq false&$top=0&$count=true')).json['@odata.count']
  const u0 = await unreadCount()
  const mr = await api('POST', `/Notifications(${nA[0].ID})/ReviewService.markRead`, {})
  check('markRead works', [200, 204].includes(mr.status), 'status ' + mr.status)
  const u1 = await unreadCount()
  check('markRead lowers the unread count by one and persists', u1 === u0 - 1, `${u0} -> ${u1}`)
  const all = await api('POST', '/markAllRead', {})
  check('markAllRead returns how many it changed', all.status === 200 && all.json.value === u1, `status ${all.status}, value ${all.json.value}, expected ${u1}`)
  check('after markAllRead nothing is unread (read again from the service)', (await unreadCount()) === 0)

  // 7. Ask AI (runs in mock mode unless OPENROUTER_API_KEY is set; the checks below hold in both modes)
  const ask1 = await api('POST', '/ask', { question: 'How many documents are there?' })
  check('ask returns an answer', ask1.status === 200 && typeof ask1.json.answer === 'string' && ask1.json.answer.length > 0, `status ${ask1.status}`)
  check('ask cites real documents', Array.isArray(ask1.json.citations) && ask1.json.citations.every(c => /^[0-9a-f-]{36}$/.test(c.documentId)), JSON.stringify(ask1.json.citations || []).slice(0, 80))
  check('ask returns cards that are real documents', Array.isArray(ask1.json.cards) && ask1.json.cards.every(c => /^[0-9a-f-]{36}$/.test(c.documentId) && typeof c.fileName === 'string'), JSON.stringify(ask1.json.cards || []).slice(0, 80))
  check('the cards line is not left in the answer', !/\[cards:/i.test(ask1.json.answer))
  const askEmpty = await api('POST', '/ask', { question: '   ' })
  check('ask rejects an empty question', askEmpty.status === 400, 'status ' + askEmpty.status)
  const askLong = await api('POST', '/ask', { question: 'x'.repeat(2001) })
  check('ask rejects a too-long question', askLong.status >= 400 && askLong.status < 500, 'status ' + askLong.status)

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
