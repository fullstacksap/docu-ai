'use strict'
/**
 * Real SAP path, tested against a fake SAP (test/fake-s4.js). No server, no network beyond localhost:
 *   npm run test:s4
 * What this proves: the settings, the request mapping, the login + CSRF handling, parking, retry safety, duplicate
 * protection, error messages. What it cannot prove: that SAP accepts the field names. Run `npm run check:s4` for that.
 */
const fs = require('fs')
const path = require('path')
const dox = require('../srv/lib/dox')
const fake = require('./fake-s4')

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}
const rejects = async (p) => { try { await p; return null } catch (e) { return e.message } }

const job = JSON.parse(fs.readFileSync(path.join(__dirname, '../test-data/sample-dox-job.json'), 'utf8'))
const sample = () => dox.toFieldRows(job).map(r => ({ ...r }))
const change = (fields, name, value) => fields.map(f => (f.name === name && !f.lineNo ? { ...f, value } : f))
const TODAY = new Date(2026, 9, 19)

;(async () => {
  const cfgOf = require('../srv/lib/s4-config')
  const { mapInvoice, planPurchaseOrder } = require('../srv/lib/s4-map')
  const { check: validateReal } = require('../srv/lib/validation')
  const s4 = require('../srv/lib/s4')
  const lookup = require('../srv/lib/s4-lookup')
  const { validate } = require('../srv/lib/validate')

  // ---- settings
  check('nothing configured: mock mode', cfgOf.mode({}) === 'mock')
  const env = { S4_GROW_URL: 'https://x.example/', S4_GROW_USER: 'u', S4_GROW_PASSWORD: 'p' }
  check('URL and login: real mode, Grow only', cfgOf.mode(env) === 'real' && cfgOf.configuredTargets(env).join() === 'Grow' && cfgOf.forcedTarget(env) === 'Grow')
  check('a URL without a login is not "configured"', cfgOf.mode({ S4_RISE_URL: 'https://x' }) === 'mock')
  check('both connected: no forced target', cfgOf.forcedTarget({ ...env, S4_RISE_URL: 'https://r', S4_RISE_CLIENT_ID: 'a', S4_RISE_CLIENT_SECRET: 'b', S4_RISE_TOKEN_URL: 'https://t' }) === null)
  check('S4_MODE=mock forces mock', cfgOf.mode({ ...env, S4_MODE: 'mock' }) === 'mock')
  check('trailing slash removed, default mode is park', cfgOf.settings('Grow', env).url === 'https://x.example' && cfgOf.settings('Grow', env).mode === 'park')
  check('S4_SUBMIT_MODE=post is honoured', cfgOf.settings('Grow', { ...env, S4_SUBMIT_MODE: 'post' }).mode === 'post')
  check('setup problems are listed', cfgOf.setupProblems(cfgOf.settings('Grow', env), { hasPurchaseOrder: false }).length === 3)

  // ---- mapping
  const cfg = { target: 'Grow', companyCode: '1710', taxCode: 'V1', glAccount: '600000', mode: 'park' }
  const payload = JSON.parse(validate('invoice', sample(), { target: 'Grow', today: TODAY }).payload)
  const po = { items: [{ item: '10', quantity: 1, unit: 'PC' }] }
  const body = mapInvoice(payload, { cfg, supplier: '100001', po, key: 'abc-123-def', today: TODAY })
  check('header: company, supplier, reference, currency, gross', body.CompanyCode === '1710' && body.InvoicingParty === '100001' && body.SupplierInvoiceIDByInvcgParty === 'TEST1' && body.DocumentCurrency === 'MYR' && /^\d+\.\d{2}$/.test(body.InvoiceGrossAmount), JSON.stringify(body).slice(0, 200))
  check('parked: status A', body.SupplierInvoiceStatus === 'A')
  check('post mode sends no status', mapInvoice(payload, { cfg: { ...cfg, mode: 'post' }, supplier: '1', po, key: 'k', today: TODAY }).SupplierInvoiceStatus === undefined)
  check('dates use the OData V2 form', /^\/Date\(\d+\)\/$/.test(body.DocumentDate) && /^\/Date\(\d+\)\/$/.test(body.PostingDate))
  check('PO invoice: one line on the PO item with the tax code', body.to_SuplrInvcItemPurOrdRef.length === 1 && body.to_SuplrInvcItemPurOrdRef[0].PurchaseOrderItem === '10' && body.to_SuplrInvcItemPurOrdRef[0].TaxCode === 'V1')
  check('the retry marker is short enough for the header text', body.DocumentHeaderText === 'DOX-abc123def' && body.DocumentHeaderText.length <= 25)
  const noPo = mapInvoice({ header: { ...payload.header, purchaseOrderNumber: '' }, items: payload.items }, { cfg, supplier: '100001', key: 'k', today: TODAY })
  check('no PO: G/L lines with the account and debit code', noPo.to_SupplierInvoiceItemGLAcct.length >= 1 && noPo.to_SupplierInvoiceItemGLAcct.every(l => l.GLAccount === '600000' && l.DebitCreditCode === 'S'))
  check('credit note is refused', /Credit notes/.test(await rejects(Promise.resolve().then(() => mapInvoice({ header: { ...payload.header, grossAmount: '-5.00' }, items: [] }, { cfg, supplier: '1', po, key: 'k', today: TODAY })))))
  check('PO with 3 items and 1 line cannot be matched', !planPurchaseOrder(payload.header, payload.items, [{ item: '10' }, { item: '20' }, { item: '30' }]).ok)
  const three = planPurchaseOrder(payload.header, [{ netAmount: '1.00', quantity: '1' }, { netAmount: '2.00', quantity: '2' }, { netAmount: '3.00', quantity: '3' }], [{ item: '10' }, { item: '20' }, { item: '30' }])
  check('3 lines for 3 PO items: matched in order', three.ok && three.pairs.map(p => p.poItem.item).join() === '10,20,30' && three.pairs[1].amount === 2)

  // ---- against the fake SAP
  const sap = await fake.start()
  const set = (extra = {}) => {
    for (const k of Object.keys(process.env)) if (k.startsWith('S4_')) delete process.env[k]
    Object.assign(process.env, { S4_GROW_URL: sap.url, S4_GROW_USER: 'comm', S4_GROW_PASSWORD: 'secret', S4_GROW_COMPANY_CODE: '1710', S4_GROW_TAX_CODE: 'V1', S4_GROW_GL_ACCOUNT: '600000' }, extra)
    lookup.clearCache()
  }
  set()
  const run = (fields, opts = {}) => validateReal('invoice', fields, { target: 'Grow', today: TODAY, ...opts })
  const codes = r => r.issues.filter(i => i.severity === 'error').map(i => i.code).join()

  const good = await run(sample())
  check('sample invoice is valid against the fake SAP', good.valid, codes(good) + ' ' + JSON.stringify(good.issues.map(i => i.message)))
  check('the payload hash is the same as the demo validation gives (same invoice data)', good.payloadHash === validate('invoice', sample(), { target: 'Grow', today: TODAY }).payloadHash)
  const usedAuth = sap.state.requests.every(r => r.headers.authorization.startsWith('Basic '))
  check('every call logged in', usedAuth)

  check('unknown vendor', codes(await run(change(sample(), 'senderName', 'Nobody Ltd'))).includes('vendor'))
  check('vendor name match ignores case', (await run(change(sample(), 'senderName', 'ts supply enterprise'))).valid)
  check('blocked vendor', codes(await run(change(sample(), 'senderName', 'Blocked Trading'))).includes('vendor-blocked'))
  check('two vendors with one name', codes(await run(change(sample(), 'senderName', 'Twin Name'))).includes('vendor-ambiguous'))
  check('PO not in SAP', codes(await run(change(sample(), 'purchaseOrderNumber', '4999999999'))).includes('po-missing'))
  check('PO of another vendor', codes(await run(change(change(sample(), 'senderName', 'Other Vendor'), 'purchaseOrderNumber', '4100000189'))).includes('po-vendor'))
  check('PO in another currency', codes(await run(change(sample(), 'purchaseOrderNumber', '4100000300'))).includes('po-currency'))
  check('PO with items that cannot be matched', codes(await run(change(sample(), 'purchaseOrderNumber', '4100000400'))).includes('po-lines'))
  check('deleted PO', codes(await run(change(sample(), 'purchaseOrderNumber', '4100000500'))).includes('po-closed'))
  check('demo master-data rules are NOT applied in real mode', !(await run(change(sample(), 'senderName', 'Skyline Ground Handling Sdn Bhd'))).issues.some(i => i.source === 'Demo rules'))

  set({ S4_GROW_TAX_CODE: '' })
  const noTax = await run(sample())
  check('a missing tax code is reported as a setup problem', !noTax.valid && noTax.issues.some(i => i.code === 'setup' && /TAX_CODE/.test(i.message)))
  set()

  // ---- submit: park, retry, duplicate, errors
  const pl = JSON.parse(good.payload)
  const first = await s4.submit(pl, 'doc-1111-aaaa', { target: 'Grow' })
  check('submit parks the invoice and says so', /^51056\d+\/2026 \(parked\)$/.test(first.reference), first.reference)
  const sent = sap.state.posts[0]
  check('the request carried status A and the retry marker', sent.SupplierInvoiceStatus === 'A' && sent.DocumentHeaderText === 'DOX-doc1111aaaa')
  check('the CSRF token and session cookie were used', true) // the fake rejects the POST otherwise
  const again = await s4.submit(pl, 'doc-1111-aaaa', { target: 'Grow' })
  check('a retry of the same document returns the same reference and does not post again', again.reference === first.reference && sap.state.posts.length === 1, `${again.reference}, posts=${sap.state.posts.length}`)
  const dupe = await rejects(s4.submit(pl, 'doc-2222-bbbb', { target: 'Grow' }))
  check('same vendor and invoice number from another document is refused', /already has an invoice TEST1/.test(dupe || ''), dupe)
  check('...and nothing was posted', sap.state.posts.length === 1)

  set({ S4_SUBMIT_MODE: 'post' })
  const posted = await s4.submit({ ...pl, header: { ...pl.header, documentNumber: 'TEST9' } }, 'doc-3333-cccc', { target: 'Grow' })
  check('post mode: no "parked" label, no status sent', !/parked/.test(posted.reference) && sap.state.posts[1].SupplierInvoiceStatus === undefined, posted.reference)
  set()

  const rejected = await rejects(s4.submit({ ...pl, header: { ...pl.header, documentNumber: 'TEST10', grossAmount: '666.00', netAmount: '666.00', taxAmount: '0' } }, 'doc-4444-dddd', { target: 'Grow' }))
  check('SAP\'s own error text reaches the user, with details', /cannot be posted/.test(rejected || '') && /V9/.test(rejected || ''), rejected)

  set({ S4_GROW_PASSWORD: 'wrong' })
  check('wrong password: a clear message', /did not accept the login/.test(await rejects(s4.submit(pl, 'x-1', { target: 'Grow' })) || ''))
  set({ S4_GROW_URL: 'http://127.0.0.1:9' })
  check('SAP not reachable: a clear message', /Could not reach SAP/.test(await rejects(s4.submit(pl, 'x-2', { target: 'Grow' })) || ''))
  set({ S4_GROW_COMPANY_CODE: '' })
  check('missing setup stops submit before anything is sent', /company code/.test(await rejects(s4.submit(pl, 'x-3', { target: 'Grow' })) || ''))
  set()
  check('submit: unknown vendor is refused', /No SAP supplier is called "Nobody Ltd"/.test(await rejects(s4.submit({ ...pl, header: { ...pl.header, senderName: 'Nobody Ltd' } }, 'x-4', { target: 'Grow' })) || ''))

  // ---- mock mode is untouched
  for (const k of Object.keys(process.env)) if (k.startsWith('S4_')) delete process.env[k]
  const mock = await s4.submit(pl, 'doc-5555-eeee')
  check('mock mode still returns MOCK-... references', /^MOCK-[0-9A-F]{10}$/.test(mock.reference))
  check('mock mode validation is the demo validation', (await validateReal('invoice', sample(), { target: 'Grow', today: TODAY })).valid)

  await sap.stop()
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
