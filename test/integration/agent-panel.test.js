'use strict'
/**
 * The "AI check" panel's backend (build step 6, docs/agent-plan.md section 6): applying and dismissing a stored
 * proposal, and what getDocumentStatus gives the panel to show.
 *   npm run test:integration
 *
 *   applyAgentProposal(fingerprint)   a person applies the stored, verified proposal. The browser sends only the
 *                                     fingerprint of the values it saw, never the changes. The same code as a person's
 *                                     own pick of the SAP supplier or field edit; then the SAP check again. Never posts:
 *                                     Submit stays the existing, separate action.
 *   dismissAgentProposal()            the person says no: status and History only
 *   getDocumentStatus                 aiCheck gains source (ai | rules), fingerprint, the proposal's changes and what
 *                                     the dry run left, the lookups as readable steps, who applied or dismissed it,
 *                                     and which buttons apply; the document gains submitNote (from the deployment's
 *                                     submit mode, never fixed text)
 *
 * The AI model is the scripted one (LLM_MOCK=true plus a script); no AI service is called. The fake SAP, DOX replay,
 * an in-memory database, one process. Results of the exact check (agent-rules.js) are written into the database
 * directly here, with source "rules"; agent-rules.test.js runs it. The fake SAP has two close supplier names and two
 * open POs with the invoice's amount, so the exact check is not sure and the model's proposal is the AI part
 * (aiCheck.ai) on top of it: Apply and Dismiss work on it the same way.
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
  S4_GROW_SUBMIT_MODE: '', S4_SUBMIT_MODE: '',
  STRICT_MODE: '', LLM_MOCK: 'true', LLM_API_KEY: '', OPENROUTER_API_KEY: '', LLM_BASE_URL: '',
  AGENT_ENABLED: '', AGENT_AUTO: '', AGENT_LIMIT_PER_DAY: '1000',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  // a real user (CAP's mocked user alice), not the "dummy" development user: the History must name who applied
  CDS_REQUIRES_AUTH_KIND: 'mocked',
  CDS_LOG_LEVELS_DOCX: 'silent', CDS_LOG_LEVELS_AGENT: 'silent', CDS_LOG_LEVELS_LLM: 'silent'
}
const saved = {}
for (const k of [...Object.keys(ENV), 'S4_GROW_URL']) saved[k] = process.env[k]
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const llm = require('../../srv/lib/llm-client')
const { fingerprint, stepText } = require('../../srv/lib/agent-state')
const BASE = '/odata/v4/review'
const call = async (method, url, body, headers = { 'Content-Type': 'application/json' }, user = 'alice') => {
  const res = await fetch(test.url + BASE + url, {
    method, headers: { Authorization: 'Basic ' + Buffer.from(user + ':').toString('base64'), ...headers },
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
const apply = (ID, fp, user) => call('POST', `/Documents(${ID})/ReviewService.applyAgentProposal`, { fingerprint: fp }, undefined, user)
const dismiss = (ID, user) => call('POST', `/Documents(${ID})/ReviewService.dismissAgentProposal`, {}, undefined, user)
const raw = async ID => {
  const row = await cds.run(SELECT.one.from('docx.Documents').columns('agentStatus', 'agentResult', 'sapSupplier', 'sapSupplierName', 'validationStatus', 'purchaseOrderNumber', 'status').where({ ID }))
  return { ...row, result: row.agentResult ? JSON.parse(row.agentResult) : null }
}
const history = async ID => (await call('GET', `/History?$filter=documentID eq ${ID}&$orderby=changedAt desc`)).json.value
const field = async (ID, name) => (await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and lineNo eq 0 and name eq '${name}'`)).json.value[0]
const setField = async (ID, name, value) => {
  const f = await field(ID, name)
  const r = await call('PATCH', `/ExtractedFields(${f.ID})`, { value })
  assert.equal(r.status, 200, JSON.stringify(r.json))
}
const strip = o => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('@')))
async function settled (ID, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const s = await status(ID)
    if (s.aiCheck.status !== 'Running' || Date.now() > end) return s
    await sleep(100)
  }
}

let copies = 0
async function documentWith (name, value) {
  const created = await call('POST', '/Documents', { fileName: SAMPLE, mimeType: 'application/pdf', folder: 'Panel', docType: 'invoice' })
  const ID = created.json.ID
  await call('PUT', `/Documents(${ID})/content`, Buffer.concat([PDF, Buffer.from(`\n% panel copy ${++copies}`)]), { 'Content-Type': 'application/pdf' })
  for (let i = 0; i < 75; i++) {
    const d = await get(ID)
    if (d.status === 'Extracted' && d.validationStatus) break
    await sleep(200)
  }
  // its own invoice number: two tests submit, and SAP would then hold every later copy as a duplicate
  await setField(ID, 'documentNumber', `PANEL-${copies}`)
  if (name) await setField(ID, name, value)
  return ID
}

let calls = []
const model = reply => { calls = []; llm._setScript(async params => { calls.push(params); return reply(params, calls.length) }) }
const tripwire = () => model(() => { throw new Error('the AI model was asked') })
const finish = args => ({ toolCalls: [{ name: 'finish', arguments: args }] })
const tool = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const TYPO = 'Domestic MY Suplier 1'

/**
 * A document with a misspelt vendor and a verified AI proposal: use SAP supplier 100010. Each call spells it its own
 * way: applying a proposal remembers the spelling, and the next document with it would match by itself.
 */
let spellings = 0
async function proposedSupplier () {
  model((params, n) => n === 1 ? tool('searchParties', { text: 'Domestic MY Suplier' })
    : n === 2 ? tool('getParty', { number: '100010' })
      : finish({ explanations: [{ issueCode: 'vendor', text: 'SAP spells the name "Domestic MY Supplier 1".' }], proposal: { changes: [{ kind: 'setSupplier', supplier: '100010' }], reason: 'The only close match, and not blocked.' } }))
  const ID = await documentWith('senderName', spellings++ ? `${TYPO} ${'x'.repeat(spellings)}` : TYPO)
  await checkDocument(ID)
  const s = await settled(ID)
  assert.equal(s.aiCheck.status, 'Proposed', JSON.stringify(s.aiCheck))
  return { ID, s }
}
/** A document with a PO number SAP does not know and a verified AI proposal: the supplier's open PO. */
async function proposedPo () {
  model((params, n) => n === 1 ? tool('findOpenPurchaseOrders', { supplier: '100010' })
    : finish({ explanations: [{ issueCode: 'po-missing', text: 'The supplier has one open PO, 4500000174.' }], proposal: { changes: [{ kind: 'setField', field: 'purchaseOrderNumber', value: '4500000174' }], reason: 'One digit differs.' } }))
  const ID = await documentWith('purchaseOrderNumber', '4500000175')
  await checkDocument(ID)
  const s = await settled(ID)
  assert.equal(s.aiCheck.status, 'Proposed', JSON.stringify(s.aiCheck))
  return { ID, s }
}
/** Writes a result as the agent stores it, for the values the document has now (or the fingerprint given). */
async function storeResult (ID, agentStatus, result, { fp } = {}) {
  const fields = await cds.run(SELECT.from('docx.ExtractedFields').where({ document_ID: ID }))
  const doc = await cds.run(SELECT.one.from('docx.Documents').columns('sapSupplier').where({ ID }))
  const agentResult = { version: 1, fingerprint: fp || fingerprint(fields, { sapSupplier: doc.sapSupplier }), explanations: [], proposal: null, trace: [], dropped: [], error: null, ...result }
  await cds.run(UPDATE('docx.Documents', ID).with({ agentStatus, agentResult: JSON.stringify(agentResult), agentAt: new Date().toISOString() }))
  return agentResult.fingerprint
}
/** A proposal of the rules-based check (next build step), as it will be stored: source "rules", no model. */
const RULES_PROPOSAL = {
  source: 'rules',
  explanations: [{ issueCode: 'vendor', text: 'SAP has exactly one supplier with this name apart from one letter: Domestic MY Supplier 1 (100010).' }],
  proposal: {
    changes: [{ kind: 'setSupplier', supplier: '100010', toName: 'Domestic MY Supplier 1', from: null }],
    reason: 'One SAP supplier matches the name.',
    summary: 'Use SAP supplier 100010 (Domestic MY Supplier 1).',
    after: { valid: true, remainingCodes: [], remaining: [] },
    fixes: ['vendor']
  },
  trace: [{ step: 1, text: 'Compared the name with the SAP suppliers: one differs by one letter', ok: true, ms: 3 }]
}

before(async () => {
  sap = await fake.start()
  process.env.S4_GROW_URL = sap.url
  sap.state.vendors.push({ Supplier: '100010', SupplierName: 'Domestic MY Supplier 1', PostingIsBlocked: false })
  sap.state.vendors.push({ Supplier: '100011', SupplierName: 'Domestic MY Supplier 2', PostingIsBlocked: false })
  const item = { PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: '980.00', NetPriceQuantity: '1', Material: 'TG0011' }
  sap.state.orders['4500000174'] = { PurchaseOrder: '4500000174', Supplier: '100010', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [item] } }
  sap.state.orders['4500000188'] = { PurchaseOrder: '4500000188', Supplier: '100010', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ ...item }] } }
})
beforeEach(() => {
  llm._resetPause()
  require('../../srv/lib/agent')._reset?.()
  for (const k of ['AGENT_ENABLED', 'AGENT_AUTO', 'S4_GROW_SUBMIT_MODE', 'S4_SUBMIT_MODE']) process.env[k] = ''
  sap.state.failNextGets = 0
  const v = sap.state.vendors.find(x => x.Supplier === '100010'); v.PostingIsBlocked = false
  require('../../srv/lib/s4-lookup').clearCache()
})
after(async () => {
  await sap?.stop()
  try { llm._setScript(null); llm._resetPause() } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

// ---- what the panel is given ---------------------------------------------------------------------
describe('the lookups as readable steps (pure)', () => {
  const cases = [
    [{ tool: 'searchParties', args: { text: 'Domestic MY Suplier' }, ok: true, summary: '2 suppliers, best: Domestic MY Supplier 1 (100010) 0.95' }, 'supplier',
      'Searched the SAP suppliers for "Domestic MY Suplier": 2 suppliers, best: Domestic MY Supplier 1 (100010) 0.95'],
    [{ tool: 'searchParties', args: { text: 'Acme' }, ok: true, summary: '1 customer' }, 'customer', 'Searched the SAP customers for "Acme": 1 customer'],
    [{ tool: 'getParty', args: { number: '100010' }, ok: true, summary: 'Domestic MY Supplier 1, not blocked' }, 'supplier', 'Read SAP supplier 100010: Domestic MY Supplier 1, not blocked'],
    [{ tool: 'getPurchaseOrder', args: { number: '4500000174' }, ok: true, summary: 'found' }, 'supplier', 'Read purchase order 4500000174: found'],
    [{ tool: 'findOpenPurchaseOrders', args: { supplier: '100010' }, ok: true, summary: '1 order' }, 'supplier', 'Listed the open purchase orders of supplier 100010: 1 order'],
    [{ tool: 'findInvoice', args: { supplier: '100010', reference: 'INV-1' }, ok: true, summary: 'none' }, 'supplier', 'Looked in SAP for invoice INV-1 of supplier 100010: none'],
    [{ tool: 'getParty', args: { number: '1' }, ok: false, summary: 'SAP could not be reached' }, 'supplier', 'Read SAP supplier 1: failed: SAP could not be reached'],
    [{ tool: 'madeUp', args: {}, ok: false, summary: 'unknown tool madeUp' }, 'supplier', 'Asked for "madeUp": failed: unknown tool madeUp'],
    // the tools' own summaries (agent-tools.js) start with the number the sentence already names: said once
    [{ tool: 'getParty', args: { number: '100010' }, ok: true, summary: '100010: Domestic MY Supplier 1' }, 'supplier', 'Read SAP supplier 100010: Domestic MY Supplier 1'],
    [{ tool: 'getParty', args: { number: '999' }, ok: true, summary: '999: not found in Grow' }, 'supplier', 'Read SAP supplier 999: not found in Grow'],
    [{ tool: 'getPurchaseOrder', args: { number: '4500000174' }, ok: true, summary: 'PO 4500000174: supplier 100010, MYR, 1 open item' }, 'supplier', 'Read purchase order 4500000174: supplier 100010, MYR, 1 open item'],
    // a step of the rules-based check brings its own text
    [{ step: 1, text: 'Compared the name with the SAP suppliers', ok: true }, 'supplier', 'Compared the name with the SAP suppliers']
  ]
  for (const [entry, kind, want] of cases) {
    it(want, () => assert.equal(stepText(entry, kind), want))
  }
})

describe('getDocumentStatus for the panel', () => {
  it('a verified proposal: the changes before and after, the dry run, the steps, the buttons, the fingerprint', async () => {
    const { ID, s } = await proposedSupplier()
    assert.equal(s.aiCheck.source, 'rules', 'the exact check listed the candidates')
    assert.equal(s.aiCheck.suggestion, null)
    const ai = { ...s.aiCheck.ai, canApply: s.aiCheck.canApply, canDismiss: s.aiCheck.canDismiss, canCheckAgain: s.aiCheck.canCheckAgain, decision: s.aiCheck.decision }
    assert.equal(s.aiCheck.fingerprint, (await raw(ID)).result.fingerprint)
    assert.deepEqual(strip(ai.suggestion).changes.map(strip), [{ kind: 'setSupplier', field: null, label: 'SAP supplier', lineNo: 0, from: null, to: '100010', toName: 'Domestic MY Supplier 1' }])
    assert.equal(ai.suggestion.wouldPass, true)
    assert.equal(ai.suggestion.reason, 'The only close match, and not blocked.')
    assert.deepEqual(ai.suggestion.remaining, [])
    assert.deepEqual(ai.steps.map(x => [x.step, x.ok]), [[1, true], [2, true]])
    assert.match(ai.steps[0].text, /^Searched the SAP suppliers for "Domestic MY Suplier": /)
    assert.match(ai.steps[1].text, /^Read SAP supplier 100010: /)
    assert.deepEqual([ai.canApply, ai.canDismiss, ai.canCheckAgain], [true, true, false])
    assert.equal(ai.decision, null)
  })

  it('a field change: its label, the value before and after', async () => {
    const { s } = await proposedPo()
    const c = strip(s.aiCheck.ai.suggestion.changes[0])
    assert.deepEqual(c, { kind: 'setField', field: 'purchaseOrderNumber', label: (await field(s.documentId, 'purchaseOrderNumber')).label, lineNo: 0, from: '4500000175', to: '4500000174', toName: null })
  })

  it('a dry run that leaves a problem: what remains, in words', async () => {
    const ID = await documentWith('senderName', TYPO)
    await storeResult(ID, 'Proposed', {
      ...RULES_PROPOSAL,
      source: 'ai',
      proposal: { ...RULES_PROPOSAL.proposal, after: { valid: false, remainingCodes: ['po-price'], remaining: [{ code: 'po-price', severity: 'warning', message: 'Line 1: the price differs from the PO.' }] } }
    })
    const s = await status(ID)
    assert.equal(s.aiCheck.suggestion.wouldPass, false)
    assert.deepEqual(s.aiCheck.suggestion.remaining.map(strip), [{ code: 'po-price', severity: 'warning', message: 'Line 1: the price differs from the PO.' }])
  })

  it('a result stored before the dry run kept its messages: the codes, without words', async () => {
    const ID = await documentWith('senderName', TYPO)
    await storeResult(ID, 'Proposed', { ...RULES_PROPOSAL, source: undefined, proposal: { ...RULES_PROPOSAL.proposal, after: { valid: false, remainingCodes: ['po-price'] } } })
    const s = await status(ID)
    assert.equal(s.aiCheck.source, 'ai', 'a result without a source is the AI\'s (5b stored none)')
    assert.deepEqual(s.aiCheck.suggestion.remaining.map(strip), [{ code: 'po-price', severity: null, message: null }])
  })

  it('Outdated: no suggestion, no Apply or Dismiss; Check again; the steps stay', async () => {
    const { ID } = await proposedPo()
    await setField(ID, 'documentDate', '2026-01-01')
    const s = await status(ID)
    assert.equal(s.aiCheck.status, 'Outdated')
    assert.equal(s.aiCheck.suggestion, null)
    assert.ok(s.aiCheck.steps.length > 0)
    assert.deepEqual([s.aiCheck.canApply, s.aiCheck.canDismiss, s.aiCheck.canCheckAgain], [false, false, true])
  })

  it('Failed: the reason; Check again', async () => {
    const ID = await documentWith('senderName', TYPO)
    await storeResult(ID, 'Failed', { error: 'SAP could not be reached.', trace: [{ step: 1, tool: 'getParty', args: { number: '1' }, ok: false, summary: 'SAP could not be reached', ms: 4 }] })
    const s = await status(ID)
    assert.deepEqual([s.aiCheck.status, s.aiCheck.note], ['Failed', 'SAP could not be reached.'])
    assert.deepEqual([s.aiCheck.canApply, s.aiCheck.canDismiss, s.aiCheck.canCheckAgain], [false, false, true])
    assert.equal(s.aiCheck.steps[0].ok, false)
  })

  it('Running: no buttons', async () => {
    const ID = await documentWith()
    await cds.run(UPDATE('docx.Documents', ID).with({ agentStatus: 'Running', agentResult: JSON.stringify({ version: 1, running: { attempt: 1 } }), agentAt: new Date().toISOString() }))
    const s = await status(ID)
    assert.equal(s.aiCheck.status, 'Running')
    assert.deepEqual([s.aiCheck.canApply, s.aiCheck.canDismiss, s.aiCheck.canCheckAgain], [false, false, false])
    assert.deepEqual(s.aiCheck.steps, [])
  })

  it('Off (no model, as in production today): one note, no source, no buttons, every field there', async () => {
    process.env.LLM_MOCK = ''
    try {
      const ID = await documentWith()
      const ai = strip((await status(ID)).aiCheck)
      assert.deepEqual(Object.keys(ai).sort(), ['ai', 'canApply', 'canCheckAgain', 'canDismiss', 'checkedAt', 'decision', 'explanations', 'fingerprint', 'note', 'source', 'status', 'steps', 'suggestion'])
      assert.equal(ai.ai, null)
      assert.equal(ai.status, 'Off')
      assert.match(ai.note, /No AI model is configured/)
      assert.deepEqual([ai.source, ai.suggestion, ai.decision, ai.fingerprint, ai.steps, ai.canApply, ai.canDismiss, ai.canCheckAgain], [null, null, null, null, [], false, false, false])
    } finally { process.env.LLM_MOCK = 'true' }
  })

  it('Off, and an AI result stored before it was switched off: still Off, nothing of it shown', async () => {
    const ID = await documentWith('senderName', TYPO)
    await storeResult(ID, 'Proposed', { ...RULES_PROPOSAL, source: 'ai' })
    process.env.AGENT_ENABLED = 'false'
    const ai = (await status(ID)).aiCheck
    assert.deepEqual([ai.status, ai.suggestion, ai.canApply], ['Off', null, false])
  })

  it('a result of the rules-based check: shown with source "rules", also with the AI off', async () => {
    const ID = await documentWith('senderName', TYPO)
    await storeResult(ID, 'Proposed', RULES_PROPOSAL)
    process.env.AGENT_ENABLED = 'false'
    const ai = (await status(ID)).aiCheck
    assert.deepEqual([ai.status, ai.source, ai.canApply, ai.canDismiss, ai.canCheckAgain], ['Proposed', 'rules', true, true, false])
    assert.equal(ai.suggestion.summary, RULES_PROPOSAL.proposal.summary)
    assert.deepEqual(ai.steps.map(strip), [{ step: 1, text: RULES_PROPOSAL.trace[0].text, ok: true, ms: 3 }])
    assert.match(ai.note, /switched off/, 'the AI part is still said to be off')
  })
})

describe('what Submit will do: from the deployment\'s submit mode, never fixed text', () => {
  it('park (the default)', async () => {
    const ID = await documentWith()
    assert.equal((await status(ID)).submitNote, 'Submit will park this invoice in SAP.')
  })
  it('post for this system (S4_GROW_SUBMIT_MODE=post)', async () => {
    process.env.S4_GROW_SUBMIT_MODE = 'post'
    const ID = await documentWith()
    assert.equal((await status(ID)).submitNote, 'Submit will post this invoice in SAP.')
  })
  it('post for every system (S4_SUBMIT_MODE=post)', async () => {
    process.env.S4_SUBMIT_MODE = 'post'
    const ID = await documentWith()
    assert.equal((await status(ID)).submitNote, 'Submit will post this invoice in SAP.')
  })
  it('a submitted document: no note', async () => {
    const ID = await documentWith()
    const r = await call('POST', `/Documents(${ID})/ReviewService.submit`, { target: 'Grow' })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal((await status(ID)).submitNote, null)
  })
})

// ---- Apply ----------------------------------------------------------------------------------------
describe('applyAgentProposal', () => {
  it('a supplier: set through the same path as a person\'s pick, remembered, History with the user and before -> after, checked again, Applied; nothing posted', async () => {
    const posts = sap.state.posts.length
    const { ID, s } = await proposedSupplier()
    tripwire()
    const r = await apply(ID, s.aiCheck.fingerprint)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.aiCheck.status, 'Applied')
    assert.equal(sap.state.posts.length, posts, 'Apply posted to SAP')

    const after = await raw(ID)
    assert.deepEqual([after.sapSupplier, after.sapSupplierName, after.validationStatus, after.agentStatus], ['100010', 'Domestic MY Supplier 1', 'Valid', 'Applied'])
    assert.equal(after.status, 'Reviewed')
    const h = await history(ID)
    const line = h.find(x => /^Applied the AI suggestion/.test(x.text))
    assert.ok(line, h.map(x => x.text).join(' / '))
    assert.equal(line.userId, 'alice')
    assert.equal(line.text, 'Applied the AI suggestion: SAP supplier (none) → Domestic MY Supplier 1 (100010)')

    // the decision is on the result, and the panel shows it
    const st = await status(ID)
    assert.deepEqual([st.aiCheck.status, st.aiCheck.decision.action, st.aiCheck.decision.byName], ['Applied', 'Applied', 'Alice'])
    assert.deepEqual(st.aiCheck.decision.changes.map(c => [c.label, c.from, c.to, c.toName]), [['SAP supplier', null, '100010', 'Domestic MY Supplier 1']])
    assert.deepEqual([st.aiCheck.canApply, st.aiCheck.canDismiss], [false, false])
    assert.equal(st.readyToSubmit, true)
    assert.equal(st.submitNote, 'Submit will park this invoice in SAP.')

    // the next invoice with the same misspelt name finds the supplier by itself (the pick was remembered)
    const next = await documentWith('senderName', (await field(ID, 'senderName')).value)
    const m = await call('GET', `/Documents(${next})/ReviewService.supplierMatch()`)
    assert.deepEqual([m.json.supplier, m.json.how], ['100010', 'alias'])

    // Submit is the separate, existing action: one invoice, to the applied supplier
    const sub = await call('POST', `/Documents(${ID})/ReviewService.submit`, { target: 'Grow' })
    assert.equal(sub.status, 200, JSON.stringify(sub.json))
    assert.equal(sap.state.posts.length, posts + 1)
    assert.equal(sap.state.posts.at(-1).InvoicingParty, '100010')
    assert.equal(calls.length, 0, 'the AI model was asked during Apply or Submit')
  })

  it('a field: the value changed and confirmed, the PO copied to the document, History before -> after', async () => {
    const { ID, s } = await proposedPo()
    const r = await apply(ID, s.aiCheck.fingerprint)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    const f = await field(ID, 'purchaseOrderNumber')
    assert.deepEqual([f.value, f.reviewed], ['4500000174', true])
    const after = await raw(ID)
    assert.deepEqual([after.purchaseOrderNumber, after.validationStatus, after.agentStatus], ['4500000174', 'Valid', 'Applied'])
    const h = await history(ID)
    assert.equal(h.find(x => /^Applied the AI suggestion/.test(x.text))?.text, `Applied the AI suggestion: ${f.label} 4500000175 → 4500000174`)
    assert.ok(!h.some(x => x.text.startsWith(`Changed ${f.label}: 4500000175`)), 'one History line for the apply, not one more per field')
  })

  it('a suggestion of the rules-based check: applied the same way, named so in the History, also with the AI off', async () => {
    const ID = await documentWith('senderName', TYPO)
    const fp = await storeResult(ID, 'Proposed', RULES_PROPOSAL)
    process.env.AGENT_ENABLED = 'false'
    const r = await apply(ID, fp)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal((await raw(ID)).sapSupplier, '100010')
    assert.ok((await history(ID)).some(x => x.text === 'Applied the exact-check suggestion: SAP supplier (none) → Domestic MY Supplier 1 (100010)'))
  })

  it('stays Applied when the SAP check after it is clean (not cleared like an old result)', async () => {
    const { ID, s } = await proposedPo()
    await apply(ID, s.aiCheck.fingerprint)
    const v = await call('POST', `/Documents(${ID})/ReviewService.validate`, { target: 'Grow' })
    assert.equal(v.status, 200)
    assert.equal((await raw(ID)).agentStatus, 'Applied')
  })

  it('takes only the fingerprint: no other parameter exists', async () => {
    const meta = await fetch(test.url + BASE + '/$metadata', { headers: { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') } }).then(r => r.text())
    const action = meta.match(/<Action Name="applyAgentProposal"[\s\S]*?<\/Action>/)?.[0] || ''
    const params = [...action.matchAll(/<Parameter Name="(\w+)"/g)].map(m => m[1])
    assert.deepEqual(params, ['in', 'fingerprint'])
    const dis = meta.match(/<Action Name="dismissAgentProposal"[\s\S]*?<\/Action>/)?.[0] || ''
    assert.deepEqual([...dis.matchAll(/<Parameter Name="(\w+)"/g)].map(m => m[1]), ['in'])
  })

  describe('refused, and nothing changes', () => {
    const unchanged = async (ID, before) => {
      const now = await raw(ID)
      assert.deepEqual([now.sapSupplier, now.agentStatus, now.purchaseOrderNumber], [before.sapSupplier, before.agentStatus, before.purchaseOrderNumber])
    }
    it('no fingerprint: 400', async () => {
      const { ID } = await proposedPo()
      const before = await raw(ID)
      assert.equal((await apply(ID, '')).status, 400)
      await unchanged(ID, before)
    })
    it('another fingerprint than the proposal\'s (the screen showed other values): 409', async () => {
      const { ID } = await proposedPo()
      const before = await raw(ID)
      const r = await apply(ID, 'f'.repeat(64))
      assert.equal(r.status, 409)
      assert.match(r.json.error.message, /values/i)
      await unchanged(ID, before)
    })
    it('a field edited after the proposal: 409, Outdated', async () => {
      const { ID, s } = await proposedPo()
      await setField(ID, 'documentDate', '2026-01-01')
      const before = await raw(ID)
      const r = await apply(ID, s.aiCheck.fingerprint)
      assert.equal(r.status, 409)
      await unchanged(ID, before)
      assert.equal((await status(ID)).aiCheck.status, 'Outdated')
    })
    it('no proposal (Explained), or already applied: 409', async () => {
      const ID = await documentWith('senderName', TYPO)
      const fp = await storeResult(ID, 'Explained', { explanations: [{ issueCode: 'vendor', text: 'x' }] })
      assert.equal((await apply(ID, fp)).status, 409)
      const { ID: id2, s } = await proposedPo()
      assert.equal((await apply(id2, s.aiCheck.fingerprint)).status, 200)
      assert.equal((await apply(id2, s.aiCheck.fingerprint)).status, 409)
    })
    it('an AI suggestion while the AI check is switched off: 409', async () => {
      const { ID, s } = await proposedPo()
      process.env.AGENT_ENABLED = 'false'
      const before = await raw(ID)
      const r = await apply(ID, s.aiCheck.fingerprint)
      assert.equal(r.status, 409)
      await unchanged(ID, before)
    })
    it('the supplier was blocked in SAP since: 409, nothing applied', async () => {
      const { ID, s } = await proposedSupplier()
      sap.state.vendors.find(x => x.Supplier === '100010').PostingIsBlocked = true
      require('../../srv/lib/s4-lookup').clearCache()
      const before = await raw(ID)
      const r = await apply(ID, s.aiCheck.fingerprint)
      assert.equal(r.status, 409)
      assert.match(r.json.error.message, /blocked/)
      await unchanged(ID, before)
    })
    it('SAP cannot be reached: 424, nothing applied', async () => {
      const { ID, s } = await proposedSupplier()
      require('../../srv/lib/s4-lookup').clearCache()
      sap.state.failNextGets = 5
      const before = await raw(ID)
      const r = await apply(ID, s.aiCheck.fingerprint)
      sap.state.failNextGets = 0
      assert.equal(r.status, 424)
      await unchanged(ID, before)
    })
    it('a submitted document: 409', async () => {
      const { ID, s } = await proposedPo()
      await cds.run(UPDATE('docx.Documents', ID).with({ status: 'Submitted', submittedRef: 'X' }))
      assert.equal((await apply(ID, s.aiCheck.fingerprint)).status, 409)
    })
    it('two clicks at once: one applies, the other is refused', async () => {
      const { ID, s } = await proposedPo()
      const rs = await Promise.all([apply(ID, s.aiCheck.fingerprint), apply(ID, s.aiCheck.fingerprint)])
      assert.deepEqual(rs.map(r => r.status).sort(), [200, 409])
      assert.equal((await history(ID)).filter(x => /^Applied the AI suggestion/.test(x.text)).length, 1)
    })
  })
})

// ---- Dismiss --------------------------------------------------------------------------------------
describe('dismissAgentProposal', () => {
  it('status and History with the user only; the fields, the supplier and the SAP check stay', async () => {
    const { ID } = await proposedPo()
    const before = await raw(ID)
    const r = await dismiss(ID)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.aiCheck.status, 'Dismissed')
    const now = await raw(ID)
    assert.deepEqual([now.agentStatus, now.sapSupplier, now.purchaseOrderNumber, now.validationStatus], ['Dismissed', before.sapSupplier, before.purchaseOrderNumber, before.validationStatus])
    assert.equal((await field(ID, 'purchaseOrderNumber')).value, '4500000175')
    const line = (await history(ID)).find(x => /^Dismissed the AI suggestion/.test(x.text))
    assert.ok(line)
    assert.equal(line.userId, 'alice')
    assert.equal(line.text, 'Dismissed the AI suggestion: Change the purchase order number from 4500000175 to 4500000174.')
    const st = await status(ID)
    assert.deepEqual([st.aiCheck.decision.action, st.aiCheck.decision.byName], ['Dismissed', 'Alice'])
    assert.deepEqual([st.aiCheck.canApply, st.aiCheck.canDismiss, st.aiCheck.canCheckAgain], [false, false, true])
  })

  it('nothing to dismiss: 409', async () => {
    const ID = await documentWith('senderName', TYPO)
    await storeResult(ID, 'Explained', { explanations: [{ issueCode: 'vendor', text: 'x' }] })
    assert.equal((await dismiss(ID)).status, 409)
  })

  it('Check again after Dismiss asks the model again (a person asked), once', async () => {
    const { ID } = await proposedPo()
    await dismiss(ID)
    model(() => finish({ explanations: [{ issueCode: 'po-missing', text: 'Asked again.' }] }))
    const r = await checkDocument(ID)
    assert.equal(r.status, 200)
    const s = await settled(ID)
    assert.equal(s.aiCheck.status, 'Explained')
    assert.equal(calls.length, 1)
  })
})

describe('the actions cannot post', () => {
  it('srv/handlers/agent.js loads no submit code and makes no POST', () => {
    const src = fs.readFileSync(path.join(ROOT, 'srv/handlers/agent.js'), 'utf8')
    assert.doesNotMatch(src, /require\([^)]*(\/s4'|s4\.js|s4-sales|s4-payment|submit)/)
    assert.doesNotMatch(src, /\.submit\s*\(|\.post\s*\(|method:\s*['"]POST/i)
  })
})
