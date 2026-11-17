'use strict'
/**
 * The exact check inside the agent (docs/agent-plan.md D43 to D59): what the review screen and getDocumentStatus show
 * when the agent works WITHOUT an AI model, and what a model may add when there is one.
 *   npm run test:integration
 *
 *   - no model (production today): price, quantity, duplicate explained with the numbers; a misspelt supplier or a
 *     missing PO proposed when the rules are sure, the candidates listed when not; source "rules"; Apply works
 *   - AGENT_ENABLED=false: the exact check still runs (it is not AI); the model is never asked
 *   - with a model: it is asked only about what the rules could not resolve; what it adds is a separate part
 *     (aiCheck.ai, source "ai"), hidden while the AI is off, when the rules part stays and can still be applied
 *   - the model not reachable: the rules part is stored, the AI part says why; the next SAP check tries again
 *
 * The model is the scripted one (LLM_MOCK=true plus a script); "no model" is no script. Fake SAP, DOX replay, an
 * in-memory database, one process. After all of it nothing was posted to SAP.
 */
const { describe, it, before, beforeEach, after } = require('node:test')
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
  S4_GROW_SUBMIT_MODE: '', S4_SUBMIT_MODE: '', MATCH_PO_REQUIRED: '',
  MATCH_PRICE_TOLERANCE_PCT: '', MATCH_PRICE_TOLERANCE_ABS: '', MATCH_QTY_TOLERANCE_PCT: '', AGENT_RULES_MIN_SCORE: '', AGENT_RULES_MIN_LEAD: '',
  STRICT_MODE: '', LLM_MOCK: 'true', LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_BASE_URL: '',
  AGENT_ENABLED: '', AGENT_AUTO: '', AGENT_LIMIT_PER_DAY: '1000',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_REQUIRES_AUTH_KIND: 'mocked',
  CDS_LOG_LEVELS_DOCX: 'silent', CDS_LOG_LEVELS_AGENT: 'silent', CDS_LOG_LEVELS_LLM: 'silent'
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
const sleep = ms => new Promise(r => setTimeout(r, ms))
const get = async ID => (await call('GET', `/Documents(${ID})`)).json
const status = async ID => {
  const r = await call('GET', `/Documents(${ID})/ReviewService.getDocumentStatus()`)
  assert.equal(r.status, 200, JSON.stringify(r.json))
  return r.json
}
const checkDocument = ID => call('POST', `/Documents(${ID})/ReviewService.checkDocument`, {})
const validate = ID => call('POST', `/Documents(${ID})/ReviewService.validate`, { target: 'Grow' })
const apply = (ID, fp) => call('POST', `/Documents(${ID})/ReviewService.applyAgentProposal`, { fingerprint: fp })
const raw = async ID => {
  const row = await cds.run(SELECT.one.from('docx.Documents').columns('agentStatus', 'agentResult', 'sapSupplier', 'validationStatus').where({ ID }))
  return { ...row, result: row.agentResult ? JSON.parse(row.agentResult) : null }
}
const history = async ID => (await call('GET', `/History?$filter=documentID eq ${ID}&$orderby=changedAt desc`)).json.value.map(h => h.text)
const fieldValue = async (ID, name) => (await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and lineNo eq 0 and name eq '${name}'`)).json.value[0]?.value
const setField = async (ID, name, value) => {
  const f = (await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and lineNo eq 0 and name eq '${name}'`)).json.value[0]
  const r = await call('PATCH', `/ExtractedFields(${f.ID})`, { value })
  assert.equal(r.status, 200, JSON.stringify(r.json))
}
async function settled (ID, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const s = await status(ID)
    if (s.aiCheck.status !== 'Running' || Date.now() > end) return s
    await sleep(100)
  }
}
let copies = 0
/** A fresh copy of sample 01 (Domestic MY Supplier 1, PO 4500000174, 980.00 MYR net), with these fields changed. */
async function documentWith (fields = {}) {
  const created = await call('POST', '/Documents', { fileName: SAMPLE, mimeType: 'application/pdf', folder: 'Rules', docType: 'invoice' })
  const ID = created.json.ID
  await call('PUT', `/Documents(${ID})/content`, Buffer.concat([PDF, Buffer.from(`\n% rules copy ${++copies}`)]), { 'Content-Type': 'application/pdf' })
  for (let i = 0; i < 75; i++) {
    const d = await get(ID)
    if (d.status === 'Extracted' && d.validationStatus) break
    await sleep(200)
  }
  await setField(ID, 'documentNumber', `RULES-${copies}`)
  for (const [name, value] of Object.entries(fields)) await setField(ID, name, value)
  return ID
}
const checked = async ID => { const r = await checkDocument(ID); assert.equal(r.status, 200, JSON.stringify(r.json)); return settled(ID) }

