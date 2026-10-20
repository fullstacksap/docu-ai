'use strict'
/**
 * Documents.stage (spec 05): submitted -> no header fields -> validation failed or any flagged field -> ready (first match wins).
 *   npm start      (in one terminal, DOX_MODE=mock)
 *   npm run test:stage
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

async function upload (fileName) {
  const created = await api('POST', '/Documents', { fileName, mimeType: 'application/pdf', folder: 'Stage' })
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
const get = async ID => (await api('GET', `/Documents(${ID})`)).json
const headerFields = async ID => ((await api('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and lineNo eq 0&$top=100`)).json.value || [])
// the rule, written out in the test on purpose (the service has to give the same answer)
const isFlagged = f => !f.reviewed && (f.confidence == null || Number(f.confidence) < 0.85 || f.value == null || f.value === '')

;(async () => {
  console.log('Base:', BASE)

  // 1. a document with no extracted fields yet (metadata only, no file) -> extracted
  const empty = (await api('POST', '/Documents', { fileName: 'stage-empty.pdf', mimeType: 'application/pdf', folder: 'Stage' })).json
  const e0 = await get(empty.ID)
  check('no header fields -> stage "extracted"', e0.stage === 'extracted' && Number(e0.fieldCount) === 0, `${e0.stage} fieldCount=${e0.fieldCount}`)

  // 2. extracted with low-confidence fields -> review
  const ID = await upload('stage-A.pdf')
  await waitFor(ID, ['Extracted', 'Failed', 'Duplicate'])
  const d1 = await get(ID)
  const fields = await headerFields(ID)
  const flagged = fields.filter(isFlagged)
  check('stage is a string the UI can show', typeof d1.stage === 'string', String(d1.stage))
  check('flagged fields present -> stage "review"', flagged.length > 0 && d1.stage === 'review', `${d1.stage} flaggedCount=${d1.flaggedCount}`)
  check('flaggedCount equals the rule applied to the saved fields', Number(d1.flaggedCount) === flagged.length, `${d1.flaggedCount} vs ${flagged.length}`)

  // 3. an empty value stays flagged even with high confidence; a confident, filled value does not
  const confident = fields.find(f => Number(f.confidence) >= 0.85 && f.value)
  if (confident) {
    await api('PATCH', `/ExtractedFields(${confident.ID})`, { value: '' })
    const d = await get(ID)
    check('an emptied, unconfirmed field counts as flagged', Number(d.flaggedCount) === flagged.length + 1, `${d.flaggedCount}`)
    await api('PATCH', `/ExtractedFields(${confident.ID})`, { value: confident.value })
  } else check('(skipped) no confident field to empty', true)

  // 4. confirm every flagged field -> ready
  for (const f of flagged) await api('PATCH', `/ExtractedFields(${f.ID})`, { value: f.value || 'x', reviewed: true })
  const d2 = await get(ID)
  check('all flagged fields confirmed -> stage "ready"', d2.stage === 'ready' && Number(d2.flaggedCount) === 0, `${d2.stage} flaggedCount=${d2.flaggedCount}`)

  // 4b. a failed validation keeps the document in review even when every field is confirmed;
  //     submit refuses it, so "ready" would be wrong. The stage follows the result of the last validation.
  const vBad = await api('POST', `/Documents(${ID})/ReviewService.validate`, { target: 'RISE' })
  check('validation against RISE fails for the sample (open PO amount too small there)', vBad.json.status === 'INVALID', String(vBad.json.status))
  const d2b = await get(ID)
  check('all fields confirmed but validation failed -> stage "review"', d2b.stage === 'review' && Number(d2b.flaggedCount) === 0, `${d2b.stage} flaggedCount=${d2b.flaggedCount}`)
  const vGood = await api('POST', `/Documents(${ID})/ReviewService.validate`, { target: 'Grow' })
  const d2c = await get(ID)
  check('validation passes again -> the stage follows it', d2c.stage === (vGood.json.status === 'VALID' ? 'ready' : 'review'), `${vGood.json.status} -> ${d2c.stage}`)
  const invalidList = await api('GET', `/Documents?$filter=validationStatus eq 'Invalid' and stage eq 'ready'&$count=true&$top=0`)
  check('no document is both Invalid and "ready"', invalidList.status === 200 && invalidList.json['@odata.count'] === 0, `count=${invalidList.json['@odata.count']}`)

  // 5. unconfirming by emptying an unconfirmed value brings it back to review
  const f0 = (await headerFields(ID)).find(f => Number(f.confidence) >= 0.85 && !f.reviewed && f.value)
  if (f0) {
    await api('PATCH', `/ExtractedFields(${f0.ID})`, { value: '' })
    check('a new flagged field -> back to "review"', (await get(ID)).stage === 'review')
    await api('PATCH', `/ExtractedFields(${f0.ID})`, { value: f0.value, reviewed: true })
  }

  // 6. submitted wins over everything else
  const sub = await api('POST', `/Documents(${ID})/ReviewService.submit`, { target: 'Grow' })
  const d3 = await get(ID)
  check('submitted -> stage "submitted"', sub.status === 200 && d3.stage === 'submitted' && d3.submitted === true, `${sub.status} ${d3.stage}`)

  // 7. the stage can be used in $filter / $orderby (the server-side list of spec 05 will do this)
  const byStage = await api('GET', `/Documents?$filter=stage eq 'submitted'&$select=ID,stage`)
  check('$filter on stage works', byStage.status === 200 && (byStage.json.value || []).some(x => x.ID === ID) && byStage.json.value.every(x => x.stage === 'submitted'), `status ${byStage.status}`)
  const counted = await api('GET', `/Documents?$filter=stage eq 'extracted'&$count=true&$top=0`)
  check('$count on a stage works', counted.status === 200 && counted.json['@odata.count'] >= 1, `status ${counted.status} count=${counted.json['@odata.count']}`)

  // 7b. a duplicate upload is its own stage, not "extracted" (same file, same user -> the second one is a Duplicate)
  const dupA = await upload('stage-dup.pdf')
  await waitFor(dupA, ['Extracted', 'Failed', 'Duplicate'])
  const sameFile = pdf('stage-dup-same')
  const mk = async name => {
    const c = await api('POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Stage' })
    await api('PUT', `/Documents(${c.json.ID})/content`, sameFile, { 'Content-Type': 'application/pdf' })
    return c.json.ID
  }
  const first = await mk('stage-same-1.pdf')
  await waitFor(first, ['Extracted', 'Failed', 'Duplicate'])
  const second = await mk('stage-same-2.pdf')
  const dupDoc = await waitFor(second, ['Duplicate', 'Failed', 'Extracted'])
  check('same file twice -> second is status Duplicate', dupDoc.status === 'Duplicate', String(dupDoc.status))
  check('a Duplicate document has stage "duplicate", not "extracted"', dupDoc.stage === 'duplicate', String(dupDoc.stage))
  const byDup = await api('GET', `/Documents?$filter=stage eq 'duplicate'&$count=true&$top=0`)
  check('$filter on the duplicate stage works', byDup.status === 200 && byDup.json['@odata.count'] >= 1, `count=${byDup.json['@odata.count']}`)

  // 8. stage cannot be set through the service
  const hack = await api('PATCH', `/Documents(${empty.ID})`, { stage: 'ready' })
  check('stage cannot be changed through the service', (await get(empty.ID)).stage === 'extracted', `status ${hack.status}`)

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
