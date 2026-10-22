'use strict'
/**
 * Duplicate upload: the same file twice. The second document must be flagged Duplicate, point at the
 * first one (duplicateOf), and must not start a DOX job (no doxJobId, no extracted fields).
 *   npm start      (in one terminal, with DOX_MODE=mock)
 *   node test/duplicate.js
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

async function upload (fileName, buf) {
  const created = await api('POST', '/Documents', { fileName, mimeType: 'application/pdf', folder: 'Smoke' })
  const ID = created.json.ID
  await api('PUT', `/Documents(${ID})/content`, buf, { 'Content-Type': 'application/pdf' })
  return ID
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
  const same = pdf()

  const firstID = await upload('dup-original.pdf', same)
  const first = await waitFor(firstID, ['Extracted', 'Failed', 'Duplicate'])
  check('first upload is extracted', first.status === 'Extracted', `${first.status} ${first.errorText || ''}`)
  // sanity: if this fails, doxJobId is not exposed or not set in mock mode, and the "no job" check below proves nothing
  check('sanity: the original has a doxJobId', !!first.doxJobId, String(first.doxJobId))

  const dupID = await upload('dup-copy.pdf', same)
  const dup = await waitFor(dupID, ['Duplicate', 'Extracted', 'Failed'])
  check('second upload (same bytes) becomes Duplicate', dup.status === 'Duplicate', dup.status)
  check('duplicateOf points at the original', dup.duplicateOf === firstID, String(dup.duplicateOf))
  check('error text names the original file', /dup-original\.pdf/.test(dup.errorText || ''), dup.errorText)
  check('duplicate started no DOX job', !dup.doxJobId, String(dup.doxJobId))
  check('duplicate has no extracted fields', Number(dup.fieldCount || 0) === 0, `fieldCount=${dup.fieldCount}`)

  const orig = (await api('GET', `/Documents(${firstID})`)).json
  check('the original is unchanged', orig.status === 'Extracted' && !orig.duplicateOf, `${orig.status} duplicateOf=${orig.duplicateOf}`)

  const other = await upload('dup-different.pdf', pdf())
  const o = await waitFor(other, ['Extracted', 'Failed', 'Duplicate'])
  check('a different file is not a duplicate', o.status === 'Extracted' && !o.duplicateOf, `${o.status} duplicateOf=${o.duplicateOf}`)

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()