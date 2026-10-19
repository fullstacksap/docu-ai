'use strict'
/**
 * End-to-end test of Client Insights in mock mode. Start the server first, then run this:
 *   DOX_MODE=mock npm start                                  node test/insights.js
 *   DOX_MODE=mock INSIGHTS_LLM=openai npm start              MODE=fail node test/insights.js    (LLM not allowed -> briefing fails, review and submit still work)
 *   DOX_MODE=mock INSIGHTS_QUOTA_USER_PER_HOUR=2 npm start   MODE=quota node test/insights.js   (second briefing hits the quota)
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
const MODE = process.env.MODE || 'normal'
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
const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + Math.random())

async function upload (name) {
  const c = await api('POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Insights' })
  await api('PUT', `/Documents(${c.json.ID})/content`, pdf(), { 'Content-Type': 'application/pdf' })
  return c.json.ID
}
/** wait until the extraction is done AND the briefing has finished (Done or Failed) */
async function ready (ID, ms = 20000) {
  const end = Date.now() + ms
  let d
  while (Date.now() < end) {
    d = (await api('GET', `/Documents(${ID})`)).json
    if (['Failed', 'Duplicate'].includes(d.status) || ['Done', 'Failed'].includes(d.insightStatus)) return d
    await sleep(400)
  }
  return d
}
async function setField (ID, name, value) {
  const f = (await api('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and name eq '${name}' and lineNo eq 0`)).json.value[0]
  const r = await api('PATCH', `/ExtractedFields(${f.ID})`, { value, reviewed: true })
  return r.status
}
const insightsOf = async ID => (await api('GET', `/Insights?$filter=document_ID eq ${ID}`)).json.value || []
const profiles = async () => (await api('GET', '/ClientProfiles')).json.value || []

;(async () => {
  console.log('Base:', BASE, ' mode:', MODE)

  if (MODE === 'fail') {
    const a = await upload('fail-A.pdf')
    const d = await ready(a)
    check('extraction still works', ['Extracted', 'Reviewed'].includes(d.status), d.status)
    check('briefing is marked Failed with a reason', d.insightStatus === 'Failed' && /not allowed/.test(d.insightError || ''), `${d.insightStatus} ${d.insightError}`)
    const s = await api('POST', `/Documents(${a})/ReviewService.submit`, { target: 'Grow' })
    check('submit is not blocked by the failed briefing', s.status === 200 && s.json.status === 'Submitted', `${s.status} ${s.json.status || JSON.stringify(s.json).slice(0, 120)}`)
    console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  }

  if (MODE === 'quota') {
    const a = await ready(await upload('quota-A.pdf'))
    check('first briefing fits the quota', a.insightStatus === 'Done', `${a.insightStatus} ${a.insightError || ''}`)
    const b = await ready(await upload('quota-B.pdf'))
    check('second briefing is stopped by the quota, extraction is fine', b.insightStatus === 'Failed' && /quota/i.test(b.insightError || '') && ['Extracted', 'Reviewed'].includes(b.status), `${b.status} / ${b.insightStatus} ${b.insightError || ''}`)
    console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  }

  // ---- normal: three past documents for one client, then a fourth that does not fit ----
  const amounts = [['A', '100', 'A-1'], ['B', '110', 'B-1'], ['C', '90', 'C-1']]
  const past = []
  for (const [tag, amount, number] of amounts) {
    const ID = await upload(`insights-${tag}.pdf`)
    const d = await ready(ID)
    check(`doc ${tag}: extracted and briefed`, ['Extracted', 'Reviewed'].includes(d.status) && d.insightStatus === 'Done', `${d.status} / ${d.insightStatus} ${d.insightError || ''}`)
    if (tag === 'A') {
      const first = await insightsOf(ID)
      check('first document of a client: no history, no flags', first.length === 0)
      const p = (await profiles())[0]
      check('profile created with a narrative', !!p && /First document/.test(p.summary), p && p.summary)
      check('client key groups the sender name', d.clientKey === 'ts supply enterprise', d.clientKey)
      past.firstRefreshedAt = p && p.refreshedAt
    }
    // what the reviewer corrects counts as history: different amounts and numbers for the same client
    await setField(ID, 'grossAmount', amount)
    await setField(ID, 'documentNumber', number)
    past.push(ID)
  }

  const D = await upload('insights-D.pdf')       // sample data again: 300 and number TEST1
  const dd = await ready(D)
  const ins = await insightsOf(D)
  check('doc D briefed', dd.insightStatus === 'Done', `${dd.insightStatus} ${dd.insightError || ''}`)
  const amountFlag = ins.find(i => i.code === 'amount')
  check('amount flagged as about 3x the average', !!amountFlag && amountFlag.severity === 'warning' && /3(\.\d+)?x/.test(amountFlag.message), amountFlag && amountFlag.message)
  check('every flag cites a real past document', ins.length > 0 && ins.every(i => past.includes(i.evidence)), ins.map(i => i.evidence).join(','))
  const ev = await api('GET', `/Documents(${ins[0].evidence})`)
  check('the evidence id opens a real document', ev.status === 200 && ev.json.ID === ins[0].evidence)

  const prof = (await profiles())[0]
  check('profile reused, not rebuilt, for a new document', prof.refreshedAt === past.firstRefreshedAt, `${prof.refreshedAt} vs ${past.firstRefreshedAt}`)
  check('profile statistics still follow the new document', prof.docCount === 4 && Number(prof.avgAmount) > 0, `docCount=${prof.docCount} avg=${prof.avgAmount}`)
  check('only one profile for the client', (await profiles()).length === 1)

  // opening or reading a document never starts a run
  const before = (await api('GET', `/Documents(${D})`)).json.insightAt
  await sleep(300)
  await api('GET', `/Documents(${D})`)
  check('re-opening does not run the briefing again', (await api('GET', `/Documents(${D})`)).json.insightAt === before)

  // refresh on demand rebuilds the profile and the briefing
  const r = await api('POST', `/Documents(${D})/ReviewService.refreshClientProfile`, {})
  check('refreshClientProfile works', r.status === 200 && r.json.insightStatus === 'Done', `${r.status}`)
  const prof2 = (await profiles())[0]
  check('refresh rebuilt the profile', prof2.refreshedAt !== prof.refreshedAt && /Returning client/.test(prof2.summary), prof2.summary)

  // read-only: the service has no way to write insights or profiles
  const w = await api('POST', '/Insights', { message: 'x', severity: 'info', evidence: 'x' })
  check('insights cannot be written through the service', w.status >= 400, `status ${w.status}`)

  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