let calls = []
const model = reply => { calls = []; llm._setScript(async params => { calls.push(params); return reply(params, calls.length) }) }
const noModel = () => { calls = []; llm._setScript(null) }
const tripwire = () => model(() => { throw new Error('the AI model was asked') })
const finish = args => ({ toolCalls: [{ name: 'finish', arguments: args }] })

const po = (number, supplier, currency, price) => ({
  PurchaseOrder: number, Supplier: supplier, DocumentCurrency: currency, CompanyCode: '1710',
  to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: price, NetPriceQuantity: '1', Material: 'TG0011' }] }
})

before(async () => {
  sap = await fake.start()
  process.env.S4_GROW_URL = sap.url
  sap.state.vendors.push(
    { Supplier: '100010', SupplierName: 'Domestic MY Supplier 1', PostingIsBlocked: false },
    { Supplier: '100011', SupplierName: 'Domestic MY Supplier 2', PostingIsBlocked: false },
    { Supplier: '100020', SupplierName: 'Uniq Supplies Trading Sdn Bhd', PostingIsBlocked: false },
    { Supplier: '100021', SupplierName: 'Locked Gear Works', PostingIsBlocked: true }
  )
  Object.assign(sap.state.orders, {
    // 100010: one open PO in MYR with the invoice's amount, one in EUR with the same figure
    4500000174: po('4500000174', '100010', 'MYR', '980.00'),
    4500000192: po('4500000192', '100010', 'EUR', '980.00'),
    // 100010 too: a PO with another price (for the price explanation)
    4500000193: po('4500000193', '100010', 'MYR', '950.00'),
    // 100020: two open POs with the invoice's amount
    4500000190: po('4500000190', '100020', 'MYR', '980.00'),
    4500000191: po('4500000191', '100020', 'MYR', '980.00')
  })
})
beforeEach(() => {
  llm._resetPause()
  require('../../srv/lib/agent')._reset?.()
  for (const k of ['AGENT_ENABLED', 'AGENT_AUTO']) process.env[k] = ''
  sap.state.failNextGets = 0
  require('../../srv/lib/s4-lookup').clearCache()
})
after(async () => {
  await sap?.stop()
  try { llm._setScript(null); llm._resetPause() } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

describe('no AI model: the exact check alone', () => {
  it('a price that differs from the PO: explained with both prices, the difference and the tolerance; no lookup needed', async () => {
    noModel()
    const ID = await documentWith({ purchaseOrderNumber: '4500000193' })
    const s = await checked(ID)
    assert.equal(s.check.problems.some(p => p.code === 'po-price'), true, JSON.stringify(s.check.problems))
    const a = s.aiCheck
    assert.deepEqual([a.status, a.source, a.suggestion, a.ai, a.canApply], ['Explained', 'rules', null, null, false])
    const text = a.explanations.find(e => e.issueCode === 'po-price')?.text || ''
    assert.match(text, /980\.00 MYR per PC/)
    assert.match(text, /950\.00 MYR per PC/)
    assert.match(text, /30\.00 MYR per PC \(3\.16% of the PO price\)/)
    assert.match(text, /No tolerance is set/)
    assert.match((await history(ID))[0], /^Exact check: explained 1 problem/)
  })

  it('a misspelt supplier, one close SAP name: proposed, verified, applied with the AI off', async () => {
    noModel()
    const ID = await documentWith({ senderName: 'Uniq Supplies Tradng', purchaseOrderNumber: '4500000190' })
    const s = await checked(ID)
    const a = s.aiCheck
    assert.deepEqual([a.status, a.source], ['Proposed', 'rules'], JSON.stringify(a))
    assert.match(a.note, /No AI model is configured/, 'the AI part is said to be off; the screen does not show it on an exact check')
    assert.equal(a.suggestion.summary, 'Use SAP supplier 100020 (Uniq Supplies Trading Sdn Bhd).')
    assert.equal(a.suggestion.wouldPass, true)
    assert.match(a.explanations[0].text, /closest name is Uniq Supplies Trading Sdn Bhd \(100020\), similarity 0\.9\d/)
    assert.match(a.steps[0].text, /^Searched the SAP suppliers for "Uniq Supplies Tradng" and scored the names/)
    assert.deepEqual([a.canApply, a.canDismiss, a.canCheckAgain], [true, true, false])
    assert.match((await history(ID))[0], /^Exact check: suggested Use SAP supplier 100020/)

    const r = await apply(ID, a.fingerprint)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal((await raw(ID)).sapSupplier, '100020')
    assert.equal(r.json.check.result, 'Valid')
    assert.ok((await history(ID)).some(h => /^Applied the exact-check suggestion: SAP supplier \(none\) → Uniq Supplies Trading Sdn Bhd \(100020\)/.test(h)))
  })

  it('a misspelt supplier, two close SAP names: both listed with their scores, nothing proposed', async () => {
    noModel()
    const ID = await documentWith({ senderName: 'Domestic MY Suplier 1' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.source, a.suggestion], ['Explained', 'rules', null])
    assert.match(a.explanations[0].text, /Domestic MY Supplier 1 \(100010\) 0\.95; Domestic MY Supplier 2 \(100011\) 0\.89/)
    assert.match(a.explanations[0].text, /not clearly ahead/)
  })

  it('a blocked supplier is never proposed', async () => {
    noModel()
    const ID = await documentWith({ senderName: 'Locked Gear Work' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.suggestion], ['Explained', null])
    assert.match(a.explanations[0].text, /blocked/)
  })

  it('no PO number, the supplier known: its one open PO in the invoice currency with the amount is proposed (the EUR one is not)', async () => {
    noModel()
    const ID = await documentWith({ purchaseOrderNumber: '' })
    const s = await checked(ID)
    const a = s.aiCheck
    assert.deepEqual([a.status, a.source], ['Proposed', 'rules'], JSON.stringify(a))
    assert.equal(a.suggestion.summary, 'Change the purchase order number from (empty) to 4500000174.')
    assert.match(a.explanations[0].text, /exactly one, 4500000174, is in MYR/)
    assert.match(a.steps[0].text, /^Listed the open purchase orders of supplier 100010: 3, 2 in MYR, 1 matching/)
    const r = await apply(ID, a.fingerprint)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(await fieldValue(ID, 'purchaseOrderNumber'), '4500000174')
  })

  it('no PO number, two open POs that match: both listed, nothing proposed; the supplier is still proposed', async () => {
    noModel()
    // each scenario spells the name its own way: an applied supplier is remembered for its spelling (an alias)
    const ID = await documentWith({ senderName: 'Uniq Supplies Tradin', purchaseOrderNumber: '' })
    const a = (await checked(ID)).aiCheck
    assert.equal(a.status, 'Proposed')
    assert.equal(a.suggestion.summary, 'Use SAP supplier 100020 (Uniq Supplies Trading Sdn Bhd).')
    const poText = a.explanations.find(e => e.issueCode === 'po-absent')?.text || ''
    assert.match(poText, /4500000191, 4500000190, so none can be chosen for sure/)
  })

  it('a problem the rules have no answer for (PO of another vendor), no model: Off, as before', async () => {
    noModel()
    const ID = await documentWith({ purchaseOrderNumber: '4100000189' })
    const s = await checked(ID)
    assert.ok(s.check.problems.some(p => p.code === 'po-vendor'))
    assert.equal(s.aiCheck.status, 'Off')
    assert.equal((await raw(ID)).agentStatus, null)
  })

  it('AGENT_ENABLED=false: the exact check still runs; the model is never asked', async () => {
    tripwire()
    process.env.AGENT_ENABLED = 'false'
    const ID = await documentWith({ senderName: 'Domestic MY Suplier 1' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.source, a.ai], ['Explained', 'rules', null])
    assert.match(a.note || '', /switched off/)
    await sleep(100)
    assert.equal(calls.length, 0)
  })

  it('the same input again: no second run', async () => {
    noModel()
    const ID = await documentWith({ senderName: 'Domestic MY Suplier 1' })
    await checked(ID)
    const at = (await cds.run(SELECT.one.from('docx.Documents').columns('agentAt').where({ ID }))).agentAt
    await validate(ID)
    await sleep(200)
    assert.equal((await cds.run(SELECT.one.from('docx.Documents').columns('agentAt').where({ ID }))).agentAt, at, 'the exact check ran again')
  })

  it('SAP not reachable while the rules look things up: Failed, "Check again" offered also with the AI off', async () => {
    noModel()
    const ID = await documentWith({ senderName: 'Uniq Supplies Tradg' })
    // the SAP check reads the supplier and the invoice; then the rules ask
    const orig = require('../../srv/lib/s4-lookup').searchParties
    require('../../srv/lib/s4-lookup').searchParties = async () => { const { S4Error } = require('../../srv/lib/errors'); throw new S4Error('down') }
    try {
      const a = (await checked(ID)).aiCheck
      assert.deepEqual([a.status, a.source], ['Failed', 'rules'])
      assert.match(a.note, /SAP could not be reached/)
      assert.equal(a.canCheckAgain, true)
    } finally { require('../../srv/lib/s4-lookup').searchParties = orig }
  })
})

describe('with an AI model: it gets only what the rules could not resolve', () => {
  it('a price difference: fully explained by the rules; the model is never asked', async () => {
    tripwire()
    const ID = await documentWith({ purchaseOrderNumber: '4500000193' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.source, a.ai], ['Explained', 'rules', null])
    await sleep(100)
    assert.equal(calls.length, 0)
  })

  it('a supplier the rules are not sure about: the model is asked, with the rules\' result; its proposal is a separate AI part', async () => {
    model((params, n) => n === 1
      ? { toolCalls: [{ name: 'getParty', arguments: { number: '100010' } }] }
      : finish({ explanations: [{ issueCode: 'vendor', text: 'The invoice drops one "p" of Supplier; the bank account fits supplier 100010.' }], proposal: { changes: [{ kind: 'setSupplier', supplier: '100010' }], reason: 'Same name apart from one letter.' } }))
    const ID = await documentWith({ senderName: 'Domestic MY Suplier 1' })
    const s = await checked(ID)
    const a = s.aiCheck
    assert.deepEqual([a.status, a.source, a.suggestion], ['Proposed', 'rules', null], JSON.stringify(a))
    assert.match(a.explanations[0].text, /not clearly ahead/, 'the rules part as it was')
    assert.ok(a.ai, 'an AI part')
    assert.deepEqual([a.ai.status, a.ai.suggestion?.summary], ['Proposed', 'Use SAP supplier 100010 (Domestic MY Supplier 1).'])
    assert.deepEqual(a.ai.explanations.map(e => e.text), ['The invoice drops one "p" of Supplier; the bank account fits supplier 100010.'])
    assert.match(a.ai.steps[0].text, /^Read SAP supplier 100010/)
    assert.equal(a.canApply, true)

    // what the model was told: the rules' result, as data
    const sent = calls[0].messages.at(-1).content
    assert.match(sent, /"exactCheck":/)
    assert.match(sent, /"unresolved":\["vendor"\]/)

    // with the AI switched off, the AI part disappears and cannot be applied; the rules part stays
    process.env.AGENT_ENABLED = 'false'
    const off = (await status(ID)).aiCheck
    assert.deepEqual([off.status, off.source, off.ai, off.canApply], ['Explained', 'rules', null, false])
    assert.equal((await apply(ID, a.fingerprint)).status, 409)
    process.env.AGENT_ENABLED = ''

    const r = await apply(ID, a.fingerprint)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal((await raw(ID)).sapSupplier, '100010')
    assert.ok((await history(ID)).some(h => /^Applied the AI suggestion: SAP supplier \(none\) → Domestic MY Supplier 1 \(100010\)/.test(h)))
  })

  it('the rules propose and something is left: the model explains it; its own proposal is not kept; the rules\' one applies with the AI off', async () => {
    model(() => finish({ explanations: [{ issueCode: 'po-absent', text: 'Both open POs have this amount; the delivery note names 4500000190.' }], proposal: { changes: [{ kind: 'setField', field: 'purchaseOrderNumber', value: '4500000190' }], reason: 'x' } }))
    const ID = await documentWith({ senderName: 'Uniq Suplies Trading', purchaseOrderNumber: '' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.source, a.suggestion?.summary], ['Proposed', 'rules', 'Use SAP supplier 100020 (Uniq Supplies Trading Sdn Bhd).'])
    assert.deepEqual([a.ai.status, a.ai.suggestion], ['Explained', null])
    assert.match(a.ai.explanations[0].text, /delivery note/)
    assert.match((await raw(ID)).result.ai.dropped.map(d => d.why).join(), /exact check already suggested/)
    process.env.AGENT_ENABLED = 'false'
    const r = await apply(ID, a.fingerprint)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal((await raw(ID)).sapSupplier, '100020')
  })

  it('the model fails (runaway): the rules part stands; the AI part says so; Check again offered', async () => {
    model((params, n) => ({ toolCalls: [{ name: 'searchParties', arguments: { text: `Domestic ${n}` } }] }))
    const ID = await documentWith({ senderName: 'Domestic MY Suplier 1x' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.source], ['Explained', 'rules'])
    assert.equal(a.ai.status, 'Failed')
    assert.match(a.ai.note, /did not finish within 6 rounds/)
    assert.equal(a.canCheckAgain, true)
  })

  it('the model is not reachable: the rules part is stored, the AI part says so, the model is paused; after the pause the next SAP check asks it', async () => {
    model(() => { throw new llm.LlmError('The AI service could not be reached.', 'unreachable') })
    const ID = await documentWith({ senderName: 'Domestic MY Supplie 1' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.source], ['Explained', 'rules'])
    assert.equal(a.ai.status, 'Failed')
    assert.match(a.ai.note, /could not be reached/)
    assert.equal(llm.paused(), true)

    llm._resetPause()
    model(() => finish({ explanations: [{ issueCode: 'vendor', text: 'One letter differs.' }] }))
    await validate(ID)
    const again = (await settled(ID)).aiCheck
    assert.equal(calls.length, 1)
    assert.deepEqual([again.ai?.status, again.ai?.explanations[0]?.text], ['Explained', 'One letter differs.'])
  })

  it('a problem the rules have no answer for: the model alone, as before (source "ai", no AI part)', async () => {
    model(() => finish({ explanations: [{ issueCode: 'po-vendor', text: 'The PO belongs to TS SUPPLY ENTERPRISE.' }] }))
    const ID = await documentWith({ purchaseOrderNumber: '4100000189' })
    const a = (await checked(ID)).aiCheck
    assert.deepEqual([a.status, a.source, a.ai], ['Explained', 'ai', null])
    assert.equal(a.explanations[0].text, 'The PO belongs to TS SUPPLY ENTERPRISE.')
  })
})

describe('after all of it', () => {
  it('nothing was posted to SAP', () => {
    assert.equal(sap.state.posts.length, 0)
    assert.ok(sap.state.requests.every(r => r.method === 'GET'), sap.state.requests.filter(r => r.method !== 'GET').map(r => r.path).join())
  })
})
