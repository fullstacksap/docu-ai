'use strict'
/**
 * The filters of the Ask tools (srv/lib/ask-tools.js): every combination has to build a valid query.
 *   npm run test:integration
 *
 * Production, Ask AI running on the rules: "how many documents this month" answered with an error, and the log said
 *   tool searchDocuments args=[dateFrom,dateTo] rows=0 error=Unexpected use of .and() without prior .where()
 * A search with only a date range (or only a text) built an invalid query. Both ways into the tools are checked:
 * the rules (no AI key) and a tool call from the AI model. The model here is a small fake on localhost that asks
 * for searchDocuments with only dateFrom and dateTo, so no AI service is called.
 *
 * One process (cds.test), an in-memory database, mock DOX (the SAP sample invoice), no SAP.
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const path = require('path')

const ROOT = path.join(__dirname, '../..')
// Empty on purpose: no AI key and no DOX settings, whatever the machine running the test has set.
const ENV = {
  STRICT_MODE: '',
  LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_MOCK: '', LLM_BASE_URL: '',
  DOX_MODE: '', DOX_URL: '', DOX_CLIENT_ID: '',
  ASK_LIMIT_PER_MIN: '100',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'silent',
  CDS_LOG_LEVELS_ASK: 'silent'
}
const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const tools = require('../../srv/lib/ask-tools')
const BASE = '/odata/v4/review'
const AUTH = { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') }
const FILE = 'filters-invoice.pdf'

const call = async (method, url, body, headers = { 'Content-Type': 'application/json' }) => {
  const res = await fetch(test.url + BASE + url, { method, headers: { ...AUTH, ...headers }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const ask = async question => {
  const r = await call('POST', '/ask', { question })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  return r.json
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
const TODAY = day(0); const YESTERDAY = day(-1); const TOMORROW = day(1)

// A tool call the way ask.js makes it, as a user of the service (the tools read through the service, not the database).
const tool = (name, args) => cds.services.ReviewService.tx({ user: new cds.User({ id: 'alice', roles: ['user'] }) }, tx => tools.run(tx, name, args))

// Every subset of these filters: 16 combinations, from none to all four. Each one matches the uploaded document.
const PARTS = {
  status: { status: 'Extracted' },
  dates: { dateFrom: YESTERDAY, dateTo: TOMORROW },
  text: { text: 'filters-inv' },
  supplier: { supplierOrCustomer: 'ts supply' }
}
const COMBINATIONS = []
for (let bits = 0; bits < 16; bits++) {
  const names = Object.keys(PARTS).filter((_, i) => bits & (1 << i))
  COMBINATIONS.push({ label: names.join(' + ') || 'no filter at all', filter: Object.assign({}, ...names.map(n => PARTS[n])) })
}

// The one document every check looks for. Uploaded once, by the first suite that runs (the server is up by then).
let ID
let uploaded
const ready = () => (uploaded ||= upload())
async function upload () {
  const created = await call('POST', '/Documents', { fileName: FILE, mimeType: 'application/pdf', folder: 'Filters', docType: 'invoice' })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  ID = created.json.ID
  await call('PUT', `/Documents(${ID})/content`, Buffer.from('%PDF-1.4\n% ask filters\n%%EOF\n'), { 'Content-Type': 'application/pdf' })
  let doc
  for (let i = 0; i < 75; i++) {
    doc = (await call('GET', `/Documents(${ID})`)).json
    if (doc.status === 'Extracted') break
    await sleep(200)
  }
  assert.equal(doc.status, 'Extracted', `status ${doc.status}`)
}
after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

describe('Ask by rules (no AI key): a question with only a period', () => {
  before(ready)
  it('"How many documents this month?" gives the count, not an error', async () => {
    const a = await ask('How many documents this month?')
    assert.ok(!a.error, a.answer)
    assert.equal(a.answer, '**1** document this month.')
  })
  it('"Show the documents from today" lists the document', async () => {
    const a = await ask('Show the documents today')
    assert.ok(!a.error, a.answer)
    assert.ok(a.answer.includes(`[doc:${ID}]`), a.answer)
  })
  it('"Total gross amount this month" adds it up', async () => {
    const a = await ask('What is the total gross amount this month?')
    assert.ok(!a.error, a.answer)
    assert.match(a.answer, /\| MYR \| 1 \| 300\.00 \|/)
  })
})

describe('Ask with an AI model: a tool call with only dateFrom and dateTo', () => {
  let llm; const seen = []
  before(async () => {
    await ready()
    // An OpenAI-compatible chat endpoint on localhost. First turn: call searchDocuments with a date range only.
    // Second turn: it has the tool result; it answers, and the test reads what the tool told the model.
    llm = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const { messages } = JSON.parse(body)
        const last = messages[messages.length - 1]
        const message = last.role === 'tool'
          ? (seen.push(JSON.parse(last.content)), { role: 'assistant', content: 'done' })
          : { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'searchDocuments', arguments: JSON.stringify({ dateFrom: YESTERDAY, dateTo: TOMORROW }) } }] }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message }] }))
      })
    })
    await new Promise(resolve => llm.listen(0, '127.0.0.1', resolve))
    process.env.LLM_BASE_URL = `http://127.0.0.1:${llm.address().port}`
    process.env.LLM_API_KEY = 'not-a-real-key'   // only switches ask.js to the model path; it goes to the fake above
  })
  after(async () => {
    process.env.LLM_API_KEY = ''; process.env.LLM_BASE_URL = ''
    await new Promise(resolve => llm.close(resolve))
  })

  it('the model gets the documents back, not a query error', async () => {
    const a = await ask('How many documents were uploaded in the last days?')
    assert.ok(!a.error, a.answer)
    assert.equal(seen.length, 1, 'the fake model received one tool result')
    assert.equal(seen[0].error, undefined, `tool error: ${seen[0].error}`)
    assert.equal(seen[0].total, 1)
    assert.equal(seen[0].documents[0].id, ID)
  })
})

describe('searchDocuments: any combination of filters', () => {
  before(ready)
  for (const { label, filter } of COMBINATIONS) {
    it(label, async () => {
      const out = await tool('searchDocuments', filter)
      assert.equal(out.error, undefined, `tool error: ${out.error}`)
      assert.equal(out.result.total, 1)
      assert.equal(out.result.documents[0].id, ID)
    })
  }
  it('a date range still filters: nothing was uploaded yesterday, nothing from tomorrow on', async () => {
    const past = await tool('searchDocuments', { dateFrom: YESTERDAY, dateTo: YESTERDAY })
    const future = await tool('searchDocuments', { dateFrom: TOMORROW })
    assert.deepEqual([past.error, past.result?.total, future.error, future.result?.total], [undefined, 0, undefined, 0])
  })
  it('one end of the range is enough', async () => {
    const from = await tool('searchDocuments', { dateFrom: TODAY })
    const to = await tool('searchDocuments', { dateTo: TODAY })
    assert.deepEqual([from.error, from.result?.total, to.error, to.result?.total], [undefined, 1, undefined, 1])
  })
  it('a text that matches no file name finds nothing', async () => {
    const out = await tool('searchDocuments', { text: 'no-such-file' })
    assert.deepEqual([out.error, out.result?.total], [undefined, 0])
  })
})

describe('aggregateFields: any combination of filters (it finds documents the same way)', () => {
  before(ready)
  for (const { label, filter } of COMBINATIONS) {
    it(label, async () => {
      const out = await tool('aggregateFields', { field: 'grossAmount', operation: 'sum', groupBy: 'currencyCode', filter })
      assert.equal(out.error, undefined, `tool error: ${out.error}`)
      assert.deepEqual(out.result.rows, [{ group: 'MYR', documents: 1, withValue: 1, result: 300 }])
    })
  }
  it('works with no filter object at all', async () => {
    const out = await tool('aggregateFields', { field: 'grossAmount', operation: 'count' })
    assert.equal(out.error, undefined, `tool error: ${out.error}`)
    assert.equal(out.result.rows[0].documents, 1)
  })
})

describe('getHistory: any combination of filters', () => {
  // the person filter is tried with whoever the history says uploaded the document
  let who
  before(async () => {
    await ready()
    const all = await tool('getHistory', { documentId: ID })
    who = all.result.entries.find(e => e.what === 'Uploaded').login
    assert.ok(who, 'the upload is in the history, with a user')
  })
  const dates = { dateFrom: YESTERDAY, dateTo: TOMORROW }
  const cases = () => ({
    'no filter at all': {},
    'dates only': dates,
    'document only': { documentId: ID },
    'person only': { person: who },
    'document + dates': { documentId: ID, ...dates },
    'dates + person': { ...dates, person: who },
    'document + dates + person': { documentId: ID, ...dates, person: who },
    'from date only': { dateFrom: TODAY },
    'to date only': { dateTo: TODAY }
  })
  for (const label of Object.keys(cases())) {
    it(label, async () => {
      const out = await tool('getHistory', cases()[label])
      assert.equal(out.error, undefined, `tool error: ${out.error}`)
      assert.ok(out.result.total >= 1, `entries: ${out.result.total}`)
      assert.ok(out.result.entries.every(e => e.documentId === ID))
    })
  }
  it('a date range still filters: no history from tomorrow on', async () => {
    const out = await tool('getHistory', { dateFrom: TOMORROW })
    assert.deepEqual([out.error, out.result?.total], [undefined, 0])
  })
})
