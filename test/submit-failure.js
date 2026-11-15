'use strict'
/**
 * What happens when SAP rejects a submit. Needs the mock to fail on purpose:
 *   S4_MOCK_FAIL=true npm start        (one terminal)
 *   npm run test:submit-failure        (another terminal)
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
const J = { 'Content-Type': 'application/json' }

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const get = async u => (await fetch(BASE + u)).json()
const post = (u, body) => fetch(BASE + u, { method: 'POST', headers: J, body: JSON.stringify(body) })

;(async () => {
  const created = await (await post('/Documents', { fileName: 'rejected.pdf', mimeType: 'application/pdf', docType: 'invoice' })).json()
  const ID = created.ID
  await fetch(`${BASE}/Documents(${ID})/content`, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: Buffer.from('%PDF-1.4 rejected ' + Math.random()) })
  for (let i = 0; i < 30; i++) { if ((await get(`/Documents(${ID})`)).status === 'Extracted') break; await sleep(500) }

  const failed = await post(`/Documents(${ID})/ReviewService.submit`, { target: 'Grow' })
  check('the user gets a clear error (424: SAP failed, see srv/handlers/submit.js)', failed.status === 424, 'status ' + failed.status)
  await sleep(800) // the error text and the notification are written right after the response

  const doc = await get(`/Documents(${ID})`)
  check('the document stays submittable (status unchanged, no reference)', doc.status === 'Extracted' && !doc.submittedRef, `${doc.status} ${doc.submittedRef || ''}`)
  check('the reason is kept on the document', /rejected the invoice/.test(doc.errorText || ''), doc.errorText)

  let notes = (await get(`/Notifications?$filter=documentID eq ${ID}`)).value
  const sf = notes.filter(n => n.type === 'SubmitFailed')
  check('exactly one "submit failed" notification', sf.length === 1, notes.map(n => n.type).join(','))
  check('it names the document and a short reason', sf[0]?.message.startsWith('rejected.pdf: submit failed. ') && sf[0].message.length <= 300, sf[0]?.message)

  await post(`/Documents(${ID})/ReviewService.submit`, { target: 'Grow' })
  await sleep(800)
  notes = (await get(`/Notifications?$filter=documentID eq ${ID} and type eq 'SubmitFailed'`)).value
  check('a second failed attempt is a second event', notes.length === 2, String(notes.length))

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
