'use strict'
/**
 * Characterization tests: what the service does TODAY, end to end, in one process (cds.test).
 * They pin the behaviour before the refactor (docs/refactor-plan.md) so every move can be checked against them.
 *
 *   npm run test:integration
 *
 * DOX runs in replay mode (the recorded extraction of samples-grow/01-..., no DOX call) and SAP is the fake in
 * test/fake-s4.js, reached through the real HTTP client, so submit goes the same way it goes against Grow.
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
// The environment is read when the service starts and on every call, so it is set before cds.test.
const ENV = {
  DOX_MODE: 'replay',
  S4_GROW_USER: 'comm',
  S4_GROW_PASSWORD: 'secret',
  S4_GROW_COMPANY_CODE: '1710',
  S4_GROW_TAX_CODE: 'V0',
  S4_GROW_GL_ACCOUNT: '600000',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'warn'
}
const saved = {}
for (const k of [...Object.keys(ENV), 'S4_GROW_URL']) saved[k] = process.env[k]
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const BASE = '/odata/v4/review'

// plain fetch: the answers (status + JSON) are what the UI sees, errors included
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
async function waitFor (ID, done = ['Extracted', 'Failed', 'Duplicate', 'Needs type'], ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const d = await get(ID)
    if (done.includes(d.status) || Date.now() > end) return d
    await sleep(200)
  }
}
// the two calls the UI5 upload makes: POST the document, then PUT the file (extraction starts after the PUT)
async function upload (fileName, buffer, extra = {}) {
  const created = await call('POST', '/Documents', { fileName, mimeType: 'application/pdf', folder: 'Test', ...extra })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  const put = await call('PUT', `/Documents(${created.json.ID})/content`, buffer, { 'Content-Type': 'application/pdf' })
  assert.ok([200, 204].includes(put.status), `PUT content: ${put.status}`)
  return created.json.ID
}
const action = (ID, name, body = {}) => call('POST', `/Documents(${ID})/ReviewService.${name}`, body)
const remove = ID => call('DELETE', `/Documents(${ID})`)

before(async () => {
  sap = await fake.start()
  process.env.S4_GROW_URL = sap.url
  // what SAP Grow has for sample 01: its supplier and its purchase order
  sap.state.vendors.push({ Supplier: '100010', SupplierName: 'Domestic MY Supplier 1', PostingIsBlocked: false })
  sap.state.orders['4500000174'] = {
    PurchaseOrder: '4500000174', Supplier: '100010', DocumentCurrency: 'MYR', CompanyCode: '1710',
    to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC' }] }
  }
})
after(async () => {
  await sap?.stop()
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

describe('upload and extract (DOX replay)', () => {
  let ID
  it('accepts a PDF in two calls and extracts it in the background', async () => {
    ID = await upload(SAMPLE, PDF, { docType: 'invoice' })
    const d = await waitFor(ID)
    assert.equal(d.status, 'Extracted', d.errorText)
    assert.equal(d.docType, 'invoice')
    assert.equal(d.typeChosen, true)
    assert.equal(d.fileSize, PDF.length)
    assert.ok(d.fileHash)
    assert.ok(d.schemaName, 'replay keeps the schema, like a real extraction')
    assert.equal(d.folder, 'Test')
  })

  it('stores the recorded fields and copies supplier and PO to the document', async () => {
    const { json } = await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID}&$top=200`)
    const header = Object.fromEntries(json.value.filter(f => f.lineNo === 0).map(f => [f.name, f.value]))
    assert.equal(header.documentNumber, 'DMS1-INV-26-1021')
    assert.equal(header.purchaseOrderNumber, '4500000174')
    assert.ok(json.value.some(f => f.lineNo === 1 && f.name === 'materialNumber' && f.value === 'TG0011'))
    const d = await get(ID)
    assert.equal(d.supplierName, 'Domestic MY Supplier 1')
    assert.equal(d.purchaseOrderNumber, '4500000174')
  })

  it('validates automatically after extraction, against Grow', async () => {
    const d = await get(ID)
    assert.equal(d.validationTarget, 'Grow')
    assert.ok(['Valid', 'Invalid'].includes(d.validationStatus), String(d.validationStatus))
  })

  it('refuses a file type Document AI cannot read (415)', async () => {
    const r = await call('POST', '/Documents', { fileName: 'notes.txt', mimeType: 'text/plain' })
    assert.equal(r.status, 415)
  })

  it('marks the same file uploaded again as Duplicate of the first', async () => {
    const copy = await upload('copy-' + SAMPLE, PDF, { docType: 'invoice' })
    const d = await get(copy) // known when the upload answers, no waiting
    assert.equal(d.status, 'Duplicate')
    assert.equal(d.duplicateOf, ID)
    assert.equal((await remove(copy)).status, 204)
  })

  it('refuses to create or delete fields (405)', async () => {
    assert.equal((await call('POST', '/ExtractedFields', { name: 'x' })).status, 405)
  })
})

describe('validate', () => {
  let ID
  before(async () => {
    ID = await upload(SAMPLE, Buffer.concat([PDF, Buffer.from('\n% validate')]), { docType: 'invoice' })
    await waitFor(ID)
  })

  it('answers VALID with the payload hash, and stores the result on the document', async () => {
    const r = await action(ID, 'validate', { target: 'Grow' })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.status, 'VALID', JSON.stringify(r.json.errors))
    assert.ok(r.json.payloadHash)
    const d = await get(ID)
    assert.equal(d.validationStatus, 'Valid')
    assert.equal(d.payloadHash, r.json.payloadHash)
    assert.equal(d.stage, 'ready')
  })

  it('answers INVALID when SAP does not know the PO, and the stage goes back to review', async () => {
    const { json } = await call('GET', `/ExtractedFields?$filter=document_ID eq ${ID} and lineNo eq 0 and name eq 'purchaseOrderNumber'`)
    const field = json.value[0]
    assert.equal((await call('PATCH', `/ExtractedFields(${field.ID})`, { value: '4599999999' })).status, 200)
    const r = await action(ID, 'validate', { target: 'Grow' })
    assert.equal(r.json.status, 'INVALID')
    assert.ok(r.json.errors.some(e => e.severity === 'error'))
    const d = await get(ID)
    assert.equal(d.validationStatus, 'Invalid')
    assert.equal(d.status, 'Reviewed') // a saved correction makes an Extracted document Reviewed
    assert.equal(d.stage, 'review')
  })

  it('refuses to submit an invalid document (422), nothing reaches SAP', async () => {
    const posts = sap.state.posts.length
    const r = await action(ID, 'submit', { target: 'Grow' })
    assert.equal(r.status, 422)
    assert.equal(sap.state.posts.length, posts)
  })
})

describe('submit to SAP (fake Grow)', () => {
  let ID
  before(async () => {
    ID = await upload(SAMPLE, Buffer.concat([PDF, Buffer.from('\n% submit')]), { docType: 'invoice' })
    await waitFor(ID)
  })

  it('parks the supplier invoice in SAP and marks the document Submitted', async () => {
    const posts = sap.state.posts.length
    const r = await action(ID, 'submit', { target: 'Grow' })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.status, 'Submitted')
    assert.ok(r.json.submittedRef)
    assert.equal(r.json.stage, 'submitted')
    assert.equal(sap.state.posts.length, posts + 1)
    const body = sap.state.posts.at(-1)
    assert.equal(body.InvoicingParty, '100010')
    assert.equal(body.SupplierInvoiceIDByInvcgParty, 'DMS1-INV-26-1021')
    assert.equal(body.SupplierInvoiceStatus, 'A') // parked (S4_SUBMIT_MODE default)
  })

  it('is idempotent: a second submit sends nothing', async () => {
    const posts = sap.state.posts.length
    const r = await action(ID, 'submit', { target: 'Grow' })
    assert.equal(r.status, 200)
    assert.equal(sap.state.posts.length, posts)
  })

  it('writes the history', async () => {
    const { json } = await call('GET', `/History?$filter=documentID eq ${ID}`)
    const texts = json.value.map(h => h.text)
    assert.ok(texts.includes('Uploaded'))
    assert.ok(texts.includes('Extraction finished'))
    assert.ok(texts.some(t => t.startsWith('Submitted to SAP Grow as supplier invoice: ')), texts.join(' | '))
  })

  it('blocks delete after posting (409)', async () => {
    const r = await remove(ID)
    assert.equal(r.status, 409)
    assert.match(r.json.error.message, /already sent to SAP/)
    assert.equal((await get(ID)).status, 'Submitted')
  })

  it('blocks setType, validate, extract and a new file after posting (409)', async () => {
    assert.equal((await action(ID, 'setType', { docType: 'purchaseOrder' })).status, 409)
    assert.equal((await action(ID, 'validate', { target: 'Grow' })).status, 409)
    assert.equal((await action(ID, 'extract')).status, 409)
    const put = await call('PUT', `/Documents(${ID})/content`, PDF, { 'Content-Type': 'application/pdf' })
    assert.equal(put.status, 409)
  })

  // Since build step 4 the SAP duplicate is found by the check (validation.js), when the document arrives, so submit
  // refuses it before calling SAP (422, like any invalid document). Before, it was found only inside the SAP call (424).
  it('refuses to post the same invoice number from the same vendor twice: invalid from extraction on, 422 at submit', async () => {
    const again = await upload(SAMPLE, Buffer.concat([PDF, Buffer.from('\n% second copy')]), { docType: 'invoice' })
    await waitFor(again)
    let d = await get(again)
    for (let i = 0; i < 25 && !d.validationStatus; i++) { await sleep(200); d = await get(again) }
    assert.equal(d.validationStatus, 'Invalid')
    assert.ok(JSON.parse(d.validationIssues).some(i => i.code === 'duplicate' && i.severity === 'error'), d.validationIssues)
    const posts = sap.state.posts.length
    const r = await action(again, 'submit', { target: 'Grow' })
    assert.equal(r.status, 422)
    assert.match(r.json.error.message, /SAP already has invoice DMS1-INV-26-1021 from this vendor/)
    assert.equal(sap.state.posts.length, posts)
    assert.equal((await remove(again)).status, 204)
  })

  it('shows SAP\'s own reason when SAP rejects the invoice (424), and the document stays submittable', async () => {
    const other = await upload(SAMPLE, Buffer.concat([PDF, Buffer.from('\n% rejected')]), { docType: 'invoice' })
    await waitFor(other)
    sap.state.invoices.length = 0 // forget the invoice posted above, so the duplicate protection does not answer first
    const saveReject = sap.state.rejectAmount
    sap.state.rejectAmount = '980.00'
    try {
      const r = await action(other, 'submit', { target: 'Grow' })
      assert.equal(r.status, 424)
      assert.match(r.json.error.message, /Tax code V9 is not defined/)
    } finally { sap.state.rejectAmount = saveReject }
    await sleep(500) // the error text is written in its own transaction, right after the answer
    const d = await get(other)
    assert.equal(d.status, 'Extracted')
    assert.equal(d.submittedRef, null)
    assert.match(d.errorText || '', /Tax code V9/)
  })
})

describe('setType', () => {
  let ID
  before(async () => {
    ID = await upload(SAMPLE, Buffer.concat([PDF, Buffer.from('\n% settype')]), { docType: 'invoice' })
    await waitFor(ID)
  })

  it('refuses an unknown type (400) and leaves the document as it was', async () => {
    const r = await action(ID, 'setType', { docType: 'salesOrder' })
    assert.equal(r.status, 400)
    assert.equal((await get(ID)).docType, 'invoice')
  })

  it('changes the type, drops the old fields and extracts again', async () => {
    const r = await action(ID, 'setType', { docType: 'purchaseOrder' })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.docType, 'purchaseOrder')
    assert.equal(r.json.status, 'Extracted') // the replay recording of this file is used again
    assert.equal(r.json.typeChosen, true)
    assert.equal(r.json.supplierName, null) // a purchase order has a customer, not a supplier
    const { json } = await call('GET', `/History?$filter=documentID eq ${ID}`)
    assert.ok(json.value.some(h => h.text === 'Document type set to purchaseOrder'))
  })

  it('can be deleted while not posted', async () => {
    assert.equal((await remove(ID)).status, 204)
    assert.equal((await call('GET', `/Documents(${ID})`)).status, 404)
  })
})
