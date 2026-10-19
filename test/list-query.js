'use strict'
/**
 * The Documents list is queried on the server (spec 05): $filter, $orderby, $top, $skip, $count, and the folder
 * list through $apply=groupby. Nothing here needs a server change by itself; this test pins down what the UI relies on.
 *   npm start      (in one terminal, DOX_MODE=mock)
 *   npm run test:list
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
const pdf = tag => Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + tag + Math.random())
const q = s => encodeURIComponent(s).replace(/%24/g, '$').replace(/%3D/g, '=').replace(/%26/g, '&')
const get = async path => api('GET', '/Documents?' + path)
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
  return (await api('GET', `/Documents(${ID})`)).json
}
async function setHeader (ID, name, value) {
  const f = (await api('GET', `/ExtractedFields?$filter=${q(`document_ID eq ${ID} and name eq '${name}'`)}`)).json.value[0]
  await api('PATCH', `/ExtractedFields(${f.ID})`, { value })
}

;(async () => {
  console.log('Base:', BASE)

  // seed: 5 documents in 3 folders, different suppliers, one failed (no file content), one still without fields
  const tag = 'lq' + Date.now().toString(36)
  const A = await upload(`${tag}-alpha.pdf`, `${tag}-Orion`)
  const B = await upload(`${tag}-bravo.pdf`, `${tag}-Orion`)
  const C = await upload(`${tag}-charlie.pdf`, `${tag}-Nimbus`)
  for (const id of [A, B, C]) await waitFor(id, ['Extracted'])
  await setHeader(A, 'senderName', 'Orion Aviation Supplies Sdn Bhd')
  await setHeader(B, 'senderName', 'Orion Aviation Supplies Sdn Bhd')
  await setHeader(C, 'senderName', 'Nimbus Catering Ltd')
  await setHeader(C, 'purchaseOrderNumber', '4100000777')
  const D = (await api('POST', '/Documents', { fileName: `${tag}-delta.pdf`, mimeType: 'application/pdf', folder: `${tag}-Misc` })).json.ID   // no file: stays Uploaded
  await api('PUT', `/Documents(${D})/content`, Buffer.alloc(0), { 'Content-Type': 'application/pdf' })   // empty file -> Failed
  await waitFor(D, ['Failed'])
  const mine = `startswith(fileName,'${tag}')`

  // $count and paging
  const all = await get(`$filter=${q(mine)}&$count=true&$top=2&$orderby=fileName`)
  check('$count gives the total, $top limits the page', all.status === 200 && all.json['@odata.count'] === 4 && all.json.value.length === 2, `status ${all.status} count=${all.json['@odata.count']} rows=${all.json.value?.length}`)
  const p2 = await get(`$filter=${q(mine)}&$count=true&$top=2&$skip=2&$orderby=fileName`)
  check('$skip gives the next page, no overlap', p2.status === 200 && p2.json.value.length === 2 && !ids(p2).some(i => ids(all).includes(i)), ids(p2).length + ' rows')
  const only = await get(`$filter=${q(mine)}&$count=true&$top=0`)
  check('$top=0 with $count returns the number only', only.status === 200 && only.json['@odata.count'] === 4 && only.json.value.length === 0)
  const desc = await get(`$filter=${q(mine)}&$orderby=fileName desc`)
  check('$orderby fileName desc', desc.status === 200 && desc.json.value[0].fileName === `${tag}-delta.pdf`, desc.json.value?.[0]?.fileName)

  // status filter, Failed included
  const failed = await get(`$filter=${q(`${mine} and status eq 'Failed'`)}`)
  check('status filter finds Failed', failed.status === 200 && ids(failed).join() === D, `status ${failed.status}`)
  const some = await get(`$filter=${q(`${mine} and (status eq 'Reviewed' or status eq 'Failed')`)}&$count=true&$top=0`)
  check('several statuses with or', some.status === 200 && some.json['@odata.count'] === 4, String(some.json['@odata.count']))

  // stage filter
  const rev = await get(`$filter=${q(`${mine} and stage eq 'review'`)}&$count=true&$top=0`)
  check('stage filter (review)', rev.status === 200 && rev.json['@odata.count'] === 3, `status ${rev.status} count=${rev.json['@odata.count']}`)

  // date range on createdAt
  const hour = 3600e3
  const range = await get(`$filter=${q(`${mine} and createdAt ge ${new Date(Date.now() - hour).toISOString()} and createdAt le ${new Date(Date.now() + hour).toISOString()}`)}&$count=true&$top=0`)
  check('date range on createdAt', range.status === 200 && range.json['@odata.count'] === 4, `status ${range.status} count=${range.json['@odata.count']}`)
  const none = await get(`$filter=${q(`${mine} and createdAt lt ${new Date(Date.now() - hour).toISOString()}`)}&$count=true&$top=0`)
  check('date range that excludes everything', none.status === 200 && none.json['@odata.count'] === 0, String(none.json['@odata.count']))

  // search: file name, folder, supplier, PO number (contains, case-insensitive)
  const search = async term => {
    const t = term.replace(/'/g, "''")
    const f = `${mine} and (contains(tolower(fileName),'${t}') or contains(tolower(folder),'${t}') or contains(tolower(supplierName),'${t}') or contains(purchaseOrderNumber,'${t}'))`
    return get(`$filter=${q(f)}&$count=true&$top=0`)
  }
  const s1 = await search('charlie'); check('search by file name', s1.status === 200 && s1.json['@odata.count'] === 1, `status ${s1.status} ${s1.json['@odata.count']}`)
  const s2 = await search('nimbus'); check('search by folder or supplier (same document, counted once)', s2.status === 200 && s2.json['@odata.count'] === 1, `${s2.json['@odata.count']}`)
  const s3 = await search('orion aviation'); check('search by supplier, any case', s3.status === 200 && s3.json['@odata.count'] === 2, `${s3.json['@odata.count']}`)
  const s4 = await search('4100000777'); check('search by PO number', s4.status === 200 && s4.json['@odata.count'] === 1, `${s4.json['@odata.count']}`)
  const s5 = await search("o'brien"); check('a quote in the search text does not break the query', s5.status === 200 && s5.json['@odata.count'] === 0, `status ${s5.status}`)

  // folders: $apply groupby
  const g = await api('GET', `/Documents?$apply=${q(`filter(${mine})/groupby((folder),aggregate($count as n))`)}&$orderby=folder`)
  const groups = Object.fromEntries((g.json.value || []).map(r => [r.folder, Number(r.n)]))
  check('folders with counts through $apply=groupby', g.status === 200 && groups[`${tag}-Orion`] === 2 && groups[`${tag}-Nimbus`] === 1 && groups[`${tag}-Misc`] === 1, `status ${g.status} ${JSON.stringify(groups)}`)
  const g2 = await api('GET', `/Documents?$apply=${q('groupby((folder))')}`)
  check('plain folder list through groupby((folder))', g2.status === 200 && g2.json.value.some(r => r.folder === `${tag}-Orion`), `status ${g2.status}`)

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
