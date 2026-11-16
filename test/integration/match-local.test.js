'use strict'
/**
 * duplicate-local: another document in Docu AI with the same supplier and invoice number (build step 4).
 *   npm run test:integration
 *
 * Samples 01 and 06 of samples-grow/ are two different PDF files (different bytes, so the file-hash check does not
 * see them as one) of the same invoice: Domestic MY Supplier 1, DMS1-INV-26-1021. The validation of either one must
 * warn about the other. It is a warning: the document stays Valid.
 *
 * One process (cds.test), an in-memory database, DOX in replay mode, SAP is the fake in test/fake-s4.js.
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const fake = require('../fake-s4')

const ROOT = path.join(__dirname, '../..')
const FIRST = '01-invoice-DMS1-clean-PO4500000174.pdf'
const RESENT = '06-invoice-DMS1-resent-duplicate-of-01.pdf'
const pdf = name => fs.readFileSync(path.join(ROOT, 'samples-grow', name))

let sap
const ENV = {
  DOX_MODE: 'replay',
  S4_GROW_USER: 'comm', S4_GROW_PASSWORD: 'secret', S4_GROW_COMPANY_CODE: '1710', S4_GROW_TAX_CODE: 'V0', S4_GROW_GL_ACCOUNT: '600000',
  CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:',
  CDS_LOG_LEVELS_DOCX: 'silent'
}
const saved = {}
for (const k of [...Object.keys(ENV), 'S4_GROW_URL']) saved[k] = process.env[k]
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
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
  const created = await call('POST', '/Documents', { fileName, mimeType: 'application/pdf', folder: 'Match', docType: 'invoice' })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  await call('PUT', `/Documents(${created.json.ID})/content`, buffer, { 'Content-Type': 'application/pdf' })
  const end = Date.now() + 15000
  for (;;) {
    const d = await get(created.json.ID)
    if (['Extracted', 'Failed', 'Duplicate'].includes(d.status) && (d.status !== 'Extracted' || d.validationStatus) || Date.now() > end) return d
    await sleep(200)
  }
}
const validate = async ID => (await call('POST', `/Documents(${ID})/ReviewService.validate`, { target: 'Grow' })).json
const local = r => (r.errors || []).filter(e => e.code === 'duplicate-local')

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
  await sap?.stop()
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

describe('duplicate-local', () => {
  let first, resent

  it('the first upload of the invoice: no warning, valid', async () => {
    first = await upload(FIRST, pdf(FIRST))
    assert.equal(first.status, 'Extracted', first.errorText)
    assert.equal(first.validationStatus, 'Valid', first.validationIssues)
    assert.deepEqual(JSON.parse(first.validationIssues), [])
  })

  it('the same invoice in another file: a warning naming the first file, already from the validation after extraction', async () => {
    resent = await upload(RESENT, pdf(RESENT))
    assert.equal(resent.status, 'Extracted', resent.errorText)
    assert.notEqual(resent.duplicateOf, first.ID, 'the file-hash check took it (the files must differ)')
    const issues = JSON.parse(resent.validationIssues)
    const w = issues.filter(i => i.code === 'duplicate-local')
    assert.equal(w.length, 1, resent.validationIssues)
    assert.equal(w[0].severity, 'warning')
    assert.equal(w[0].field, 'documentNumber')
    assert.match(w[0].message, /DMS1-INV-26-1021/)
    assert.ok(w[0].message.includes(FIRST), w[0].message)
    assert.equal(resent.validationStatus, 'Valid', 'a warning must not make the document invalid')
  })

  it('validating the first one again now warns about the second', async () => {
    const r = await validate(first.ID)
    assert.equal(r.status, 'VALID', JSON.stringify(r))
    assert.equal(local(r).length, 1, JSON.stringify(r.errors))
    assert.ok(local(r)[0].message.includes(RESENT), local(r)[0].message)
  })

  it('an exact copy of a file (status Duplicate) is not counted again', async () => {
    const copy = await upload(FIRST, pdf(FIRST))
    assert.equal(copy.status, 'Duplicate')
    const r = await validate(resent.ID)
    assert.equal(local(r).length, 1)
    assert.match(local(r)[0].message, /^Another document in Docu AI/, local(r)[0].message)
  })

  it('the same invoice number from another supplier is not a duplicate', async () => {
    // replay finds the recording by file name: the sample's name, with other bytes so the file-hash check lets it through
    const other = await upload(FIRST, Buffer.concat([pdf(FIRST), Buffer.from('\n% other supplier')]))
    assert.equal(other.status, 'Extracted', other.errorText)
    const { json } = await call('GET', `/ExtractedFields?$filter=document_ID eq ${other.ID} and lineNo eq 0 and name eq 'senderName'`)
    assert.equal((await call('PATCH', `/ExtractedFields(${json.value[0].ID})`, { value: 'Other Vendor' })).status, 200)
    const r = await validate(other.ID)
    assert.equal(local(r).length, 0, JSON.stringify(r.errors))
    // ...and the two real copies are not told about it either: still one other document each
    const back = await validate(first.ID)
    assert.equal(local(back).length, 1)
    assert.match(local(back)[0].message, /^Another document in Docu AI/, local(back)[0].message)
  })
})
