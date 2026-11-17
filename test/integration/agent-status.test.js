'use strict'
/**
 * checkDocument and getDocumentStatus (build step 5a, docs/agent-plan.md section 6a): two operations with one fixed
 * output shape, read-only toward SAP, never posting, ready for an assistant (Joule, phase 2). And the fingerprint of a
 * document's field values: an AI result for other values is "Outdated" and its proposal is not shown.
 *   npm run test:integration
 *
 * In 5a nothing writes an AI result yet (the agent is 5b), so the tests write one into the database directly.
 * One process (cds.test), an in-memory database, DOX replay, the fake SAP, the scripted model only. No AI service.
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const fake = require('../fake-s4')

const ROOT = path.join(__dirname, '../..')
const SAMPLE = '01-invoice-DMS1-clean-PO4500000174.pdf'
const PDF = fs.readFileSync(path.join(ROOT, 'samples-grow', SAMPLE))

let sap
const ENV = {
  DOX_MODE: 'replay',
  S4_GROW_USER: 'comm', S4_GROW_PASSWORD: 'secret', S4_GROW_COMPANY_CODE: '1710', S4_GROW_TAX_CODE: 'V0', S4_GROW_GL_ACCOUNT: '600000',
  STRICT_MODE: '', LLM_MOCK: '', LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_BASE_URL: '', AGENT_ENABLED: '',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'silent'
}
const saved = {}
for (const k of [...Object.keys(ENV), 'S4_GROW_URL']) saved[k] = process.env[k]
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const llm = require('../../srv/lib/llm-client')
const BASE = '/odata/v4/review'
const call = async (method, url, body, headers = { 'Content-Type': 'application/json' }) => {
  const res = await fetch(test.url + BASE + url, {
    method, headers: { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64'), ...headers },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body)
  })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const get = async ID => (await call('GET', `/Documents(${ID})`)).json
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function upload (fileName, buffer) {
  const created = await call('POST', '/Documents', { fileName, mimeType: 'application/pdf', folder: 'Agent', docType: 'invoice' })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  await call('PUT', `/Documents(${created.json.ID})/content`, buffer, { 'Content-Type': 'application/pdf' })
  const end = Date.now() + 15000
  for (;;) {
    const d = await get(created.json.ID)
    if ((d.status === 'Extracted' && d.validationStatus) || ['Failed', 'Duplicate'].includes(d.status) || Date.now() > end) return d
    await sleep(200)
  }
}
const status = async ID => {
  const r = await call('GET', `/Documents(${ID})/ReviewService.getDocumentStatus()`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  return r.json
}
const checkDocument = ID => call('POST', `/Documents(${ID})/ReviewService.checkDocument`, {})
const strip = o => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('@')))
const field = async (ID, name) => (await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and lineNo eq 0 and name eq '${name}'`)).json.value[0]

/** Writes an AI result as step 5b will: with the fingerprint of the document's values now (or another one). */
async function storeResult (ID, status, result, { fingerprint } = {}) {
  const { fingerprint: fp } = require('../../srv/lib/agent-state')
  const fields = await cds.run(SELECT.from('docx.ExtractedFields').where({ document_ID: ID }))
  const doc = await cds.run(SELECT.one.from('docx.Documents').columns('sapSupplier').where({ ID }))
  const agentResult = { version: 1, fingerprint: fingerprint || fp(fields, { sapSupplier: doc.sapSupplier }), explanations: [], proposal: null, trace: [], error: null, ...result }
  await cds.run(UPDATE('docx.Documents', ID).with({ agentStatus: status, agentResult: JSON.stringify(agentResult), agentAt: new Date().toISOString() }))
}
const resetModel = () => { llm._setScript(null); llm._resetPause?.(); for (const k of ['LLM_MOCK', 'LLM_API_KEY', 'LLM_BASE_URL', 'AGENT_ENABLED']) process.env[k] = '' }
const scriptedModel = () => { process.env.LLM_MOCK = 'true'; llm._setScript(() => ({ content: 'not used in 5a' })) }

