'use strict'
/**
 * Ask AI in two tiers (build step 3, docs/agent-plan.md section 8):
 *   1. the rules (srv/lib/ask-rules.js) answer every question they fully understand, model or no model, chat or no chat
 *   2. the AI model answers what the rules decline. In a chat (there is history), a question the rules decline is a
 *      follow-up: it goes to the model with the history; without a model, the reply says that follow-ups need it
 *   npm run test:integration
 *
 * The model is the scripted one of srv/lib/llm-client.js (LLM_MOCK=true plus a script): no AI service is called.
 * One process (cds.test), an in-memory database, no DOX documents needed, no SAP.
 */
const { describe, it, beforeEach, after } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const ROOT = path.join(__dirname, '../..')
// LLM_MOCK=true: every real model is off; a test switches the scripted one on with llm._setScript
const ENV = {
  STRICT_MODE: '',
  LLM_MOCK: 'true', LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_BASE_URL: '',
  DOX_MODE: '', DOX_URL: '', DOX_CLIENT_ID: '',
  ASK_LIMIT_PER_MIN: '1000',
  ASK_LIMIT_PER_DAY: '1000',
  ASK_MODEL_PAUSE_MS: '400',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'silent',
  CDS_LOG_LEVELS_ASK: 'silent'
}
const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const llm = require('../../srv/lib/llm-client')
const askModule = require('../../srv/lib/ask')
const BASE = '/odata/v4/review'
const AUTH = { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') }

const call = async (method, url, body) => {
  const res = await fetch(test.url + BASE + url, { method, headers: { ...AUTH, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const ask = async (question, history) => {
  const r = await call('POST', '/ask', { question, ...(history ? { history: JSON.stringify(history) } : {}) })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  return r.json
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const HELP = /I answer without an AI model/
const HISTORY = [
  { role: 'user', content: 'List the documents from TS Supply Enterprise' },
  { role: 'assistant', content: 'There are 2 documents from TS Supply Enterprise.' }
]

/** A scripted model that records every call. reply(params, n) -> what the model "says" on call n. */
function model (reply = () => ({ content: 'The model answered.' })) {
  const calls = []
  llm._setScript(params => { calls.push(params); return reply(params, calls.length) })
  return calls
}
/** No model at all. */
const noModel = () => llm._setScript(null)
const lastUser = params => params.messages.filter(m => m.role === 'user').pop()?.content

beforeEach(() => { noModel(); if (askModule._reset) askModule._reset() })
after(() => {
  noModel()
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

describe('Tier 1: the rules answer what they understand, even when there is a model', () => {
  it('a question the rules understand: answered by rules, the model is never asked', async () => {
    const calls = model()
    const a = await ask('How many documents are there?')
    assert.equal(a.answer, 'There are no documents yet.')
    assert.equal(a.source, 'rules')
    assert.ok(!a.error)
    assert.equal(calls.length, 0, 'the model was asked')
  })

  it('...also inside a chat, when the question does not refer back', async () => {
    const calls = model()
    const a = await ask('How many documents failed?', HISTORY)
    assert.match(a.answer, /\*\*0\*\* documents with status Failed/)
    assert.equal(a.source, 'rules')
    assert.equal(calls.length, 0, 'the model was asked')
  })

  it('without a model: answered by rules, marked as such', async () => {
    const a = await ask('How many documents are there?')
    assert.equal(a.source, 'rules')
    assert.equal(a.answer, 'There are no documents yet.')
  })
})

describe('Tier 2: what the rules decline goes to the model', () => {
  it('a question the rules only partly understand: the model answers it, with the tools', async () => {
    const calls = model((params, n) => n === 1
      ? { toolCalls: [{ name: 'getHistory', arguments: { person: 'siti' } }] }
      : { content: 'Siti changed **0** invoices today.' })
    const a = await ask('How many invoices did Siti change today')
    assert.equal(a.answer, 'Siti changed **0** invoices today.')
    assert.equal(a.source, 'ai')
    assert.ok(!a.error)
    assert.equal(calls.length, 2)
    assert.equal(lastUser(calls[0]), 'How many invoices did Siti change today')
    assert.ok(calls[0].tools.some(t => t.function.name === 'getHistory'), 'the model got the tools')
    const toolResult = calls[1].messages.find(m => m.role === 'tool')
    assert.ok(toolResult && !/"error"/.test(toolResult.content), toolResult && toolResult.content)
  })

  it('a question the rules do not understand at all: the model answers it', async () => {
    const calls = model(() => ({ content: 'I can only help with your documents.' }))
    const a = await ask('what is the meaning of life')
    assert.equal(a.answer, 'I can only help with your documents.')
    assert.equal(a.source, 'ai')
    assert.equal(calls.length, 1)
  })

  it('without a model: the rules\' own reply (as before)', async () => {
    const a = await ask('How many invoices did Siti change today')
    assert.match(a.answer, /I understood only part of this question/)
    assert.match(a.answer, HELP)
    assert.equal(a.source, 'rules')
    assert.ok(!a.error)
  })
})

describe('Follow-up questions', () => {
  it('with a model: a question the rules decline in a chat goes to the model with the chat history', async () => {
    const calls = model(() => ({ content: 'Of those, **0** failed.' }))
    const a = await ask('And how many of those failed?', HISTORY)
    assert.equal(a.answer, 'Of those, **0** failed.')
    assert.equal(a.source, 'ai')
    assert.equal(calls.length, 1)
    const sent = calls[0].messages.map(m => m.content)
    assert.ok(sent.includes(HISTORY[0].content) && sent.includes(HISTORY[1].content), 'the history was not sent')
  })

  it('without a model: says that follow-ups need the AI model, then the help text', async () => {
    for (const q of ['And how many of those failed?', 'Show them', 'what about this month?', 'Which of these are from TS Supply Enterprise?']) {
      const a = await ask(q, HISTORY)
      assert.match(a.answer, /^Follow-up questions need the AI model\. Please ask the full question/, `${q}: ${a.answer}`)
      assert.match(a.answer, HELP, q)
      assert.equal(a.source, 'rules', q)
      assert.ok(!a.error, q)
      assert.deepEqual([a.citations, a.cards, a.actions], [[], [], []], q)
    }
  })

  it('without a model and without history the same words are not a follow-up (nothing to refer back to)', async () => {
    const a = await ask('Show them')
    assert.doesNotMatch(a.answer, /Follow-up questions/)
    assert.match(a.answer, HELP)
  })

  // The rules always go first, also in a chat. A follow-up is a question the rules decline while there is a history.
  it('in a chat the rules still answer what they understand: "documents from IT Solutions" (a name with "it" in it)', async () => {
    const calls = model()
    const a = await ask('documents from IT Solutions', HISTORY)
    assert.equal(a.source, 'rules')
    assert.match(a.answer, /I found no documents from "it solutions"\./, a.answer)
    assert.equal(calls.length, 0, 'the model was asked')
    noModel()
    const b = await ask('documents from IT Solutions', HISTORY)
    assert.equal(b.source, 'rules')
    assert.match(b.answer, /I found no documents from "it solutions"\./, b.answer)
  })

  for (const q of ['and last month?', 'show me those from last week']) {
    it(`"${q}" in a chat is a follow-up: to the model with the history; without a model, the follow-up line`, async () => {
      const calls = model(() => ({ content: 'The model answered the follow-up.' }))
      const a = await ask(q, HISTORY)
      assert.equal(a.source, 'ai', a.answer)
      assert.equal(a.answer, 'The model answered the follow-up.')
      assert.equal(calls.length, 1)
      assert.ok(calls[0].messages.some(m => m.content === HISTORY[0].content), 'the history was not sent')
      assert.equal(lastUser(calls[0]), q)

      noModel()
      const b = await ask(q, HISTORY)
      assert.match(b.answer, /^Follow-up questions need the AI model\. Please ask the full question/, b.answer)
      assert.match(b.answer, HELP)
      assert.equal(b.source, 'rules')
      assert.ok(!b.error)
    })
  }

  it('which questions in a chat end up as follow-ups (without a model: the follow-up line), and which the rules answer', async () => {
    const followUps = ['And how many of those failed?', 'and this month?', 'What about last week?', 'how about the submitted ones',
      'Show them', 'Which of these are from TS Supply Enterprise?', 'only the failed ones', 'the second one', 'Why did it fail?',
      'Same for this month', 'Also the submitted ones', 'Show me the previous one again', 'and the rest?', 'Sort them by amount']
    const answered = ['How many documents are there?', 'How many documents failed?', 'List the failed documents',
      'Which supplier has the most documents?', 'What is the total gross amount this month?', 'Show the documents from today',
      'Show the latest documents', 'documents from ts supply enterprise', 'largest invoice',
      'Which documents are still waiting to be reviewed?']
    for (const q of followUps) {
      const a = await ask(q, HISTORY)
      assert.match(a.answer, /^Follow-up questions need the AI model/, `should be a follow-up: ${q}\n${a.answer}`)
    }
    for (const q of answered) {
      const a = await ask(q, HISTORY)
      assert.doesNotMatch(a.answer, /Follow-up questions|I answer without an AI model/, `should be answered by the rules: ${q}\n${a.answer}`)
      assert.equal(a.source, 'rules', q)
    }
  })
})

describe('The model is configured but does not answer', () => {
  const down = (kind, message) => () => { throw new llm.LlmError(message, kind) }

  it('not reachable: the rules\' reply with one line saying the model is not available, not an error', async () => {
    const calls = model(down('unreachable', 'The AI service could not be reached.'))
    const a = await ask('How many invoices did Siti change today')
    assert.match(a.answer, /^The AI model is not available right now/, a.answer)
    assert.match(a.answer, /I understood only part of this question/)
    assert.match(a.answer, HELP)
    assert.equal(a.source, 'rules')
    assert.ok(!a.error, a.answer)
    assert.equal(calls.length, 1)
  })

  it('...then it is not asked again for a while (ASK_MODEL_PAUSE_MS), and the rules keep answering', async () => {
    const calls = model(down('not-running', 'The AI model is not running: SAP AI Core has no running deployment with this id.'))
    await ask('what is the meaning of life')
    const again = await ask('who changed the amount of the last invoice')
    assert.match(again.answer, /^The AI model is not available right now/)
    assert.equal(calls.length, 1, 'the model was asked during the pause')
    const ruled = await ask('How many documents are there?')
    assert.equal(ruled.source, 'rules')
    assert.equal(ruled.answer, 'There are no documents yet.')

    await sleep(500)
    llm._setScript(() => { calls.push('after'); return { content: 'Back again.' } })
    const back = await ask('what is the meaning of life')
    assert.equal(back.answer, 'Back again.')
    assert.equal(back.source, 'ai')
  })

  it('a follow-up while the model is not available: says so, then the help text', async () => {
    model(down('timeout', 'The AI service took too long to answer.'))
    const a = await ask('And how many of those failed?', HISTORY)
    assert.match(a.answer, /^Follow-up questions need the AI model, which is not available right now\. Please ask the full question/, a.answer)
    assert.match(a.answer, HELP)
    assert.ok(!a.error)
  })

  it('busy (429): says it is not available, but does not pause', async () => {
    const calls = model((params, n) => { if (n === 1) throw new llm.LlmError('The AI model is busy. Try again in a moment.', 'busy'); return { content: 'Now it works.' } })
    const a = await ask('what is the meaning of life')
    assert.match(a.answer, /^The AI model is not available right now/)
    const b = await ask('what is the meaning of life')
    assert.equal(b.answer, 'Now it works.')
    assert.equal(calls.length, 2)
  })

  it('any other model error is still shown as an error, as before (and does not pause)', async () => {
    const calls = model((params, n) => { if (n === 1) throw new llm.LlmError('SAP AI Core did not accept the sign-in (401). Check the AI Core settings and the resource group.', 'refused'); return { content: 'ok' } })
    const a = await ask('what is the meaning of life')
    assert.equal(a.error, true)
    assert.match(a.answer, /^The AI could not answer: SAP AI Core did not accept the sign-in/)
    assert.equal(a.source, 'ai')
    const b = await ask('what is the meaning of life')
    assert.equal(b.answer, 'ok')
    assert.equal(calls.length, 2)
  })
})

describe('Limits', () => {
  it('the daily limit counts only the questions the model answers', async () => {
    process.env.ASK_LIMIT_PER_DAY = '2'
    try {
      const calls = model(() => ({ content: 'model' }))
      for (let i = 0; i < 4; i++) assert.equal((await ask('How many documents are there?')).source, 'rules')
      assert.equal((await ask('what is the meaning of life')).source, 'ai')
      assert.equal((await ask('what is the meaning of life')).source, 'ai')
      const over = await call('POST', '/ask', { question: 'what is the meaning of life' })
      assert.equal(over.status, 429, JSON.stringify(over.json))
      assert.match(JSON.stringify(over.json), /daily limit/)
      assert.equal(calls.length, 2)
      const still = await ask('How many documents are there?')
      assert.equal(still.source, 'rules', 'the rules stopped answering after the daily limit')
    } finally { process.env.ASK_LIMIT_PER_DAY = '1000' }
  })

  it('the per-minute limit covers both tiers', async () => {
    process.env.ASK_LIMIT_PER_MIN = '3'
    try {
      model(() => ({ content: 'model' }))
      await ask('How many documents are there?')
      await ask('what is the meaning of life')
      await ask('How many documents are there?')
      const over = await call('POST', '/ask', { question: 'How many documents are there?' })
      assert.equal(over.status, 429, JSON.stringify(over.json))
      assert.match(JSON.stringify(over.json), /too fast/)
    } finally { process.env.ASK_LIMIT_PER_MIN = '1000' }
  })
})
