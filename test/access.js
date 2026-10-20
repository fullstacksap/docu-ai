'use strict'
/**
 * Access test: each user sees only their own documents; the admin sees all.
 * The default dev login cannot tell users apart, so this needs the "multiuser" profile
 * (mock users ana, ben and ceo=admin, see package.json; not alice or bob: CAP gives those built-in roles):
 *
 *   NODE_ENV=multiuser npm start                          (one terminal)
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
  const created = await call(user, 'POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Access' })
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
  check('ana list has hers, not ben\'s', listA.some(d => d.ID === a.ID) && !listA.some(d => d.ID === b.ID))
  check('ben list has his, not ana\'s', listB.some(d => d.ID === b.ID) && !listB.some(d => d.ID === a.ID))

  // direct access to someone else's document
  const peek = await call('ben', 'GET', `/Documents(${a.ID})`)
  check('ben cannot open ana\'s document', denied(peek.status), 'status ' + peek.status)
  const file = await call('ben', 'GET', `/Documents(${a.ID})/content`)
  check('ben cannot download ana\'s file', denied(file.status), 'status ' + file.status)

  // fields
  const fieldsA = (await call('ana', 'GET', `/ExtractedFields?$filter=document_ID eq ${a.ID}&$top=100`)).json.value || []
  check('ana can read her fields', fieldsA.length > 0, String(fieldsA.length))
  const fieldsPeek = (await call('ben', 'GET', `/ExtractedFields?$filter=document_ID eq ${a.ID}&$top=100`)).json.value || []
  check('ben sees none of ana\'s fields', fieldsPeek.length === 0, String(fieldsPeek.length))
  const target = fieldsA.find(f => f.name === 'documentNumber')
  const edit = await call('ben', 'PATCH', `/ExtractedFields(${target.ID})`, { value: 'hacked', reviewed: true })
  const after = (await call('ana', 'GET', `/ExtractedFields(${target.ID})`)).json
  check('ben cannot edit ana\'s field', after.value !== 'hacked', `status ${edit.status}, value=${after.value}`)
  const own = await call('ana', 'PATCH', `/ExtractedFields(${target.ID})`, { value: 'ALICE-1', reviewed: true })
  check('ana can edit her own field', [200, 204].includes(own.status), 'status ' + own.status)

  // actions and changes on someone else's document
  const ex = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.extract`, {})
  check('ben cannot run Extract on ana\'s document', denied(ex.status), 'status ' + ex.status)
  const sub = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.submit`, { target: 'Grow' })
  check('ben cannot Submit ana\'s document', denied(sub.status), 'status ' + sub.status)
  const swap = await call('ben', 'PUT', `/Documents(${a.ID})/content`, Buffer.from('%PDF-1.4 replaced'), { 'Content-Type': 'application/pdf' })
  check('ben cannot replace ana\'s file', denied(swap.status), 'status ' + swap.status)
  const del = await call('ben', 'DELETE', `/Documents(${a.ID})`)
  check('ben cannot delete ana\'s document', denied(del.status), 'status ' + del.status)
  const still = await call('ana', 'GET', `/Documents(${a.ID})`)
  check('ana\'s document is untouched', still.status === 200 && still.json.status !== 'Failed', `${still.status} ${still.json.status}`)

  // the SAP connection check is for admins only
  const chkAna = await call('ana', 'GET', '/checkSap()')
  check('ana cannot run the SAP connection check', chkAna.status === 403, 'status ' + chkAna.status)
  const chkCeo = await call('ceo', 'GET', '/checkSap()')
  check('the admin can run it (nothing configured here, so it says so)', chkCeo.status === 200 && (chkCeo.json.value || []).length >= 1, 'status ' + chkCeo.status)

  // Ask AI only reaches the asker's documents (mock mode lists documents and cites them)
  const askB = await call('ben', 'POST', '/ask', { question: 'List my documents' })
  const citedB = (askB.json.citations || []).map(c => c.documentId)
  check('Ask AI as ben cites his document, never ana\'s', askB.status === 200 && citedB.includes(b.ID) && !citedB.includes(a.ID), `status ${askB.status}, cited ${citedB.length}`)
  const askA = await call('ana', 'POST', '/ask', { question: 'List my documents' })
  const citedA = (askA.json.citations || []).map(c => c.documentId)
  check('Ask AI as ana cites hers, never ben\'s', askA.status === 200 && citedA.includes(a.ID) && !citedA.includes(b.ID), `status ${askA.status}, cited ${citedA.length}`)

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

  // validate follows the same owner rule as submit: ben cannot run it on ana's document, ana can
  const vBen = await call('ben', 'POST', `/Documents(${a.ID})/ReviewService.validate`, { target: 'Grow' })
  check('ben cannot validate ana\'s document', vBen.status >= 400 && vBen.status < 500, 'status ' + vBen.status)
  const vAna = await call('ana', 'POST', `/Documents(${a.ID})/ReviewService.validate`, { target: 'Grow' })
  check('ana can validate her own document', vAna.status === 200 && ['VALID', 'INVALID'].includes(vAna.json.status), `status ${vAna.status} ${vAna.json.status}`)

  // admin sees everything
  const listC = (await call('ceo', 'GET', '/Documents?$top=200')).json.value || []
  check('admin sees both users\' documents', listC.some(d => d.ID === a.ID) && listC.some(d => d.ID === b.ID), String(listC.length))
  const fieldsC = (await call('ceo', 'GET', `/ExtractedFields?$filter=document_ID eq ${a.ID}&$top=100`)).json.value || []
  check('admin can read any document\'s fields', fieldsC.length > 0, String(fieldsC.length))

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
