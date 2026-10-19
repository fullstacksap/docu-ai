'use strict'
/**
 * The Documents page asks the server for its rows (spec 05). This test runs the SAME query builder the page uses
 * (app/ui5/webapp/model/docQuery.js) against the running service, so a change to either side shows up here.
 *   npm start      (in one terminal, DOX_MODE=mock)
 *   npm run test:docquery
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
const J = { 'Content-Type': 'application/json' }

// docQuery.js is a UI5 module; load it in Node with a tiny sap.ui.define
let docQuery
global.sap = { ui: { define: (deps, fn) => { docQuery = fn() } } }
require('../app/ui5/webapp/model/docQuery.js')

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
const pdf = tag => Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + tag + Math.random())
const q = s => encodeURIComponent(s)
const ids = r => (r.json.value || []).map(d => d.ID)

async function upload (fileName, folder) {
  const created = await api('POST', '/Documents', { fileName, mimeType: 'application/pdf', folder })
  const ID = created.json.ID
  await api('PUT', `/Documents(${ID})/content`, pdf(fileName), { 'Content-Type': 'application/pdf' })
  return ID
}
async function waitFor (ID, wanted, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await api('GET', `/Documents(${ID})`)
    if (wanted.includes(r.json.status)) return r.json
    await sleep(300)
  }
}
async function setHeader (ID, name, value) {
  const f = (await api('GET', `/ExtractedFields?$filter=${q(`document_ID eq ${ID} and name eq '${name}'`)}`)).json.value[0]
  await api('PATCH', `/ExtractedFields(${f.ID})`, { value })
}

;(async () => {
  console.log('Base:', BASE)
  const tag = 'dq' + Date.now().toString(36)
  const A = await upload(`${tag}-alpha.pdf`, `${tag}-Orion`)
  const B = await upload(`${tag}-bravo.pdf`, `${tag}-Orion`)
  const C = await upload(`${tag}-charlie.pdf`, `${tag}-Nimbus`)
  for (const id of [A, B, C]) await waitFor(id, ['Extracted'])
  await setHeader(A, 'senderName', 'Orion Aviation Supplies Sdn Bhd')
  await setHeader(B, 'senderName', 'Orion Aviation Supplies Sdn Bhd')
  await setHeader(C, 'senderName', "O'Brien Catering Ltd")
  await setHeader(C, 'purchaseOrderNumber', '4100000777')
  const D = (await api('POST', '/Documents', { fileName: `${tag}-delta.pdf`, mimeType: 'application/pdf', folder: `${tag}-Misc` })).json.ID
  await api('PUT', `/Documents(${D})/content`, Buffer.alloc(0), { 'Content-Type': 'application/pdf' })   // empty file -> Failed
  await waitFor(D, ['Failed'])

  // every page request below is built by docQuery.page(); the test only adds the "my four documents" restriction
  const mine = `startswith(fileName,'${tag}')`
  const ask = async (state, top = 25, skip = 0) => {
    const qs = docQuery.page(state, top, skip)   // exactly the string the page sends
    const params = new URLSearchParams(qs)
    const own = params.get('$filter')
    params.set('$filter', own ? `${mine} and ${own}` : mine)
    return api('GET', '/Documents?' + [...params].map(([k, v]) => k + '=' + q(v)).join('&'))
  }
  const count = r => r.json['@odata.count']
  const sorted = (a, cmp) => a.every((x, i) => !i || cmp(a[i - 1], x) <= 0)

  // search
  const s1 = await ask({ q: 'Charlie' }); check('search by file name, any case', s1.status === 200 && count(s1) === 1 && ids(s1)[0] === C, `status ${s1.status} count ${count(s1)}`)
  const s2 = await ask({ q: 'orion aviation' }); check('search by supplier', s2.status === 200 && count(s2) === 2, `status ${s2.status} count ${count(s2)}`)
  const s3 = await ask({ q: 'MISC' }); check('search by folder', s3.status === 200 && ids(s3).join() === D, `status ${s3.status}`)
  const s4 = await ask({ q: '4100000777' }); check('search by PO number', s4.status === 200 && ids(s4).join() === C, `status ${s4.status}`)
  const s5 = await ask({ q: "o'brien" }); check('a quote in the search text is safe and still finds the supplier', s5.status === 200 && ids(s5).join() === C, `status ${s5.status} count ${count(s5)}`)
  const s6 = await ask({ q: '   ' }); check('blank search means no search', s6.status === 200 && count(s6) === 4, `count ${count(s6)}`)
  const s7 = await ask({ q: '%' }); check('a percent sign is searched as a character, not as a wildcard', s7.status === 200 && count(s7) === 0, `status ${s7.status} count ${count(s7)}`)

  // stage, folder, status
  const st = await ask({ stage: 'review' }); check('stage filter', st.status === 200 && count(st) === 3, `count ${count(st)}`)
  const st2 = await ask({ stage: 'extracted' }); check('stage Extracted (no header fields: the failed one)', st2.status === 200 && ids(st2).join() === D, `count ${count(st2)}`)
  const fo = await ask({ folder: `${tag}-Orion` }); check('folder filter', fo.status === 200 && count(fo) === 2)
  const fa = await ask({ statuses: ['Failed'] }); check('status filter finds Failed', fa.status === 200 && ids(fa).join() === D, `status ${fa.status}`)
  // editing a header field marks a document Reviewed, so A, B and C are Reviewed and D is Failed
  const rv = await ask({ statuses: ['Reviewed'] }); check('status Reviewed', rv.status === 200 && count(rv) === 3, `count ${count(rv)}`)
  const fm = await ask({ statuses: ['Reviewed', 'Failed'] }); check('several statuses', fm.status === 200 && count(fm) === 4, `count ${count(fm)}`)
  const none = await ask({ statuses: ['Submitted', 'Duplicate'] }); check('statuses nothing has', none.status === 200 && count(none) === 0, `count ${count(none)}`)
  const mix = await ask({ stage: 'review', folder: `${tag}-Orion`, q: 'bravo' }); check('filters combine with and', mix.status === 200 && ids(mix).join() === B, `count ${count(mix)}`)

  // date range: the picked days are inclusive
  const today = new Date(), yesterday = new Date(today.getTime() - 864e5), tomorrow = new Date(today.getTime() + 864e5)
  const d1 = await ask({ from: today, to: today }); check('from and to both today includes today', d1.status === 200 && count(d1) === 4, `count ${count(d1)}`)
  const d2 = await ask({ from: tomorrow }); check('from tomorrow: nothing yet', d2.status === 200 && count(d2) === 0, `count ${count(d2)}`)
  const d3 = await ask({ to: yesterday }); check('up to yesterday: nothing yet', d3.status === 200 && count(d3) === 0, `count ${count(d3)}`)
  const d4 = await ask({ from: yesterday }); check('from yesterday includes today', d4.status === 200 && count(d4) === 4, `count ${count(d4)}`)

  // sort and paging with the tie-break
  const newest = await ask({ sort: 'newest' }); const dates = (newest.json.value || []).map(d => d.createdAt)
  check('newest first', newest.status === 200 && sorted(dates, (a, b) => (a < b ? 1 : a > b ? -1 : 0)), dates.length + ' rows')
  const oldest = await ask({ sort: 'oldest' }); const d5 = (oldest.json.value || []).map(d => d.createdAt)
  check('oldest first', oldest.status === 200 && sorted(d5, (a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  const name = await ask({ sort: 'name' }); const names = (name.json.value || []).map(d => d.fileName)
  check('name A-Z', name.status === 200 && names.join() === [...names].sort().join(), names.join(' '))
  const fl = await ask({ sort: 'flagged' }); const flags = (fl.json.value || []).map(d => d.flaggedCount)
  check('most flagged first', fl.status === 200 && sorted(flags, (a, b) => b - a), flags.join(','))
  const p1 = await ask({ sort: 'newest' }, 3, 0), p2 = await ask({ sort: 'newest' }, 3, 3)
  const seen = [...ids(p1), ...ids(p2)]
  check('paging: pages do not overlap and together cover every row', p1.status === 200 && p2.status === 200 && ids(p1).length === 3 && ids(p2).length === 1 && new Set(seen).size === 4, `${ids(p1).length}+${ids(p2).length}`)
  check('the count is the total, not the page', count(p1) === 4 && count(p2) === 4)

  // folders for the Folder filter
  const g = await api('GET', '/Documents?' + docQuery.folders())
  const groups = Object.fromEntries((g.json.value || []).map(r => [r.folder, Number(r.n)]))
  check('folders with counts (the query the page sends)', g.status === 200 && groups[`${tag}-Orion`] === 2 && groups[`${tag}-Nimbus`] === 1 && groups[`${tag}-Misc`] === 1, `status ${g.status}`)

  // the badge on More filters
  check('More filters counts status and dates', docQuery.moreCount({}) === 0 && docQuery.moreCount({ statuses: ['Failed'] }) === 1 && docQuery.moreCount({ statuses: ['Failed'], from: today }) === 2 && docQuery.moreCount({ to: today }) === 1)

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
