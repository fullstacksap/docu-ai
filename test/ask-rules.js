'use strict'
/**
 * Ask without an AI model. Needs the server running in mock mode (no LLM key, no AI Core settings):
 *   npm start           then      npm run test:askrules
 */
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'
const J = { 'Content-Type': 'application/json' }
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
const api = async (method, url, body, headers = J) => {
  const res = await fetch(BASE + url, { method, headers, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) })
  const text = await res.text(); let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ask = async q => (await api('POST', '/ask', { question: q })).json

;(async () => {
  // unit level: how questions are read
  const { _read: r } = require('../srv/lib/ask-rules')
  check('reads "waiting to be reviewed" as Extracted', r.statusOf(' how many are waiting to be reviewed? ') === 'Extracted')
  check('reads "submitted"', r.statusOf(' list the submitted documents ') === 'Submitted')
  check('reads a supplier name', r.supplierOf(' documents from ts supply enterprise this month ') === 'ts supply enterprise', r.supplierOf(' documents from ts supply enterprise this month '))
  check('"by supplier" is a grouping, not a supplier called "supplier"', r.supplierOf(' total gross amount by supplier ') === null && r.groupOf(' total gross amount by supplier ') === 'senderName')
  check('reads "this week"', !!r.periodOf(' invoices this week ', new Date('2026-10-21T10:00:00Z')) && r.periodOf(' this week ', new Date('2026-10-21T10:00:00Z')).dateFrom === '2026-10-19')

  // end to end: two uploads (the mock DOX gives each the SAP sample invoice: TS SUPPLY ENTERPRISE, 300 MYR)
  for (const n of ['rules-A', 'rules-B']) {
    const c = await api('POST', '/Documents', { fileName: n + '.pdf', mimeType: 'application/pdf', folder: 'Rules' })
    await api('PUT', `/Documents(${c.json.ID})/content`, Buffer.from(`%PDF-1.4\n% ${n} ${Math.random()}\n%%EOF\n`), { 'Content-Type': 'application/pdf' })
  }
  for (let i = 0; i < 30; i++) {
    const docs = (await api('GET', '/Documents?$filter=folder eq \'Rules\'')).json.value
    if (docs.length >= 2 && docs.every(d => d.status === 'Extracted')) break
    await sleep(500)
  }

  let a = await ask('How many documents are there?')
  check('count: says how many and shows the statuses', /\*\*\d+\*\* documents/.test(a.answer) && /\| Status \| Documents \|/.test(a.answer), a.answer.slice(0, 80))
  a = await ask('How many documents are waiting to be reviewed?')
  check('count by status', /\*\*\d+\*\* documents? with status Extracted/.test(a.answer), a.answer)
  a = await ask('What is the total gross amount by currency?')
  check('total by currency: one line per currency, MYR present', /Currency \| Documents \| Total/.test(a.answer) && /MYR/.test(a.answer), a.answer.slice(0, 120))
  a = await ask('Which supplier has the most documents?')
  check('most documents: names the supplier', /TS SUPPLY ENTERPRISE/.test(a.answer) && /has the most documents/.test(a.answer), a.answer.slice(0, 100))
  a = await ask('Show the latest documents')
  check('list: a table with document links and citations', /\[doc:[0-9a-f-]{36}\]/.test(a.answer) && a.citations.length > 0 && a.citations.every(c => /^[0-9a-f-]{36}$/.test(c.documentId)), JSON.stringify(a.citations).slice(0, 80))
  a = await ask('documents from ts supply enterprise')
  check('list by supplier', /TS SUPPLY ENTERPRISE/.test(a.answer) && /\[doc:/.test(a.answer), a.answer.slice(0, 80))
  a = await ask('documents from nobody at all')
  check('unknown supplier: says nothing was found, invents nothing', /found no documents/.test(a.answer), a.answer)
  a = await ask('what is the meaning of life')
  check('anything else: lists what it can answer', /I answer without an AI model/.test(a.answer) && a.citations.length === 0)
  a = await ask('largest invoice')
  check('largest', /Largest/.test(a.answer) && /300\.00/.test(a.answer), a.answer.slice(0, 100))

  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()
