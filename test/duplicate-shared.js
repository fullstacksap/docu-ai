'use strict'
/**
 * Duplicate upload across users (shared documents). Needs the "multiuser" profile and DOX_MODE=mock on a fresh database:
 *
 *   DOX_MODE=mock NODE_ENV=multiuser npm start       (one terminal)
 *   npm run test:duplicateshared                      (another terminal)
 *
 * test/duplicate.js sends no login (default dev login) and stays as it is.
 * The Submitted check needs a server that points at fake-s4.js (FAKE_S4=1 on this script); otherwise it is skipped,
 * because submit would reach the real Grow.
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
    headers: { ...headers, Authorization: auth(user) },
    body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body))
  })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const denied = status => status === 403 || status === 404
const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + Math.random())

async function upload (user, fileName, buf) {
  const created = await call(user, 'POST', '/Documents', { fileName, mimeType: 'application/pdf', folder: 'Shared' })
  const ID = created.json.ID
  await call(user, 'PUT', `/Documents(${ID})/content`, buf, { 'Content-Type': 'application/pdf' })
  return ID
}
async function waitFor (user, ID, wanted, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await call(user, 'GET', `/Documents(${ID})`)
    if (wanted.includes(r.json.status)) return r.json
    await sleep(500)
  }
  return (await call(user, 'GET', `/Documents(${ID})`)).json
}
const DONE = ['Extracted', 'Failed', 'Duplicate']

;(async () => {
  console.log('Base:', BASE)

  // ---- ben uploads ana's file
  const same = pdf()
  const aID = await upload('ana', 'shared-original.pdf', same)
  const a = await waitFor('ana', aID, DONE)
  check('ana\'s upload is extracted', a.status === 'Extracted', `${a.status} ${a.errorText || ''}`)

  const bID = await upload('ben', 'shared-copy.pdf', same)
  const b = await waitFor('ben', bID, DONE)
  check('ben uploading ana\'s file -> Duplicate', b.status === 'Duplicate', b.status)
  check('duplicateOf is ana\'s document', b.duplicateOf === aID, String(b.duplicateOf))
  check('no DOX job for the duplicate', !b.doxJobId, String(b.doxJobId))
  check('no fields for the duplicate', Number(b.fieldCount || 0) === 0, `fieldCount=${b.fieldCount}`)
  const aAfter = (await call('ana', 'GET', `/Documents(${aID})`)).json
  check('ana\'s document is unchanged', aAfter.status === 'Extracted' && !aAfter.duplicateOf, `${aAfter.status} duplicateOf=${aAfter.duplicateOf}`)

  // ---- what the dialog reads
  const seen = await call('ben', 'GET', `/Documents(${aID})`)
  check('ben can read ana\'s document: createdBy, createdAt, status', seen.status === 200 && seen.json.createdBy === 'ana' && !!seen.json.createdAt && !!seen.json.status, `status ${seen.status} createdBy=${seen.json.createdBy}`)
  const seenFields = (await call('ben', 'GET', `/ExtractedFields?$filter=document_ID eq ${aID}&$top=100`)).json.value || []
  check('ben can read ana\'s fields', seenFields.length > 0, String(seenFields.length))

  // ---- own copy wins: ben has an original, ana's later upload duplicates it, ben's next upload points at ben's own
  const mine = pdf()
  const b1 = await upload('ben', 'ben-own.pdf', mine)
  await waitFor('ben', b1, DONE)
  const anaCopy = await waitFor('ana', await upload('ana', 'ana-of-bens.pdf', mine), DONE)
  check('ana uploading ben\'s file -> Duplicate of ben\'s', anaCopy.status === 'Duplicate' && anaCopy.duplicateOf === b1, `${anaCopy.status} ${anaCopy.duplicateOf}`)
  const b2 = await waitFor('ben', await upload('ben', 'ben-own-again.pdf', mine), DONE)
  check('ben\'s next upload points to his own original, not ana\'s duplicate row', b2.status === 'Duplicate' && b2.duplicateOf === b1, `${b2.status} ${b2.duplicateOf}`)

  // ---- delete rules
  const delOwn = await call('ben', 'DELETE', `/Documents(${bID})`)
  check('ben can delete his own duplicate row', [200, 204].includes(delOwn.status), 'status ' + delOwn.status)
  const delOther = await call('ben', 'DELETE', `/Documents(${aID})`)
  check('ben cannot delete ana\'s original', denied(delOther.status), 'status ' + delOther.status)
  check('ana\'s original is still there', (await call('ana', 'GET', `/Documents(${aID})`)).status === 200)
  const delAdmin = await call('ceo', 'DELETE', `/Documents(${b2.ID})`)
  check('an admin can delete ben\'s row', [200, 204].includes(delAdmin.status), 'status ' + delAdmin.status)
  const delAdmin2 = await call('ceo', 'DELETE', `/Documents(${anaCopy.ID})`)
  check('an admin can delete ana\'s row', [200, 204].includes(delAdmin2.status), 'status ' + delAdmin2.status)

  // ---- content replacement
  const swapOther = await call('ben', 'PUT', `/Documents(${aID})/content`, Buffer.from('%PDF-1.4 replaced'), { 'Content-Type': 'application/pdf' })
  check('ben cannot replace ana\'s file', swapOther.status === 403, 'status ' + swapOther.status)
  if (process.env.FAKE_S4 === '1') {
    const sub = await call('ana', 'POST', `/Documents(${aID})/ReviewService.submit`, { target: 'Grow' })
    if (sub.status === 200) {
      const swap = await call('ana', 'PUT', `/Documents(${aID})/content`, Buffer.from('%PDF-1.4 replaced'), { 'Content-Type': 'application/pdf' })
      check('a Submitted document cannot be changed by content replacement (409, even for the creator)', swap.status === 409, 'status ' + swap.status)
      const adm = await call('ceo', 'PUT', `/Documents(${aID})/content`, Buffer.from('%PDF-1.4 replaced'), { 'Content-Type': 'application/pdf' })
      check('... and not for an admin either', adm.status === 409, 'status ' + adm.status)
    } else {
      console.log(`SKIP  Submitted check: submit answered ${sub.status} (${JSON.stringify(sub.json).slice(0, 120)})`)
    }
  } else {
    console.log('SKIP  Submitted check: set FAKE_S4=1 with a server pointed at fake-s4.js (submit would reach Grow)')
  }

  // ---- a different file
  const o = await waitFor('ben', await upload('ben', 'shared-different.pdf', pdf()), DONE)
  check('a different file is not flagged', o.status === 'Extracted' && !o.duplicateOf, `${o.status} duplicateOf=${o.duplicateOf}`)

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })