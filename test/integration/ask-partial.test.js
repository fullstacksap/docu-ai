'use strict'
/**
 * Ask by rules (srv/lib/ask-rules.js) must understand the WHOLE question before it answers.
 *   npm run test:integration
 *
 * Production, Ask AI running on the rules: "How many invoices did Siti change today" was answered with the number of
 * documents uploaded today. The rules had recognised "how many" and "today", ignored "did Siti change", and gave a
 * confident answer to a different question. A wrong answer that looks right is worse than no answer.
 *
 * Three groups:
 *   1. questions the rules only partly understand: they must say so (the help text), with no number and no document
 *   2. questions that were answered wrongly for the same reason, and can be answered correctly
 *   3. every question that was answered correctly before: unchanged
 *
 * One process (cds.test), an in-memory database, mock DOX (the SAP sample invoice: TS SUPPLY ENTERPRISE, 300 MYR),
 * no SAP, no AI model.
 */
const { describe, it, after } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const ROOT = path.join(__dirname, '../..')
// Empty on purpose: no AI key and no DOX settings, whatever the machine running the test has set.
const ENV = {
  STRICT_MODE: '',
  LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_MOCK: '', LLM_BASE_URL: '',
  DOX_MODE: '', DOX_URL: '', DOX_CLIENT_ID: '',
  ASK_LIMIT_PER_MIN: '1000',
  ASK_LIMIT_PER_DAY: '1000',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'silent',
  CDS_LOG_LEVELS_ASK: 'silent'
}
const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const rules = require('../../srv/lib/ask-rules')
const BASE = '/odata/v4/review'
const AUTH = { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') }

const call = async (method, url, body, headers = { 'Content-Type': 'application/json' }) => {
  const res = await fetch(test.url + BASE + url, { method, headers: { ...AUTH, ...headers }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const ask = async question => {
  await ready()
  const r = await call('POST', '/ask', { question })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.ok(!r.json.error, r.json.answer)
  return r.json
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const HELP = /I answer without an AI model/
/** Not answered: the help text, no number in bold, no table, no document. */
const assertNotAnswered = (a, question) => {
  assert.match(a.answer, HELP, `"${question}" was answered:\n${a.answer}`)
  const before = a.answer.split('I answer without an AI model')[0]
  assert.doesNotMatch(before, /\*\*\d+\*\*|\| --- \||\[doc:/, `"${question}" gave data before the help text:\n${a.answer}`)
  assert.deepEqual(a.citations, [], question)
}
const assertAnswered = (a, question) => assert.doesNotMatch(a.answer, HELP, `"${question}" was not answered:\n${a.answer}`)

// Two documents uploaded today; the mock DOX reads each as the SAP sample invoice. Uploaded by the first test that
// needs them (the server of cds.test is not up yet when a top-level before() runs).
const IDS = []
let uploaded
const ready = () => (uploaded ||= upload())
async function upload () {
  for (const name of ['partial-A.pdf', 'partial-B.pdf']) {
    const created = await call('POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Partial', docType: 'invoice' })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    IDS.push(created.json.ID)
    await call('PUT', `/Documents(${created.json.ID})/content`, Buffer.from(`%PDF-1.4\n% ${name}\n%%EOF\n`), { 'Content-Type': 'application/pdf' })
  }
  for (const ID of IDS) {
    let doc
    for (let i = 0; i < 75; i++) {
      doc = (await call('GET', `/Documents(${ID})`)).json
      if (doc.status === 'Extracted') break
      await sleep(200)
    }
    assert.equal(doc.status, 'Extracted', `status ${doc.status}`)
  }
}
after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

describe('1. A question the rules only partly understand is not answered', () => {
  // question -> the part the rules have no way to answer
  const PARTLY = {
    // who did something: the rules know nothing about people
    'How many invoices did Siti change today': 'what a person changed',
    'How many invoices did Siti change today?': 'the same, with a question mark',
    'how many documents did siti upload this week': 'what a person uploaded',
    'Which documents did Siti submit this week?': 'what a person submitted',
    'Show the documents uploaded by Siti': 'who uploaded',
    'List the invoices changed today': 'changed, not uploaded',
    'How many documents were edited this month?': 'edited',
    'What is the total gross amount of the invoices Siti approved this month?': 'approved by a person',
    // a document type the rules cannot filter on
    'How many purchase orders are there?': 'a document type',
    'List the payment advices from today': 'a document type',
    // the opposite of a status, or two statuses
    'How many documents are not submitted?': 'a negation',
    'How many documents were submitted or failed?': 'two statuses',
    'List the documents that are not failed': 'a negation',
    // a condition on an amount or a number
    'List the documents over 1000 MYR': 'an amount condition',
    'How many invoices are above 500?': 'an amount condition',
    'Show the top 5 documents': 'a number of rows',
    // a period the rules do not know
    'Show the documents from the last 30 days': 'an unknown period',
    'How many documents last month?': 'an unknown period',
    'How many documents in October?': 'a month',
    'How many documents today and yesterday?': 'two periods',
    // two things at once
    'Largest and smallest invoice': 'two calculations',
    'Total gross and net amount by currency': 'two fields',
    // a count and an amount mixed up
    'How many documents have a gross amount?': 'a count with an amount condition',
    // a status word at the end of a supplier name: part of the name, or the status?
    'Show the documents from TS Supply Enterprise submitted': 'status or name',
    'Show the documents from Express Processing': 'status or name',
    // something else entirely tacked on
    'How many documents are there and why did the last one fail?': 'a second question',
    'Show the latest documents and email them to me': 'an action'
  }
  for (const [question, why] of Object.entries(PARTLY)) {
    it(`"${question}" (${why})`, async () => assertNotAnswered(await ask(question), question))
  }

  it('says which part it did not understand', async () => {
    const a = await ask('How many invoices did Siti change today')
    assert.match(a.answer.split('I answer without an AI model')[0], /siti/i, a.answer)
    assert.match(a.answer.split('I answer without an AI model')[0], /change/i, a.answer)
  })

  it('tells the caller that it did not understand, so a later tier (an AI model) can take over', async () => {
    await ready()
    const run = q => cds.services.ReviewService.tx({ user: new cds.User({ id: 'alice', roles: ['user'] }) }, tx => rules.answer(tx, q))
    assert.equal((await run('How many invoices did Siti change today')).understood, false)
    assert.equal((await run('what is the meaning of life')).understood, false)
    assert.equal((await run('How many documents are there?')).understood, true)
  })
})

describe('2. Questions that were answered wrongly for the same reason, and can be answered correctly', () => {
  it('"How many documents are there in total?" counts documents; it does not add up amounts', async () => {
    const a = await ask('How many documents are there in total?')
    assertAnswered(a, 'in total')
    assert.match(a.answer, /There are \*\*2\*\* documents\./, a.answer)
    assert.doesNotMatch(a.answer, /gross amount|600\.00/, a.answer)
  })

  it('"Show the documents from today" lists today\'s documents; "today" is not a supplier', async () => {
    const a = await ask('Show the documents from today')
    assertAnswered(a, 'from today')
    for (const ID of IDS) assert.ok(a.answer.includes(`[doc:${ID}]`), a.answer)
    assert.doesNotMatch(a.answer, /from "today"/, a.answer)
  })

  it('"Show the documents from yesterday" says there are none; "yesterday" is not a supplier', async () => {
    const a = await ask('Show the documents from yesterday')
    assert.match(a.answer, /I found no documents yesterday\./, a.answer)
  })

  it('"How many documents were uploaded today?" counts today\'s documents; "uploaded" is not the status Uploaded', async () => {
    const a = await ask('How many documents were uploaded today?')
    assertAnswered(a, 'uploaded today')
    assert.match(a.answer, /\*\*2\*\* documents today\./, a.answer)
  })
})

describe('3. Everything that was answered correctly before is answered the same way', () => {
  const both = a => IDS.every(ID => a.answer.includes(`[doc:${ID}]`))
  const KEPT = {
    // test/ask-rules.js
    'How many documents are there?': a => /There are \*\*2\*\* documents\./.test(a.answer) && /\| Extracted \| 2 \|/.test(a.answer),
    'How many documents are waiting to be reviewed?': a => /\*\*2\*\* documents with status Extracted/.test(a.answer),
    'What is the total gross amount by currency?': a => /\| MYR \| 2 \| 600\.00 \|/.test(a.answer),
    'Which supplier has the most documents?': a => /\*\*TS SUPPLY ENTERPRISE\*\* has the most documents \(2\)/.test(a.answer),
    'Show the latest documents': a => both(a) && a.citations.length === 2,
    'documents from ts supply enterprise': a => both(a) && /from "ts supply enterprise"/.test(a.answer),
    'documents from nobody at all': a => /I found no documents from "nobody at all"\./.test(a.answer),
    'largest invoice': a => /\*\*Largest gross amount\*\*/.test(a.answer) && /300\.00/.test(a.answer),
    // test/integration/ask-strict.test.js and ask-filters.test.js
    'How many documents failed?': a => /\*\*0\*\* documents with status Failed/.test(a.answer),
    'List the failed documents': a => /I found no documents with status Failed\./.test(a.answer),
    'How many documents this month?': a => /\*\*2\*\* documents this month\./.test(a.answer),
    'Show the documents today': a => both(a),
    'What is the total gross amount this month?': a => /\| MYR \| 2 \| 600\.00 \|/.test(a.answer) && /this month/.test(a.answer),
    // test/access.js
    'List my documents': a => both(a),
    // the suggestions under the question box (app/ui5/webapp/model/chatbot.js)
    'Which documents are still waiting to be reviewed?': a => both(a) && /with status Extracted/.test(a.answer),
    'List the documents that were submitted': a => /I found no documents with status Submitted\./.test(a.answer),
    // the wordings the help text itself offers
    'Total net amount by supplier': a => /\*\*Total net amount\*\*/.test(a.answer) && /TS SUPPLY ENTERPRISE/.test(a.answer),
    'Average invoice': a => /\*\*Average gross amount\*\*/.test(a.answer) && /300\.00/.test(a.answer),
    'documents by supplier': a => /\| TS SUPPLY ENTERPRISE \| 2 \|/.test(a.answer),
    'How many documents in the last 7 days?': a => /\*\*2\*\* documents in the last 7 days\./.test(a.answer),
    'Show the documents from TS Supply Enterprise this week': a => both(a) && /this week/.test(a.answer),
    // ordinary variations of the above
    'how many invoices are there': a => /There are \*\*2\*\* documents\./.test(a.answer),
    'Please show me the latest documents': a => both(a),
    'How many documents do we have?': a => /There are \*\*2\*\* documents\./.test(a.answer),
    'How many documents from TS Supply Enterprise are waiting to be reviewed?': a => /\*\*2\*\* documents with status Extracted from "ts supply enterprise"/.test(a.answer),
    'What is the smallest net amount by currency?': a => /\*\*Smallest net amount\*\*/.test(a.answer)
  }
  for (const [question, right] of Object.entries(KEPT)) {
    it(`"${question}"`, async () => {
      const a = await ask(question)
      assertAnswered(a, question)
      assert.ok(right(a), a.answer)
    })
  }

  it('a question it does not understand at all still gets the plain help text', async () => {
    for (const q of ['what is the meaning of life', 'hello']) {
      const a = await ask(q)
      assert.match(a.answer, /^I answer without an AI model/, a.answer)
      assert.deepEqual(a.citations, [])
    }
  })
})
