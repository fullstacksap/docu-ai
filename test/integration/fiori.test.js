'use strict'
/**
 * The backend side of the Fiori elements app (app/documents): annotations in $metadata, value lists, stage colour,
 * the web files, and that the buttons hidden there stay a UI-only choice (the upload still works).
 *   npm run test:integration
 */
const { describe, it, after } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const ROOT = path.join(__dirname, '../..')
const ENV = { DOX_MODE: 'mock', S4_MODE: 'mock', LLM_MOCK: 'true', CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:', CDS_LOG_LEVELS_DOCX: 'warn' }
const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]))
Object.assign(process.env, ENV)

const cds = require('@sap/cds')
const test = cds.test(ROOT)
const BASE = '/odata/v4/review'
const AUTH = { Authorization: 'Basic ' + Buffer.from('alice:').toString('base64') }

const raw = (url, init = {}) => fetch(test.url + url, { ...init, headers: { ...AUTH, ...init.headers } })
const json = async url => (await raw(BASE + url)).json()

after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

describe('Fiori elements app', () => {
  it('publishes the List Report and Object Page annotations', async () => {
    const xml = await (await raw(BASE + '/$metadata')).text()
    for (const term of ['UI.LineItem', 'UI.SelectionFields', 'UI.HeaderInfo', 'UI.Facets', 'UI.Identification', 'UI.DataPoint', 'Common.ValueList']) {
      assert.ok(xml.includes(`Term="${term}"`), term)
    }
    for (const action of ['extract', 'setType', 'validate', 'submit']) assert.ok(xml.includes(`<Action Name="${action}"`), action)
    assert.match(xml, /Term="UI.CreateHidden" Bool="true"/)
    assert.doesNotMatch(xml, /\{i18n>/, 'every title is translated')
    assert.match(xml, /Term="Common.Text" Path="stageName"/)
    assert.match(xml, /Action" String="ReviewService.setType"/)
  })

  it('serves the value lists, without a table behind them', async () => {
    assert.deepEqual((await json('/DocTypeValues')).value.map(v => v.code), ['invoice', 'purchaseOrder', 'paymentAdvice'])
    assert.ok((await json('/StatusValues')).value.some(v => v.code === 'Needs type'))
    assert.equal((await json('/StageValues')).value.length, 8)
    assert.ok(!cds.db.model.definitions['ReviewService.StageValues'] || cds.db.model.definitions['ReviewService.StageValues']['@cds.persistence.skip'])
  })

  it('every stage the service can produce has a value and a colour', async () => {
    const cdsText = require('fs').readFileSync(path.join(ROOT, 'srv/review-service.cds'), 'utf8')
    const stages = [...cdsText.matchAll(/then '(\w+)'|else '(\w+)'/g)].map(m => m[1] || m[2])
    const known = (await json('/StageValues')).value.map(v => v.code)
    for (const s of stages) assert.ok(known.includes(s), `stage ${s} has no entry in srv/handlers/fiori.js`)
  })

  it('colours the stage of a document, and hiding Create in the UI leaves the upload working', async () => {
    const created = await raw(BASE + '/Documents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileName: 'a.pdf', mimeType: 'application/pdf', folder: 'Fiori', docType: 'invoice' }) })
    assert.equal(created.status, 201)
    const { ID } = await created.json()
    const d = await json(`/Documents(${ID})?$select=stage,stageCriticality`)
    assert.equal(d.stage, 'extracted')
    assert.equal(d.stageCriticality, 0)
    const named = await json(`/Documents(${ID})?$select=stage,stageName,docType,docTypeName`)
    assert.equal(named.stageName, 'No fields yet')
    assert.equal(named.docTypeName, 'Supplier invoice')
  })

  it('serves the web files of the app and keeps the review screen', async () => {
    for (const f of ['/documents/webapp/index.html', '/documents/webapp/manifest.json', '/documents/webapp/ext/review/OpenReview.js', '/ui5/webapp/index.html']) {
      assert.equal((await raw(f)).status, 200, f)
    }
    const manifest = await (await raw('/documents/webapp/manifest.json')).json()
    const targets = manifest['sap.ui5'].routing.targets
    const header = targets.DocumentsObjectPage.options.settings.content.header.actions
    assert.equal(header.openReview.press, 'doccap.documents.ext.review.OpenReview.open')
    assert.ok(header.validate && header.submit, 'Validate and Submit are custom buttons (no empty parameter dialog)')
    assert.ok(targets.DocumentsList.options.settings.controlConfiguration['@com.sap.vocabularies.UI.v1.LineItem'].actions.upload)
  })
})
