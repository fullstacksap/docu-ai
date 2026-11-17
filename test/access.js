'use strict'
/**
 * Access test: documents are shared (everyone reads, edits and deletes all, until submitted), but only the creator
 * or an admin can replace a document's file. Notifications stay private.
 * The default dev login cannot tell users apart, so this needs the "multiuser" profile
 * (mock users ana, ben and ceo=admin, see package.json; not alice or bob: CAP gives those built-in roles):
 *
 *   LLM_MOCK=true NODE_ENV=multiuser npm start            (one terminal; LLM_MOCK: Ask AI must not call a real model,
 *                                                          whose rate limit would fail the Ask AI checks)
 *   npm run test:access                                   (another terminal)
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'

const auth = u => 'Basic ' + Buffer.from(`${u}:${u}`).toString('base64')
const JSON_H = { 'Content-Type': 'application/json' }

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const call = async (user, method, url, body, headers = JSON_H) => {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...headers, ...(user ? { Authorization: auth(user) } : {}) },
    body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body))
  })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const denied = status => status === 403 || status === 404

async function upload (user, name) {
  const pdf = Buffer.from(`%PDF-1.4\n% ${name} ${Math.random()}\n%%EOF\n`)
 const created = await call(user, 'POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Access', docType: 'invoice' })
  const ID = created.json.ID
  await call(user, 'PUT', `/Documents(${ID})/content`, pdf, { 'Content-Type': 'application/pdf' })
  return { ID, status: created.status }
}
async function waitExtracted (user, ID) {
  for (let i = 0; i < 30; i++) {
    const r = await call(user, 'GET', `/Documents(${ID})`)
    if (['Extracted', 'Failed', 'Duplicate'].includes(r.json.status)) return r.json
    await sleep(500)
  }
  return (await call(user, 'GET', `/Documents(${ID})`)).json
}

;(async () => {
  console.log('Base:', BASE)

  // no login at all
  const anon = await call(null, 'GET', '/Documents')
  check('no login -> rejected', anon.status === 401, 'status ' + anon.status)

  // ana and ben each upload one document
  const a = await upload('ana', 'ana-invoice.pdf')
  const b = await upload('ben', 'ben-invoice.pdf')
  check('any logged-in user can create a document', a.status === 201 && b.status === 201, `${a.status}/${b.status}`)
  const docA = await waitExtracted('ana', a.ID)
  const docB = await waitExtracted('ben', b.ID)
  check('ana sees her own document, extracted', docA.status === 'Extracted', docA.status)
  check('ben sees his own document, extracted', docB.status === 'Extracted', docB.status)

  // lists
  const listA = (await call('ana', 'GET', '/Documents?$top=100')).json.value || []
  const listB = (await call('ben', 'GET', '/Documents?$top=100')).json.value || []
  check('ana list has both documents', listA.some(d => d.ID === a.ID) && listA.some(d => d.ID === b.ID))
  check('ben list has both documents', listB.some(d => d.ID === b.ID) && listB.some(d => d.ID === a.ID))

  // direct access to someone else's document
  const peek = await call('ben', 'GET', `/Documents(${a.ID})`)
  check('ben can open ana\'s document (creator and date are visible)', peek.status === 200 && peek.json.createdBy === 'ana' && !!peek.json.createdAt, `status ${peek.status} createdBy=${peek.json.createdBy}`)
  const file = await call('ben', 'GET', `/Documents(${a.ID})/content`)
  check('ben can download ana\'s file', file.status === 200, 'status ' + file.status)

  // fields
  const fieldsA = (await call('ana', 'GET', `/ExtractedFields?$filter=document_ID eq ${a.ID}&$top=100`)).json.value || []
  check('ana can read her fields', fieldsA.length > 0, String(fieldsA.length))
  const fieldsPeek = (await call('ben', 'GET', `/ExtractedFields?$filter=document_ID eq ${a.ID}&$top=100`)).json.value || []
  check('ben sees ana\'s fields', fieldsPeek.length === fieldsA.length, `${fieldsPeek.length}/${fieldsA.length}`)
  const target = fieldsA.find(f => f.name === 'documentNumber')
  const edit = await call('ben', 'PATCH', `/ExtractedFields(${target.ID})`, { value: 'hacked', reviewed: true })
  const after = (await call('ana', 'GET', `/ExtractedFields(${target.ID})`)).json
  check('ben can edit ana\'s field', [200, 204].includes(edit.status) && after.value === 'hacked', `status ${edit.status}, value=${after.value}`)
  const own = await call('ana', 'PATCH', `/ExtractedFields(${target.ID})`, { value: 'ALICE-1', reviewed: true })
  const afterOwn = (await call('ana', 'GET', `/ExtractedFields(${target.ID})`)).json
  check('ana can edit her own field (overwrites ben\'s edit)', [200, 204].includes(own.status) && afterOwn.value === 'ALICE-1', `status ${own.status}, value=${afterOwn.value}`)

  // actions and changes on someone else's document
  // (submit is never called here: it reaches Grow unless the server points at fake-s4.js)
  const ex = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.extract`, {})
  check('ben can run Extract on ana\'s document', ex.status === 200 && ex.json.status === 'Extracted', `status ${ex.status} ${ex.json.status}`)
  const swap = await call('ben', 'PUT', `/Documents(${a.ID})/content`, Buffer.from('%PDF-1.4 replaced'), { 'Content-Type': 'application/pdf' })
  check('ben cannot replace ana\'s file', denied(swap.status), 'status ' + swap.status)
    // delete is shared too (decided 27 Oct): anyone may delete an unsubmitted document, so use a throwaway one
  const spare = await upload('ana', 'ana-spare.pdf')
  await waitExtracted('ana', spare.ID)
  const del = await call('ben', 'DELETE', `/Documents(${spare.ID})`)
  check('ben can delete ana\'s unsubmitted document', del.status === 204, 'status ' + del.status)
  const still = await call('ana', 'GET', `/Documents(${a.ID})`)
  check('ana\'s other document is untouched', still.status === 200 && still.json.status !== 'Failed', `${still.status} ${still.json.status}`)
  // the document status for an assistant (build step 5a): every user, on every document, read only
  const stB = await call('ana', 'GET', `/Documents(${b.ID})/ReviewService.getDocumentStatus()`)
  check('ana can read the status of ben\'s document (getDocumentStatus)', stB.status === 200 && stB.json.documentId === b.ID, `status ${stB.status}`)
  const ckA = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.checkDocument`, {})
  check('ben may run checkDocument on ana\'s document (it answers, or refuses for the document\'s status)', [200, 409].includes(ckA.status), `status ${ckA.status} ${JSON.stringify(ckA.json).slice(0, 120)}`)
  // applying and dismissing a suggestion (build step 6): role user, like setSupplier. Here there is no suggestion
  // (no AI model), so the action itself answers 409; a missing grant would be 403.
  const apA = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.applyAgentProposal`, { fingerprint: 'x' })
  check('ben may call applyAgentProposal (no suggestion here: 409, not 403)', apA.status === 409, `status ${apA.status} ${JSON.stringify(apA.json).slice(0, 120)}`)
  const diA = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.dismissAgentProposal`, {})
  check('ben may call dismissAgentProposal (no suggestion here: 409, not 403)', diA.status === 409, `status ${diA.status} ${JSON.stringify(diA.json).slice(0, 120)}`)
  // the SAP connection check is for admins only
  const chkAna = await call('ana', 'GET', '/checkSap()')
  check('ana cannot run the SAP connection check', chkAna.status === 403, 'status ' + chkAna.status)
  const chkCeo = await call('ceo', 'GET', '/checkSap()')
  check('the admin can run it (nothing configured here, so it says so)', chkCeo.status === 200 && (chkCeo.json.value || []).length >= 1, 'status ' + chkCeo.status)

  // Ask AI reads through the service, so it sees every user's documents (mock mode lists documents and cites them)
  const askB = await call('ben', 'POST', '/ask', { question: 'List my documents' })
  const citedB = (askB.json.citations || []).map(c => c.documentId)
  // ask() answers 200 with error: true when the AI service fails (e.g. a real model's 429): show that reason, not "cited 0"
  const askWhy = (r, cited) => r.json.error ? `AI error: ${r.json.answer}` : `status ${r.status}, cited ${cited.length}`
  check('Ask AI as ben cites both documents', askB.status === 200 && !askB.json.error && citedB.includes(b.ID) && citedB.includes(a.ID), askWhy(askB, citedB))
  const askA = await call('ana', 'POST', '/ask', { question: 'List my documents' })
  const citedA = (askA.json.citations || []).map(c => c.documentId)
  check('Ask AI as ana cites both documents', askA.status === 200 && !askA.json.error && citedA.includes(a.ID) && citedA.includes(b.ID), askWhy(askA, citedA))

  // notifications are private (even from the admin)
  const notesOf = async u => (await call(u, 'GET', '/Notifications?$top=100')).json.value || []
  const unreadOf = async u => (await call(u, 'GET', '/Notifications?$filter=isRead eq false&$top=0&$count=true')).json['@odata.count']
  const nAna = await notesOf('ana')
  const nBen = await notesOf('ben')
  check('ana gets a notification for her document, none for ben\'s', nAna.some(n => n.documentID === a.ID) && !nAna.some(n => n.documentID === b.ID))
  check('ben gets a notification for his document, none for ana\'s', nBen.some(n => n.documentID === b.ID) && !nBen.some(n => n.documentID === a.ID))
  const anaNote = nAna.find(n => n.documentID === a.ID)
  const peekNote = await call('ben', 'GET', `/Notifications(${anaNote.ID})`)
  check('ben cannot open ana\'s notification', denied(peekNote.status), 'status ' + peekNote.status)
  const markPeek = await call('ben', 'POST', `/Notifications(${anaNote.ID})/ReviewService.markRead`, {})
  const stillUnread = (await call('ana', 'GET', `/Notifications(${anaNote.ID})`)).json
  check('ben cannot mark ana\'s notification as read', denied(markPeek.status) && stillUnread.isRead === false, `status ${markPeek.status}, isRead=${stillUnread.isRead}`)
  const anaUnreadBefore = await unreadOf('ana')
  const benAll = await call('ben', 'POST', '/markAllRead', {})
  check('ben\'s markAllRead touches only his own', benAll.status === 200 && (await unreadOf('ana')) === anaUnreadBefore && (await unreadOf('ben')) === 0, `ana unread ${anaUnreadBefore} -> ${await unreadOf('ana')}`)
  const anaOwn = await call('ana', 'POST', `/Notifications(${anaNote.ID})/ReviewService.markRead`, {})
  check('ana can mark her own notification as read', [200, 204].includes(anaOwn.status) && (await call('ana', 'GET', `/Notifications(${anaNote.ID})`)).json.isRead === true, 'status ' + anaOwn.status)
  const nCeo = await notesOf('ceo')
  check('the admin does not see other users\' notifications', !nCeo.some(n => n.documentID === a.ID || n.documentID === b.ID), String(nCeo.length))
  const patchPeek = await call('ben', 'PATCH', `/Notifications(${anaNote.ID})`, { message: 'changed' })
  check('nobody can edit a notification', patchPeek.status >= 400, 'status ' + patchPeek.status)

  // validate is shared like everything else: ben and ana can both run it on ana's document
  const vBen = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.validate`, { target: 'Grow' })
  check('ben can validate ana\'s document', vBen.status === 200 && ['VALID', 'INVALID'].includes(vBen.json.status), `status ${vBen.status} ${vBen.json.status}`)
  const vAna = await call('ana', 'POST', `/Documents(${a.ID})/ReviewService.validate`, { target: 'Grow' })
  check('ana can validate her document', vAna.status === 200 && ['VALID', 'INVALID'].includes(vAna.json.status), `status ${vAna.status} ${vAna.json.status}`)

  // admin sees everything
  const listC = (await call('ceo', 'GET', '/Documents?$top=200')).json.value || []
  check('admin sees both users\' documents', listC.some(d => d.ID === a.ID) && listC.some(d => d.ID === b.ID), String(listC.length))
  const fieldsC = (await call('ceo', 'GET', `/ExtractedFields?$filter=document_ID eq ${a.ID}&$top=100`)).json.value || []
  check('admin can read any document\'s fields', fieldsC.length > 0, String(fieldsC.length))

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })