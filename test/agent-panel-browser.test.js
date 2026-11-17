'use strict'
/**
 * The "AI check" panel on the review screen (app/ui5, build step 6), in a headless browser:
 *   npx playwright-core install chromium     (once)
 *   npm run test:agentpanel
 *
 * One process: the CAP service (cds.test, in-memory database, DOX replay), the fake SAP (test/fake-s4.js) and the
 * scripted AI model (LLM_MOCK=true plus a script; no AI service is called). Submit mode post, as in production.
 * The browser logs in as CAP's mocked user alice, so the panel and the History can name who applied.
 * Nothing leaves the machine except the UI5 library download (ui5.sap.com).
 *
 * Each state is opened the way a person opens it (the review route) and checked by what is on the screen:
 *   Off (no model, production today) · Running, which turns into a result without a reload · a verified proposal:
 *   before -> after, the dry run, the lookups as steps; Apply, then the SAP check passes and Submit's note says
 *   "post" · Dismiss · Outdated · Failed · the exact check without a model ("Exact check · no AI"), Apply ·
 *   the exact check with what the AI added as its own part ("AI check", "AI can make mistakes"), and that part
 *   hidden while the AI check is switched off
 * After all of it the fake SAP has received no POST: the panel never submits.
 * SHOT_DIR=<folder> saves a screenshot of every state.
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const fake = require('./fake-s4')

const ROOT = path.join(__dirname, '..')
const SAMPLE = '01-invoice-DMS1-clean-PO4500000174.pdf'
const PDF = fs.readFileSync(path.join(ROOT, 'samples-grow', SAMPLE))
const TIMEOUT = Number(process.env.BROWSER_TIMEOUT || 90000)   // the first page load fetches UI5 from the internet
const SHOT_DIR = process.env.SHOT_DIR || ''

let sap
const ENV = {
  DOX_MODE: 'replay',
  S4_GROW_USER: 'comm', S4_GROW_PASSWORD: 'secret', S4_GROW_COMPANY_CODE: '1710', S4_GROW_TAX_CODE: 'V0', S4_GROW_GL_ACCOUNT: '600000',
  S4_GROW_SUBMIT_MODE: 'post', S4_SUBMIT_MODE: '',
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
const llm = require('../srv/lib/llm-client')
const { fingerprint } = require('../srv/lib/agent-state')
const BASE = '/odata/v4/review'
const AUTH = { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') }
const call = async (method, url, body, headers = { 'Content-Type': 'application/json' }) => {
  const res = await fetch(test.url + BASE + url, { method, headers: { ...AUTH, ...headers }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const status = async ID => (await call('GET', `/Documents(${ID})/ReviewService.getDocumentStatus()`)).json
async function settled (ID, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const s = await status(ID)
    if (s.aiCheck.status !== 'Running' || Date.now() > end) return s
    await sleep(100)
  }
}
const setField = async (ID, name, value) => {
  const f = (await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and lineNo eq 0 and name eq '${name}'`)).json.value[0]
  await call('PATCH', `/ExtractedFields(${f.ID})`, { value })
}
let copies = 0
async function documentWith (name, value) {
  const created = await call('POST', '/Documents', { fileName: SAMPLE, mimeType: 'application/pdf', folder: 'Panel', docType: 'invoice' })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  const ID = created.json.ID
  await call('PUT', `/Documents(${ID})/content`, Buffer.concat([PDF, Buffer.from(`\n% browser copy ${++copies}`)]), { 'Content-Type': 'application/pdf' })
  for (let i = 0; i < 75; i++) {
    const d = (await call('GET', `/Documents(${ID})`)).json
    if (d.status === 'Extracted' && d.validationStatus) break
    await sleep(200)
  }
  await setField(ID, 'documentNumber', `BROWSER-${copies}`)
  if (name) await setField(ID, name, value)
  return ID
}
async function storeResult (ID, agentStatus, result) {
  const fields = await cds.run(SELECT.from('docx.ExtractedFields').where({ document_ID: ID }))
  const doc = await cds.run(SELECT.one.from('docx.Documents').columns('sapSupplier').where({ ID }))
  const agentResult = { version: 1, fingerprint: fingerprint(fields, { sapSupplier: doc.sapSupplier }), explanations: [], proposal: null, trace: [], dropped: [], error: null, ...result }
  await cds.run(UPDATE('docx.Documents', ID).with({ agentStatus, agentResult: JSON.stringify(agentResult), agentAt: new Date().toISOString() }))
}
const finish = args => ({ toolCalls: [{ name: 'finish', arguments: args }] })
const tool = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const script = reply => { let n = 0; llm._setScript(async () => reply(++n)) }
const proposeSupplier = () => script(n => n === 1 ? tool('searchParties', { text: 'Domestic MY Suplier' })
  : n === 2 ? tool('getParty', { number: '100010' })
    : finish({ explanations: [{ issueCode: 'vendor', text: 'SAP spells the name "Domestic MY Supplier 1".' }], proposal: { changes: [{ kind: 'setSupplier', supplier: '100010' }], reason: 'The only close match, and not blocked.' } }))
const proposePo = () => script(n => n === 1 ? tool('findOpenPurchaseOrders', { supplier: '100010' })
  : finish({ explanations: [{ issueCode: 'po-missing', text: 'The supplier has one open PO, 4500000174.' }], proposal: { changes: [{ kind: 'setField', field: 'purchaseOrderNumber', value: '4500000174' }], reason: 'One digit differs.' } }))

let browser, page
const errors = []
const panel = () => page.locator('[id$="--aiPanel"]')
const panelText = async () => (await panel().innerText()).replace(/\s+/g, ' ')
// the panel itself, and the whole screen around it
const shot = async name => {
  if (!SHOT_DIR) return
  await panel().scrollIntoViewIfNeeded()
  await panel().screenshot({ path: path.join(SHOT_DIR, `ai-panel-${name}.png`) })
  await page.screenshot({ path: path.join(SHOT_DIR, `screen-${name}.png`) })
}
async function open (ID) {
  await page.goto(`${test.url}/ui5/webapp/index.html#/review/${ID}`)
  await panel().waitFor({ state: 'visible' })
}
const waitText = (re, ms = 20000) => page.waitForFunction(([src, flags]) => {
  const el = document.querySelector('[id$="--aiPanel"]')
  return !!el && new RegExp(src, flags).test(el.innerText.replace(/\s+/g, ' '))
}, [re.source, re.flags], { timeout: ms })
const button = name => panel().getByRole('button', { name })

before(async () => {
  sap = await fake.start()
  process.env.S4_GROW_URL = sap.url
  // two close names and two open POs with the invoice's amount: the exact check is not sure, so the model's proposal
  // is the AI part on top of it; one clearly close name with its own PO: the exact check proposes by itself
  sap.state.vendors.push({ Supplier: '100010', SupplierName: 'Domestic MY Supplier 1', PostingIsBlocked: false })
  sap.state.vendors.push({ Supplier: '100011', SupplierName: 'Domestic MY Supplier 2', PostingIsBlocked: false })
  sap.state.vendors.push({ Supplier: '100020', SupplierName: 'Uniq Supplies Trading Sdn Bhd', PostingIsBlocked: false })
  const item = { PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: '980.00', NetPriceQuantity: '1', Material: 'TG0011' }
  const order = (number, supplier) => ({ PurchaseOrder: number, Supplier: supplier, DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ ...item }] } })
  Object.assign(sap.state.orders, { 4500000174: order('4500000174', '100010'), 4500000188: order('4500000188', '100010'), 4500000190: order('4500000190', '100020') })
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true })
  const { chromium } = require('playwright-core')
  browser = await chromium.launch()
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, httpCredentials: { username: 'alice', password: '' } })
  page = await context.newPage()
  page.setDefaultTimeout(TIMEOUT)
  page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)))
})
after(async () => {
  await browser?.close()
  await sap?.stop()
  try { llm._setScript(null); llm._resetPause() } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

describe('the AI check panel on the review screen', () => {
  it('Off (no AI model, as in production today): one line, no buttons', async () => {
    llm._setScript(null)   // LLM_MOCK without a script: no model at all
    // a PO of another vendor: nothing for the exact check either (a misspelt name would be its case)
    const ID = await documentWith('purchaseOrderNumber', '4100000189')
    await open(ID)
    await waitText(/AI check.*Off/)
    const text = await panelText()
    assert.match(text, /No AI model is configured on this system/)
    assert.equal(await panel().getByRole('button').count(), 0, text)
    const box = await panel().boundingBox()
    assert.ok(box.height < 80, `the Off panel is ${box.height}px high: it should be one quiet line`)
    await shot('off')
  })

  it('Running, then the result arrives without a reload', async () => {
    script(() => finish({ explanations: [{ issueCode: 'vendor', text: 'Not used.' }] }))
    const ID = await documentWith()
    await cds.run(UPDATE('docx.Documents', ID).with({ agentStatus: 'Running', agentResult: JSON.stringify({ version: 1, running: { attempt: 1 } }), agentAt: new Date().toISOString() }))
    await open(ID)
    await waitText(/AI check.*Checking/)
    assert.equal(await button('Apply suggestion').count(), 0)
    await shot('running')
    await storeResult(ID, 'Explained', { explanations: [{ issueCode: 'vendor', text: 'The name on the invoice is spelt differently in SAP.' }], trace: [{ step: 1, tool: 'searchParties', args: { text: 'Domestic' }, ok: true, summary: '1 supplier', ms: 12 }] })
    await waitText(/The name on the invoice is spelt differently in SAP\./)
    await shot('explained')
  })

  let proposedId
  it('the exact check is not sure, the AI proposes: two labelled parts; the AI\'s explanation, before -> after, the dry run, its lookups; Apply and Dismiss', async () => {
    proposeSupplier()
    proposedId = await documentWith('senderName', 'Domestic MY Suplier 1')
    await call('POST', `/Documents(${proposedId})/ReviewService.checkDocument`, {})
    assert.equal((await settled(proposedId)).aiCheck.status, 'Proposed')
    await open(proposedId)
    await waitText(/Suggested change \(AI\)/)
    const text = await panelText()
    assert.match(text, /^Exact check · no AI/)
    assert.match(text, /Closest names: Domestic MY Supplier 1 \(100010\) 0\.95; Domestic MY Supplier 2 \(100011\) 0\.89/)
    assert.match(text, /AI check.*Suggestion.*AI can make mistakes/)
    assert.match(text, /SAP spells the name "Domestic MY Supplier 1"\./)
    assert.match(text, /SAP supplier.*\(none\).*→.*Domestic MY Supplier 1 \(100010\)/)
    assert.match(text, /With this change the document passes the SAP check/)
    assert.ok(text.indexOf('Closest names') < text.indexOf('AI can make mistakes'), 'the exact check comes first')
    assert.ok(await button('Apply suggestion').isVisible())
    assert.ok(await button('Dismiss').isVisible())
    await panel().getByText(/Show AI lookups \(2\)/).click()
    await waitText(/1\. Searched the SAP suppliers for "Domestic MY Suplier"/)
    await waitText(/2\. Read SAP supplier 100010/)
    await shot('proposed')
  })

  it('Apply: one click, the panel says who applied it and that Submit will post; the SAP check passes; nothing posted', async () => {
    const posts = sap.state.posts.length
    await button('Apply suggestion').click()
    await waitText(/Applied by Alice/)
    await waitText(/Submit will post this invoice in SAP\./)
    const text = await panelText()
    assert.match(text, /SAP supplier.*\(none\).*→.*Domestic MY Supplier 1 \(100010\)/)
    assert.equal(await button('Apply suggestion').count(), 0)
    // the re-check shows on the screen: the supplier is set and the SAP check passed
    await page.waitForFunction(() => /Passed validation/.test(document.body.innerText))
    // the supplier box is read again from the server after Apply (a moment later)
    await page.waitForFunction(() => (document.querySelector('[id$="--supplierInput-inner"]')?.value || '').includes('100010'))
    assert.equal(sap.state.posts.length, posts, 'the panel posted to SAP')
    await shot('applied')
  })

  it('Dismiss: the panel says who dismissed it; Check again is offered', async () => {
    proposePo()
    const ID = await documentWith('purchaseOrderNumber', '4500000175')
    await call('POST', `/Documents(${ID})/ReviewService.checkDocument`, {})
    assert.equal((await settled(ID)).aiCheck.status, 'Proposed')
    await open(ID)
    await waitText(/4500000175.*→.*4500000174/)
    await button('Dismiss').click()
    await waitText(/Dismissed by Alice/)
    assert.ok(await button('Check again').isVisible())
    await shot('dismissed')
  })

  it('Outdated: the old result greyed, no Apply; Check again', async () => {
    proposePo()
    const ID = await documentWith('purchaseOrderNumber', '4500000175')
    await call('POST', `/Documents(${ID})/ReviewService.checkDocument`, {})
    await settled(ID)
    await setField(ID, 'documentDate', '2026-01-01')
    await open(ID)
    await waitText(/Outdated/)
    assert.match(await panelText(), /The fields changed after this check/)
    assert.equal(await button('Apply suggestion').count(), 0)
    assert.ok(await button('Check again').isVisible())
    await shot('outdated')
  })

  it('Failed: the reason in plain words; Check again', async () => {
    script(() => finish({ explanations: [{ issueCode: 'vendor', text: 'x' }] }))
    const ID = await documentWith('senderName', 'Domestic MY Suplier 1 zz')
    await storeResult(ID, 'Failed', { error: 'The AI model is not running.' })
    await open(ID)
    await waitText(/AI check.*Failed/)
    assert.match(await panelText(), /The AI model is not running\./)
    assert.ok(await button('Check again').isVisible())
    await shot('failed')
  })

  it('the exact check alone, no AI model: labelled "Exact check · no AI", no AI disclaimer, Apply works', async () => {
    llm._setScript(null)
    const ID = await documentWith('senderName', 'Uniq Supplies Tradng')
    await setField(ID, 'purchaseOrderNumber', '4500000190')
    await call('POST', `/Documents(${ID})/ReviewService.checkDocument`, {})
    assert.equal((await settled(ID)).aiCheck.source, 'rules')
    await open(ID)
    await waitText(/Exact check · no AI.*Suggestion/)
    const text = await panelText()
    assert.match(text, /closest name is Uniq Supplies Trading Sdn Bhd \(100020\), similarity 0\.95/)
    assert.match(text, /SAP supplier.*\(none\).*→.*Uniq Supplies Trading Sdn Bhd \(100020\)/)
    assert.doesNotMatch(text, /AI check|AI can make mistakes/, 'an AI label on the exact check')
    assert.doesNotMatch(text, /No AI model is configured/, 'the AI\'s Off note on an exact check')
    await shot('rules')
    await button('Apply suggestion').click()
    await waitText(/Applied by Alice/)
  })

  it('the exact check with an AI part, then the AI check switched off: only the AI part disappears', async () => {
    script(() => finish({ explanations: [{ issueCode: 'vendor', text: 'Two SAP suppliers differ only in the last digit; the bank account fits 100010.' }] }))
    const ID = await documentWith('senderName', 'Domestic MY Supplier 9')
    await call('POST', `/Documents(${ID})/ReviewService.checkDocument`, {})
    assert.ok((await settled(ID)).aiCheck.ai, 'an AI part')
    await open(ID)
    await waitText(/AI can make mistakes.*bank account fits 100010/)
    await shot('rules-with-ai')
    process.env.AGENT_ENABLED = 'false'
    try {
      await page.goto('about:blank')   // the same route again would not reload the screen
      await open(ID)
      await waitText(/Exact check · no AI/)
      const text = await panelText()
      assert.match(text, /Closest names/)
      assert.doesNotMatch(text, /AI check|AI can make mistakes|bank account/)
      await shot('rules-ai-off')
    } finally { process.env.AGENT_ENABLED = '' }
  })

  it('no script error on any of these pages, and nothing was posted to SAP', () => {
    assert.deepEqual(errors, [])
    assert.equal(sap.state.posts.length, 0)
  })
})
