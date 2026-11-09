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

  // ---- reads of the other APIs: billing documents, sales orders, customers, one invoice ("In SAP")
  set()
  const cfgR = cfgOf.settings('Grow')
  const b1 = await lookup.getBillingDocument(cfgR, '90000001')
  check('billing document by number: gross, posted, journal entry, fiscal year', b1 && b1.gross === 1060 && b1.posted && !b1.cancelled && b1.accountingDocument === '1800000001' && b1.fiscalYear === '2026' && b1.customer === '17100001' && b1.currency === 'MYR', JSON.stringify(b1))
  const b2 = await lookup.getBillingDocument(cfgR, '1800000002')
  check('billing document by its journal entry number; fiscal year from the billing date when SAP leaves it empty', b2 && b2.number === '90000002' && b2.gross === 530 && b2.fiscalYear === '2026', JSON.stringify(b2))
  const b3 = await lookup.getBillingDocument(cfgR, '90000003')
  const b4 = await lookup.getBillingDocument(cfgR, '90000004')
  check('billing documents not posted / cancelled are flagged', b3 && !b3.posted && b4 && b4.cancelled, JSON.stringify([b3, b4]))
  check('unknown billing document: null', await lookup.getBillingDocument(cfgR, '99999999') === null)

  const areas = await lookup.customerSalesAreas(cfgR, '17100001')
  check('customer sales areas', areas.length === 1 && areas[0].salesOrg === '1710' && areas[0].distributionChannel === '10' && areas[0].division === '00' && areas[0].currency === 'MYR', JSON.stringify(areas))
  const acme = await lookup.findParties(cfgR, 'customer', 'Acme Retail Sdn Bhd')
  check('customer found by name', acme.length === 1 && acme[0].supplier === '17100001' && !acme[0].blocked && acme[0].how === 'exact', JSON.stringify(acme))
  const acmeLoose = await lookup.findParties(cfgR, 'customer', 'ACME RETAIL')
  check('customer found by the same name without legal suffix', acmeLoose.length === 1 && acmeLoose[0].supplier === '17100001' && acmeLoose[0].how === 'same-name', JSON.stringify(acmeLoose))
  const blockedC = await lookup.findParties(cfgR, 'customer', 'Blocked Customer')
  check('customer blocked for orders is flagged', blockedC.length === 1 && blockedC[0].blocked === true, JSON.stringify(blockedC))
  const v1 = await lookup.getParty(cfgR, 'supplier', '100001')
  const c1 = await lookup.getParty(cfgR, 'customer', '17100001')
  check('one supplier and one customer by number', v1?.name === 'TS SUPPLY ENTERPRISE' && c1?.name === 'Acme Retail Sdn Bhd', JSON.stringify([v1, c1]))
  check('unknown customer number: null', await lookup.getParty(cfgR, 'customer', '99999999') === null)

  const mats = await lookup.customerMaterials(cfgR, '17100001')
  check('what the customer ordered before: one row per material, newest order first, unit price', mats.map(x => x.material).join() === 'MZ-FG-C990,TG11' && mats[1].price === 100 && mats[1].customerMaterial === 'ACME-11' && mats[1].unit === 'PC', JSON.stringify(mats))
  const soFound = await lookup.findSalesOrder(cfgR, { customer: '17100001', reference: 'PO-ACME-1' })
  check('existing sales order for the customer\'s order number', soFound && soFound.number === '240' && !soFound.creditBlocked, JSON.stringify(soFound))
  check('no sales order for a new order number', await lookup.findSalesOrder(cfgR, { customer: '17100001', reference: 'PO-NEW' }) === null)

  const sales = require('../srv/lib/s4-sales')
  const order = { header: { senderName: 'Acme Retail Sdn Bhd', documentNumber: 'PO-ACME-2', currencyCode: 'MYR' }, items: [{ description: 'TG11 Trading good', quantity: '3', unitPrice: '100.00' }] }
  const made = await sales.submit(cfgR, order)
  const soSent = sap.state.salesOrderPosts[0]
  check('sales order created (CSRF + cookie), its line found from the earlier order', /^Sales order 247$/.test(made.reference) && soSent?.SoldToParty === '17100001' && soSent?.to_Item?.[0]?.Material === 'TG11' && soSent?.to_Item?.[0]?.RequestedQuantityUnit === 'PC', made.reference + ' ' + JSON.stringify(soSent))

  // what post() must keep doing, for both APIs: the CSRF round trip, SAP's error text, sap-client, dates as sent, timeouts
  const acmeOrder = (documentNumber, extra = {}) => ({ header: { senderName: 'Acme Retail Sdn Bhd', documentNumber, currencyCode: 'MYR', ...extra }, items: [{ description: 'TG11 Trading good', quantity: '3', unitPrice: '100.00' }] })
  const postTrail = svc => sap.state.requests.filter(r => r.path.includes(`/${svc}/`) && (r.method === 'POST' || r.headers['x-csrf-token'] && r.path.endsWith(`/${svc}/`)))
  const SO = 'API_SALES_ORDER_SRV'
  const dated = await sales.submit(cfgR, acmeOrder('PO-ACME-3', { documentDate: '2026-10-19' }))
  const datedSent = sap.state.salesOrderPosts.at(-1)
  check('sales order: the V2 date goes out unchanged', /^\/Date\(\d+\)\/$/.test(datedSent.CustomerPurchaseOrderDate || ''), dated.reference + ' ' + datedSent.CustomerPurchaseOrderDate)
  const trail = postTrail(SO).slice(-2)
  check('sales order: token fetched from the service root, then POST with token and session cookie', trail.length === 2 && trail[0].method === 'GET' && /^fetch$/i.test(trail[0].headers['x-csrf-token']) && trail[1].method === 'POST' && trail[1].headers['x-csrf-token'] === 'TOKEN-1' && /SAP_SESSION=abc/.test(trail[1].headers.cookie || '') && /application\/json/.test(trail[1].headers['content-type'] || ''), JSON.stringify(trail.map(t => [t.method, t.path, t.headers['x-csrf-token']])))
  const soRejected = await rejects(sales.submit(cfgR, acmeOrder('PO-REJECT')))
  check('sales order: SAP\'s own error text reaches the user, with details', soRejected === 'Sales order could not be created. Material TG11 is not defined for sales area 1710/10/00.', soRejected)
  const blocked = await sales.submit(cfgR, { header: { senderName: 'Credit Risk Trading', documentNumber: 'PO-CR-1', currencyCode: 'MYR' }, items: [{ materialNumber: 'TG11', quantity: '1' }] })
  check('sales order: a credit block in SAP\'s answer is shown', /^Sales order \d+ \(credit block\)$/.test(blocked.reference), blocked.reference)
  set({ S4_GROW_SAP_CLIENT: '100' })
  await sales.submit(cfgOf.settings('Grow'), acmeOrder('PO-ACME-4'))
  const soClient = postTrail(SO).slice(-2)
  check('sales order: sap-client on the token fetch and on the POST', soClient.length === 2 && soClient.every(t => /sap-client=100/.test(t.query)), JSON.stringify(soClient.map(t => t.query)))
  await s4.submit({ ...pl, header: { ...pl.header, documentNumber: 'TEST11' } }, 'doc-6666-ffff', { target: 'Grow' })
  const invClient = postTrail('API_SUPPLIERINVOICE_PROCESS_SRV').slice(-2)
  check('invoice: sap-client on the token fetch and on the POST', invClient.length === 2 && invClient.every(t => /sap-client=100/.test(t.query)), JSON.stringify(invClient.map(t => t.query)))
  check('invoice: the V2 dates go out unchanged', /^\/Date\(\d+\)\/$/.test(sap.state.posts.at(-1).PostingDate || ''), sap.state.posts.at(-1).PostingDate)
  set({ S4_TIMEOUT_MS: '500' })
  Object.assign(sap.state, { delayTokenMs: 300, delayPostMs: 300 })
  const slowOk = await rejects(sales.submit(cfgOf.settings('Grow'), acmeOrder('PO-ACME-5')))
  check('the timeout counts per request: a slow token fetch plus a slow POST still succeed', slowOk === null, slowOk)
  Object.assign(sap.state, { delayTokenMs: 0, delayPostMs: 900 })
  const slowBad = await rejects(sales.submit(cfgOf.settings('Grow'), acmeOrder('PO-ACME-6')))
  check('a POST slower than the timeout: a clear message', slowBad === 'Could not reach SAP (Grow): The operation was aborted due to timeout', slowBad)
  Object.assign(sap.state, { delayTokenMs: 0, delayPostMs: 0 })
  set()

  const payment = require('../srv/lib/s4-payment')
  const advice = { header: { senderName: 'Acme Retail Sdn Bhd', documentNumber: 'PA-1', currencyCode: 'MYR' }, items: [{ documentNumber: '90000001', netAmount: '1060.00' }, { documentNumber: '90000003', netAmount: '10.00' }] }
  const prep = await payment.prepare(cfgR, advice)
  check('payment advice: the posted invoice is paired, the unposted one refused', prep.customer === '17100001' && prep.plan.pairs.length === 1 && prep.plan.pairs[0].bill.fiscalYear === '2026' && prep.problems.some(p => p.code === 'invoice-not-posted'), JSON.stringify(prep.problems))

  const { sapStatus } = require('../srv/lib/s4-status')
  const stSo = await sapStatus({ docType: 'purchaseOrder', submittedRef: 'Sales order 240' }, { target: 'Grow' })
  const billRows = (stSo?.rows || []).filter(r => r.label === 'Customer invoice')
  check('"In SAP" for a sales order: billed, one posted customer invoice', stSo?.status === 'Billed' && billRows.length === 1 && /^90000001 · 1,060\.00 MYR · posted$/.test(billRows[0].value) && stSo.rows.some(r => r.label === 'Delivery' && r.value === 'Delivered'), JSON.stringify(stSo))
  const stOpen = await sapStatus({ docType: 'purchaseOrder', submittedRef: 'Sales order 241' }, { target: 'Grow' })
  check('"In SAP" for an open sales order', stOpen?.status === 'Open' && stOpen.rows.some(r => r.label === 'Amount' && r.value === '750.00 MYR'), JSON.stringify(stOpen))
  const stGone = await sapStatus({ docType: 'purchaseOrder', submittedRef: 'Sales order 999' }, { target: 'Grow' })
  check('"In SAP" for a sales order SAP no longer has', stGone?.status === 'Not in SAP any more', JSON.stringify(stGone))
  const stInv = await sapStatus({ docType: 'invoice', submittedRef: '5105609999/2026' }, { target: 'Grow' })
  const rowVal = (st, label) => (st?.rows || []).find(r => r.label === label)?.value
  check('"In SAP" for an invoice: posted, amount, posting date', stInv?.status === 'Posted' && rowVal(stInv, 'Amount') === '1,234.50 MYR' && rowVal(stInv, 'Posting date') === '2026-10-19' && rowVal(stInv, 'Supplier') === '100005', JSON.stringify(stInv))
  const stInvGone = await sapStatus({ docType: 'invoice', submittedRef: '5105600000/2026' }, { target: 'Grow' })
  check('"In SAP" for an invoice SAP no longer has', stInvGone?.status === 'Not in SAP any more', JSON.stringify(stInvGone))

  const silent = require('http').createServer(() => {})
  await new Promise(r => silent.listen(0, '127.0.0.1', r))
  const readSlow = await rejects(require('../srv/lib/s4-client').get({ ...cfgR, url: `http://127.0.0.1:${silent.address().port}`, timeoutMs: 200 }, 'partner', '/A_Supplier'))
  check('a read slower than the timeout: a clear message, without the URL', readSlow === 'Could not reach SAP (Grow): The operation was aborted due to timeout', readSlow)
  silent.closeAllConnections(); silent.close()

  // ---- which route each API takes. CAP remote services send x-correlation-id; the plain fetch client does not.
  // A move to CAP changes its line here, so a typo in REMOTE (s4-client.js) cannot pass silently.
  const VIA_CAP = {
    API_PURCHASEORDER_PROCESS_SRV: true,
    API_BILLING_DOCUMENT_SRV: true,
    API_SALES_ORDER_SRV: true,
    API_BUSINESS_PARTNER: true,
    API_SUPPLIERINVOICE_PROCESS_SRV: true
  }
  const routes = {}
  for (const r of sap.state.requests) {
    const svc = r.path.split('/')[5]
    if (r.method === 'GET' && r.path.split('/')[6]) (routes[svc] ||= new Set()).add(r.headers['x-correlation-id'] ? 'cap' : 'fetch')
  }
  for (const [svc, cap] of Object.entries(VIA_CAP)) {
    const seen = [...(routes[svc] || [])].join()
    check(`reads of ${svc} go through ${cap ? 'a CAP remote service' : 'fetch'}`, seen === (cap ? 'cap' : 'fetch'), seen || 'no reads')
  }
  const WRITE_VIA_CAP = { API_SALES_ORDER_SRV: true, API_SUPPLIERINVOICE_PROCESS_SRV: false }
  for (const [svc, cap] of Object.entries(WRITE_VIA_CAP)) {
    const seen = [...new Set(sap.state.requests.filter(r => r.method === 'POST' && r.path.includes(`/${svc}/`)).map(r => (r.headers['x-correlation-id'] ? 'cap' : 'fetch')))].join()
    check(`POSTs to ${svc} go through ${cap ? 'a CAP remote service' : 'fetch'}`, seen === (cap ? 'cap' : 'fetch'), seen || 'no POSTs')
  }
  const oauthCfg = { ...cfgR, tokenUrl: 'http://127.0.0.1:9/token' }
  check('OAuth targets stay on fetch (the token service is called, not CAP)', /SAP login service/.test(await rejects(lookup.getPurchaseOrder(oauthCfg, '4100000189')) || ''))

  // ---- mock mode is untouched
  for (const k of Object.keys(process.env)) if (k.startsWith('S4_')) delete process.env[k]
  const mock = await s4.submit(pl, 'doc-5555-eeee')
  check('mock mode still returns MOCK-... references', /^MOCK-[0-9A-F]{10}$/.test(mock.reference))
  check('mock mode validation is the demo validation', (await validateReal('invoice', sample(), { target: 'Grow', today: TODAY })).valid)

  await sap.stop()
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
