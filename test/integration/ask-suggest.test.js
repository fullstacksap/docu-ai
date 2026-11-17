'use strict'
/**
 * What the Ask AI screens need from the server to suggest the next question, and the proof that every suggestion
 * shown without an AI model is answered by the rules.
 *   npm run test:integration
 *
 *   - config() says whether an AI model is configured (askModel): with none, the screens offer rule questions only
 *   - a rule answer carries what it understood (intent) and a few facts (facts), so the screen can suggest what to
 *     ask next from data, not by reading the answer text
 *   - a group without a supplier is called "No supplier detected", not "(none)"
 *   - every suggestion app/ui5/webapp/model/askSuggest.js shows with no model is understood by the rules
 *
 * One process (cds.test), an in-memory database, mock DOX (the SAP sample invoice: TS SUPPLY ENTERPRISE, 300 MYR),
 * no SAP, no AI model (the scripted one only where a test switches it on).
 */
const { describe, it, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const ROOT = path.join(__dirname, '../..')
// LLM_MOCK=true: every real model is off; a test switches the scripted one on with llm._setScript
const ENV = {
  STRICT_MODE: '',
  LLM_MOCK: 'true', LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_BASE_URL: '',
  DOX_MODE: '', DOX_URL: '', DOX_CLIENT_ID: '',
  ASK_LIMIT_PER_MIN: '100000',
  ASK_LIMIT_PER_DAY: '100000',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'silent',
  CDS_LOG_LEVELS_ASK: 'silent'
}
const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const rules = require('../../srv/lib/ask-rules')
const llm = require('../../srv/lib/llm-client')
const askModule = require('../../srv/lib/ask')

let suggest
global.sap = { ui: { define: (deps, fn) => { suggest = fn() } } }
require('../../app/ui5/webapp/model/askSuggest.js')
delete global.sap

const BASE = '/odata/v4/review'
const AUTH = { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') }
const call = async (method, url, body, headers = { 'Content-Type': 'application/json' }) => {
  const res = await fetch(test.url + BASE + url, { method, headers: { ...AUTH, ...headers }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const ask = async (question, history) => {
  await ready()
  const r = await call('POST', '/ask', { question, history: history ? JSON.stringify(history) : undefined })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.ok(!r.json.error, r.json.answer)
  return r.json
}
const byRules = q => cds.services.ReviewService.tx({ user: new cds.User({ id: 'alice', roles: ['user'] }) }, tx => rules.answer(tx, q))
const sleep = ms => new Promise(r => setTimeout(r, ms))

// Two extracted documents (TS SUPPLY ENTERPRISE) and one with no file, so no fields and no supplier.
let uploaded
const ready = () => (uploaded ||= upload())
async function upload () {
  const ids = []
  for (const name of ['suggest-A.pdf', 'suggest-B.pdf']) {
    const created = await call('POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Suggest', docType: 'invoice' })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    ids.push(created.json.ID)
    await call('PUT', `/Documents(${created.json.ID})/content`, Buffer.from(`%PDF-1.4\n% ${name}\n%%EOF\n`), { 'Content-Type': 'application/pdf' })
  }
  const bare = await call('POST', '/Documents', { fileName: 'suggest-no-file.pdf', mimeType: 'application/pdf', folder: 'Suggest', docType: 'invoice' })
  assert.equal(bare.status, 201, JSON.stringify(bare.json))
  for (const ID of ids) {
    let doc
    for (let i = 0; i < 75; i++) {
      doc = (await call('GET', `/Documents(${ID})`)).json
      if (doc.status === 'Extracted') break
      await sleep(200)
    }
    assert.equal(doc.status, 'Extracted', `status ${doc.status}`)
  }
}

const HELP = /I answer without an AI model|Follow-up questions need the AI model/
/** Answered by the rules: understood, so no help text and no "follow-up" line. */
async function assertRulesAnswer (question) {
  const a = await byRules(question)
  assert.equal(a.understood, true, `"${question}" is not understood by the rules:\n${a.answer}`)
  assert.doesNotMatch(a.answer, HELP, question)
}

beforeEach(() => { llm._setScript(null); askModule._reset() })
after(() => {
  llm._setScript(null)
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

describe('config() says whether an AI model is configured', () => {
  it('no model: askModel false', async () => {
    const r = await call('GET', '/config()')
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.askModel, false)
  })
  it('a model: askModel true', async () => {
    llm._setScript(() => ({ content: 'hi' }))
    const r = await call('GET', '/config()')
    assert.equal(r.json.askModel, true)
  })
})

describe('a rule answer says what it understood (intent, facts)', () => {
  it('a supplier ranking: intent groups, the group, and the top supplier as the data spells it', async () => {
    const a = await ask('Which supplier has the most documents?')
    assert.equal(a.source, 'rules')
    assert.equal(a.intent, 'groups')
    assert.equal(a.facts.group, 'senderName')
    assert.equal(a.facts.topSupplier, 'TS SUPPLY ENTERPRISE')
  })

  it('the filters, with the supplier as the question spells it and the period as a phrase', async () => {
    const a = await ask('How many documents from TS Supply Enterprise were submitted this week?')
    assert.equal(a.intent, 'count')
    assert.equal(a.facts.supplier, 'TS Supply Enterprise')
    assert.equal(a.facts.status, 'Submitted')
    assert.equal(a.facts.period, 'this week')
    assert.equal(a.facts.topSupplier, null)
  })

  it('a total: the operation and the field', async () => {
    const a = await ask('What is the average net amount by currency?')
    assert.equal(a.intent, 'amount')
    assert.deepEqual([a.facts.op, a.facts.field, a.facts.group], ['avg', 'netAmount', 'currencyCode'])
  })

  it('a question the rules decline: no intent, no facts', async () => {
    const a = await ask('How many invoices did Siti change today')
    assert.equal(a.source, 'rules')
    assert.equal(a.intent ?? null, null)
    assert.equal(a.facts ?? null, null)
  })

  it('a model answer: no intent, no facts (they describe what the rules understood)', async () => {
    llm._setScript(() => ({ content: 'Siti changed **0** invoices today.' }))
    const a = await ask('How many invoices did Siti change today')
    assert.equal(a.source, 'ai')
    assert.equal(a.intent ?? null, null)
    assert.equal(a.facts ?? null, null)
  })

  it('a top supplier is given only when the rules can read its name back in a question', () => {
    const { canName } = rules._read
    assert.equal(canName('TS SUPPLY ENTERPRISE'), true)
    assert.equal(canName('Smith and Sons'), false, '"and" ends a name for the rules')
    assert.equal(canName('Acme (Asia)'), false, 'brackets are not read')
    assert.equal(canName('No supplier detected'), false)
    assert.equal(canName(''), false)
  })
})

describe('no supplier: "No supplier detected", not "(none)"', () => {
  it('in the supplier ranking', async () => {
    const a = await ask('Which supplier has the most documents?')
    assert.match(a.answer, /\| No supplier detected \| 1 \|/, a.answer)
    assert.doesNotMatch(a.answer, /\(none\)/)
  })
  it('in totals by supplier', async () => {
    const a = await ask('What is the total gross amount by supplier?')
    assert.match(a.answer, /No supplier detected/, a.answer)
    assert.doesNotMatch(a.answer, /\(none\)/)
  })
})

describe('every suggestion shown without a model is answered by the rules (understood: true)', () => {
  it('the Home box, for every mix of documents', async () => {
    await ready()
    const doc = (stageKey, extra = {}) => ({ fileName: `x-${stageKey}.pdf`, stageKey, flaggedCount: 0, ...extra })
    const mixes = [[], [doc('review')], [doc('review', { failed: true })], [doc('ready')], [doc('submitted')],
      [doc('review', { flaggedCount: 2 }), doc('review', { failed: true }), doc('ready'), doc('submitted')]]
    const questions = new Set(mixes.flatMap(docs => suggest.forHome({ hasModel: false, docs })))
    for (const q of questions) await assertRulesAnswer(q)
  })

  it('the empty Ask AI page', async () => {
    await ready()
    for (const q of suggest.forEmpty({ hasModel: false })) await assertRulesAnswer(q)
  })

  it('under an answer, for every intent and filter the rules report', async () => {
    await ready()
    const questions = new Set()
    for (const intent of [null, 'amount', 'groups', 'count', 'list']) {
      for (const group of [null, 'senderName', 'currencyCode', 'status']) {
        for (const status of [null, 'Extracted', 'Reviewed', 'Submitted', 'Failed', 'Duplicate', 'Extracting', 'Uploaded']) {
          for (const period of [null, 'today', 'yesterday', 'in the last 7 days', 'this week', 'this month']) {
            for (const supplier of [null, 'TS Supply Enterprise']) {
              for (const op of [null, 'sum', 'avg', 'max', 'min']) {
                const facts = { group, status, period, supplier, op, field: 'grossAmount', topSupplier: group === 'senderName' ? 'TS SUPPLY ENTERPRISE' : null }
                for (const q of suggest.afterAnswer({ hasModel: false, source: 'rules', intent, facts, question: '' })) questions.add(q)
              }
            }
          }
        }
      }
    }
    assert.ok(questions.size > 10, `only ${questions.size} different suggestions`)
    for (const q of questions) await assertRulesAnswer(q)
  })

  it('end to end: ask, take the chips the screen would show, ask those too (two rounds)', async () => {
    const seen = new Set()
    let round = ['Which supplier has the most documents?', 'How many documents are there?', 'What is the total gross amount by currency?',
      'List the documents from TS Supply Enterprise', 'How many documents were submitted this week?', 'Show the latest documents']
    for (let depth = 0; depth < 2; depth++) {
      const next = []
      for (const question of round) {
        if (seen.has(question)) continue
        seen.add(question)
        const a = await ask(question)
        assert.equal(a.source, 'rules', question)
        assert.doesNotMatch(a.answer, HELP, `"${question}" was not answered:\n${a.answer}`)
        next.push(...suggest.afterAnswer({ hasModel: false, source: a.source, intent: a.intent, facts: a.facts, question }))
      }
      round = next
    }
    assert.ok(seen.size > 8, `only ${seen.size} questions asked`)
  })
})

describe('when most documents have no supplier (runs last: adds documents)', () => {
  it('says so, and still names the supplier with the most documents; that one is the top supplier', async () => {
    await ready()
    for (const name of ['suggest-no-file-2.pdf', 'suggest-no-file-3.pdf']) {
      const r = await call('POST', '/Documents', { fileName: name, mimeType: 'application/pdf', folder: 'Suggest', docType: 'invoice' })
      assert.equal(r.status, 201, JSON.stringify(r.json))
    }
    const a = await ask('Which supplier has the most documents?')
    assert.match(a.answer, /^Most documents have \*\*no supplier detected\*\* \(3\)\. Of the suppliers that were read, \*\*TS SUPPLY ENTERPRISE\*\* has the most documents \(2\)\./, a.answer)
    assert.equal(a.facts.topSupplier, 'TS SUPPLY ENTERPRISE', 'not "No supplier detected"')
  })
})