const TOP = ['aiCheck', 'check', 'docType', 'documentId', 'fileName', 'readyToSubmit', 'sapReference', 'stage', 'status', 'submitNote', 'target']
const CHECK = ['checkedAt', 'problems', 'result']
// step 6 (the AI check panel): source, the fingerprint Apply is checked against, readable steps, the decision, the buttons
// ai: what the AI model added to the exact check (D43 to D59), null when nothing or while the AI is off
const AI = ['ai', 'canApply', 'canCheckAgain', 'canDismiss', 'checkedAt', 'decision', 'explanations', 'fingerprint', 'note', 'source', 'status', 'steps', 'suggestion']
const assertShape = s => {
  assert.deepEqual(Object.keys(strip(s)).sort(), TOP, JSON.stringify(s))
  assert.deepEqual(Object.keys(strip(s.check)).sort(), CHECK)
  assert.deepEqual(Object.keys(strip(s.aiCheck)).sort(), AI)
  assert.ok(Array.isArray(s.check.problems) && Array.isArray(s.aiCheck.explanations))
}

before(async () => {
  sap = await fake.start()
  process.env.S4_GROW_URL = sap.url
  sap.state.vendors.push({ Supplier: '100010', SupplierName: 'Domestic MY Supplier 1', PostingIsBlocked: false })
  sap.state.orders['4500000174'] = {
    PurchaseOrder: '4500000174', Supplier: '100010', DocumentCurrency: 'MYR', CompanyCode: '1710',
    to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: '980.00', NetPriceQuantity: '1', Material: 'TG0011' }] }
  }
})
after(async () => {
  await sap?.stop()   // first: an open fake SAP keeps the test process alive
  try { resetModel() } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

describe('the fingerprint of a document\'s values', () => {
  const { fingerprint } = require('../../srv/lib/agent-state')
  const rows = [
    { lineNo: 0, name: 'documentNumber', value: 'A-1', confidence: 0.9, reviewed: false },
    { lineNo: 1, name: 'quantity', value: '2', confidence: 0.5, reviewed: false }
  ]
  it('the same values in another order: the same fingerprint', () => {
    assert.equal(fingerprint(rows), fingerprint([rows[1], rows[0]]))
    assert.match(fingerprint(rows), /^[0-9a-f]{64}$/)
  })
  it('another value, another field or another SAP supplier: another fingerprint', () => {
    assert.notEqual(fingerprint(rows), fingerprint([rows[0], { ...rows[1], value: '3' }]))
    assert.notEqual(fingerprint(rows), fingerprint([...rows, { lineNo: 0, name: 'netAmount', value: '1' }]))
    assert.notEqual(fingerprint(rows, { sapSupplier: '100001' }), fingerprint(rows, { sapSupplier: '100002' }))
  })
  it('confidence and "reviewed" are not values: the same fingerprint', () => {
    assert.equal(fingerprint(rows), fingerprint(rows.map(r => ({ ...r, confidence: 1, reviewed: true }))))
  })
})

describe('getDocumentStatus', () => {
  let ID
  before(async () => {
    ID = (await upload(SAMPLE, PDF)).ID
  })

  it('a valid invoice: the full shape, ready to submit, the AI check off (no model)', async () => {
    resetModel()
    const s = await status(ID)
    assertShape(s)
    assert.equal(s.documentId, ID)
    assert.equal(s.fileName, SAMPLE)
    assert.equal(s.docType, 'invoice')
    assert.equal(s.status, 'Extracted')
    assert.equal(s.stage, 'ready')
    assert.equal(s.target, 'Grow')
    assert.equal(s.check.result, 'Valid')
    assert.ok(s.check.checkedAt)
    assert.deepEqual(s.check.problems, [])
    assert.equal(s.readyToSubmit, true)
    assert.equal(s.sapReference, null)
    assert.equal(s.aiCheck.status, 'Off')
    assert.match(s.aiCheck.note, /No AI model is configured/)
    assert.deepEqual([s.aiCheck.explanations, s.aiCheck.suggestion, s.aiCheck.checkedAt], [[], null, null])
  })

  it('reads only: no SAP request, nothing written', async () => {
    const requests = sap.state.requests.length
    const before = await get(ID)
    const history = (await call('GET', `/History?$filter=documentID eq ${ID}`)).json.value.length
    await status(ID); await status(ID)
    assert.equal(sap.state.requests.length, requests, 'SAP was asked')
    const after = await get(ID)
    assert.equal(after.validatedAt, before.validatedAt)
    assert.equal(after.modifiedAt, before.modifiedAt)
    assert.equal((await call('GET', `/History?$filter=documentID eq ${ID}`)).json.value.length, history)
  })

  it('the AI check, on and never run: status null', async () => {
    scriptedModel()
    const s = await status(ID)
    assert.equal(s.aiCheck.status, null)
    assert.equal(s.aiCheck.note, null)
    resetModel()
  })

  it('switched off for this system (AGENT_ENABLED=false): Off, says so', async () => {
    scriptedModel()
    process.env.AGENT_ENABLED = 'false'
    const s = await status(ID)
    assert.equal(s.aiCheck.status, 'Off')
    assert.match(s.aiCheck.note, /switched off/i)
    resetModel()
  })

  it('only an external model configured: Off, the AI check only uses our own model on SAP AI Core', async () => {
    process.env.LLM_API_KEY = 'k-external-test'
    process.env.LLM_BASE_URL = 'http://127.0.0.1:1'
    const s = await status(ID)
    assert.equal(s.aiCheck.status, 'Off')
    assert.match(s.aiCheck.note, /SAP AI Core/)
    resetModel()
  })

  it('a stored proposal for the values as they are: shown, with whether it would pass', async () => {
    scriptedModel()
    await storeResult(ID, 'Proposed', {
      explanations: [{ issueCode: 'vendor', field: 'senderName', text: 'The name on the invoice is spelt differently in SAP.' }],
      proposal: { changes: [{ kind: 'setSupplier', supplier: '100010', toName: 'Domestic MY Supplier 1' }], summary: 'Use SAP supplier 100010 (Domestic MY Supplier 1).', reason: 'x', after: { valid: true, remainingCodes: [] } }
    })
    const s = await status(ID)
    assertShape(s)
    assert.equal(s.aiCheck.status, 'Proposed')
    assert.ok(s.aiCheck.checkedAt)
    assert.deepEqual(s.aiCheck.explanations.map(strip), [{ issueCode: 'vendor', text: 'The name on the invoice is spelt differently in SAP.' }])
    const { summary, wouldPass } = s.aiCheck.suggestion
    assert.deepEqual({ summary, wouldPass }, { summary: 'Use SAP supplier 100010 (Domestic MY Supplier 1).', wouldPass: true })
    assert.deepEqual(Object.keys(strip(s.aiCheck.suggestion)).sort(), ['changes', 'reason', 'remaining', 'summary', 'wouldPass'])
  })

  it('the model is paused (not reachable a moment ago): the stored result stands, with a note', async () => {
    llm.notePause(new llm.LlmError('x', 'unreachable'))
    const s = await status(ID)
    assert.equal(s.aiCheck.status, 'Proposed')
    assert.match(s.aiCheck.note, /not available right now/)
    llm._resetPause()
  })

  it('a field changed after the AI check: Outdated, and the proposal is not shown', async () => {
    const f = await field(ID, 'paymentTerms') || await field(ID, 'dueDate') || await field(ID, 'documentDate')
    assert.ok(f, 'a header field to change')
    assert.equal((await call('PATCH', `/ExtractedFields(${f.ID})`, { value: String(f.value || '') + ' (corrected)' })).status, 200)
    const s = await status(ID)
    assertShape(s)
    assert.equal(s.aiCheck.status, 'Outdated')
    assert.match(s.aiCheck.note, /changed after/)
    assert.equal(s.aiCheck.suggestion, null)
    assert.equal(s.aiCheck.explanations.length, 1, 'the explanations stay, marked outdated by the status')
  })

  it('another SAP supplier picked after the AI check: Outdated too', async () => {
    await storeResult(ID, 'Proposed', { proposal: { changes: [], summary: 's', after: { valid: true } } })
    assert.equal((await status(ID)).aiCheck.status, 'Proposed')
    await cds.run(UPDATE('docx.Documents', ID).with({ sapSupplier: '100005' }))
    assert.equal((await status(ID)).aiCheck.status, 'Outdated')
    await cds.run(UPDATE('docx.Documents', ID).with({ sapSupplier: null }))
  })

  it('a failed AI check: Failed, with the reason', async () => {
    await storeResult(ID, 'Failed', { error: 'The AI model is not running.' })
    const s = await status(ID)
    assert.equal(s.aiCheck.status, 'Failed')
    assert.equal(s.aiCheck.note, 'The AI model is not running.')
    assert.equal(s.aiCheck.suggestion, null)
  })

  it('a run in progress: Running', async () => {
    await cds.run(UPDATE('docx.Documents', ID).with({ agentStatus: 'Running', agentResult: null }))
    const s = await status(ID)
    assert.equal(s.aiCheck.status, 'Running')
    resetModel()
  })

  it('the three AI columns cannot be written through the service', async () => {
    await call('PATCH', `/Documents(${ID})`, { agentStatus: 'Applied', agentResult: '{"x":1}', agentAt: '2020-01-01T00:00:00Z' })
    const row = await cds.run(SELECT.one.from('docx.Documents').columns('agentStatus', 'agentResult').where({ ID }))
    assert.equal(row.agentStatus, 'Running')
    assert.equal(row.agentResult, null)
  })

  it('an invalid invoice: the problems, not ready', async () => {
    const f = await field(ID, 'purchaseOrderNumber')
    await call('PATCH', `/ExtractedFields(${f.ID})`, { value: '4599999999' })
    await call('POST', `/Documents(${ID})/ReviewService.validate`, { target: 'Grow' })
    const s = await status(ID)
    assert.equal(s.check.result, 'Invalid')
    const p = s.check.problems.find(x => x.code === 'po-missing')
    assert.ok(p, JSON.stringify(s.check.problems))
    assert.deepEqual([p.field, p.severity], ['purchaseOrderNumber', 'error'])
    assert.ok(p.message)
    assert.equal(s.readyToSubmit, false)
    await call('PATCH', `/ExtractedFields(${f.ID})`, { value: '4500000174' })
  })

  it('a document that was never checked (extraction failed): NotChecked, not ready', async () => {
    const failed = await upload('no-recording.pdf', Buffer.from('%PDF-1.4\n% none\n%%EOF\n'))
    assert.equal(failed.status, 'Failed')
    const s = await status(failed.ID)
    assertShape(s)
    assert.equal(s.check.result, 'NotChecked')
    assert.deepEqual(s.check.problems, [])
    assert.equal(s.readyToSubmit, false)
  })
})

describe('checkDocument', () => {
  let ID
  before(async () => {
    resetModel()
    ID = (await upload(SAMPLE, Buffer.concat([PDF, Buffer.from('\n% check')]))).ID
  })

  it('runs the check, stores it, writes the history line, and answers with the status', async () => {
    const before = (await get(ID)).validatedAt
    await sleep(20)
    const posts = sap.state.posts.length
    const r = await checkDocument(ID)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assertShape(r.json)
    assert.equal(r.json.check.result, 'Valid')
    assert.ok(new Date(r.json.check.checkedAt) > new Date(before), 'the check did not run again')
    assert.deepEqual(strip(r.json), strip(await status(ID)))
    const history = (await call('GET', `/History?$filter=documentID eq ${ID}&$orderby=changedAt desc`)).json.value
    assert.match(history[0].text, /^Validated for SAP Grow: passed/)
    assert.equal(sap.state.posts.length, posts, 'something was posted')
  })

  it('refuses what validate refuses (409), the same way', async () => {
    const failed = await upload('no-recording.pdf', Buffer.from('%PDF-1.4\n% none again\n%%EOF\n'))
    const r = await checkDocument(failed.ID)
    assert.equal(r.status, 409)
    assert.match(r.json.error.message, /Nothing to validate in status Failed/)
  })

  it('a submitted document: 409, and the status still answers, with SAP\'s reference', async () => {
    const posted = await call('POST', `/Documents(${ID})/ReviewService.submit`, { target: 'Grow' })
    assert.equal(posted.status, 200, JSON.stringify(posted.json))
    const posts = sap.state.posts.length
    const r = await checkDocument(ID)
    assert.equal(r.status, 409)
    assert.equal(sap.state.posts.length, posts)
    const s = await status(ID)
    assert.equal(s.status, 'Submitted')
    assert.equal(s.sapReference, posted.json.submittedRef)
    assert.equal(s.readyToSubmit, false)
  })
})
