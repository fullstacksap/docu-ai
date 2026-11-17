'use strict'
/**
 * Ask AI in STRICT_MODE with no AI key: it answers from the documents with the fixed rules (srv/lib/ask-rules.js).
 * STRICT_MODE means "never show sample or fake data". These answers are real data, so strict mode allows them;
 * what it still refuses is the sample extraction, and the test uses exactly that to get a real, failed document.
 *   npm run test:integration
 *
 * One process (cds.test), an in-memory database, no DOX, no SAP, no AI model.
 */
const { describe, it, after } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const ROOT = path.join(__dirname, '../..')
// Empty on purpose: no AI key and no DOX settings, whatever the machine running the test has set.
const ENV = {
  STRICT_MODE: 'true',
  LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_MOCK: '',
  DOX_MODE: '', DOX_URL: '', DOX_CLIENT_ID: '',
  ASK_LIMIT_PER_MIN: '100',   // this file asks more than the default 10 questions a minute
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'silent'
}
const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const BASE = '/odata/v4/review'
const AUTH = { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') }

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
const NOT_REAL = /mock mode|canned|not switched on|sample/i

after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

describe('Ask AI in STRICT_MODE without an AI key', () => {
  let ID

  it('answers instead of refusing, and says so when there is nothing yet', async () => {
    const a = await ask('How many documents are there?')
    assert.ok(!a.error, a.answer)
    assert.equal(a.answer, 'There are no documents yet.')
    assert.deepEqual([a.citations, a.cards, a.actions], [[], [], []])
  })

  it('strict mode still refuses the sample extraction: the upload fails and no fields are made up', async () => {
    const created = await call('POST', '/Documents', { fileName: 'strict-ask.pdf', mimeType: 'application/pdf', folder: 'Strict', docType: 'invoice' })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    ID = created.json.ID
    await call('PUT', `/Documents(${ID})/content`, Buffer.from('%PDF-1.4\n% strict ask\n%%EOF\n'), { 'Content-Type': 'application/pdf' })
    let doc
    for (let i = 0; i < 75; i++) {
      doc = (await call('GET', `/Documents(${ID})`)).json
      if (doc.status === 'Failed') break
      await sleep(200)
    }
    assert.equal(doc.status, 'Failed', `status ${doc.status}`)
    const fields = (await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID}`)).json.value
    assert.equal(fields.length, 0)
  })

  it('counts what is really in the database', async () => {
    const all = await ask('How many documents are there?')
    assert.match(all.answer, /There is \*\*1\*\* document\./)
    assert.match(all.answer, /\| Failed \| 1 \|/)
    const failed = await ask('How many documents failed?')
    assert.match(failed.answer, /\*\*1\*\* document with status Failed/)
    const waiting = await ask('How many documents are waiting to be reviewed?')
    assert.match(waiting.answer, /\*\*0\*\* documents with status Extracted/)
  })

  it('lists the real document and cites it', async () => {
    const a = await ask('List the failed documents')
    assert.ok(a.answer.includes(`[doc:${ID}]`), a.answer)
    assert.deepEqual(a.citations, [{ documentId: ID, label: 'strict-ask.pdf' }])
  })

  it('invents no amounts: there are no extracted fields, so there is no total', async () => {
    const a = await ask('What is the total gross amount by currency?')
    assert.match(a.answer, /\| No currency detected \| 1 \| - \|/)   // one document, no currency, no amount
    assert.doesNotMatch(a.answer, /MYR|300\.00/)             // the sample invoice's values
  })

  it('says what it can answer when it does not understand the question', async () => {
    const a = await ask('what is the meaning of life')
    assert.match(a.answer, /I answer without an AI model/)
    assert.deepEqual(a.citations, [])
  })

  it('never returns the canned mock answer or a refusal', async () => {
    for (const q of ['How many documents are there?', 'Show the latest documents', 'largest invoice', 'hello']) {
      const a = await ask(q)
      assert.ok(!a.error, `${q}: ${a.answer}`)
      assert.doesNotMatch(a.answer, NOT_REAL, q)
    }
  })
})
