'use strict'
/**
 * The agent's tools (srv/lib/agent-tools.js, build step 5a): read-only SAP lookups the AI model may ask for.
 *   npm run test:agenttools
 *
 * Against the fake SAP (test/fake-s4.js). No server, no network beyond localhost, no AI model.
 * What is checked for every tool: the arguments, the reduced result (never a raw SAP answer), "not found" as an answer
 * and not an error, SAP being down, and the one-line trace entry written by code. And that nothing can post.
 */
const fs = require('fs')
const path = require('path')
const fake = require('./fake-s4')

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
process.exitCode = 1   // until the last line

for (const k of Object.keys(process.env)) if (/^(S4_|MATCH_)/.test(k)) delete process.env[k]

;(async () => {
  // ---- nothing in the tool file can post ---------------------------------------------------------------
  const src = fs.readFileSync(path.join(__dirname, '../srv/lib/agent-tools.js'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  check('agent-tools.js does not load the submit module (s4.js)', !/require\(['"]\.\/s4['"]\)/.test(src))
  check('...calls no submit and no POST', !/\.submit\s*\(|\.post\s*\(|method:\s*['"]POST/i.test(src))

  const tools = require('../srv/lib/agent-tools')
  const lookup = require('../srv/lib/s4-lookup')
  const cfgOf = require('../srv/lib/s4-config')
  const sap = await fake.start()
  Object.assign(process.env, { S4_GROW_URL: sap.url, S4_GROW_USER: 'comm', S4_GROW_PASSWORD: 'secret', S4_GROW_COMPANY_CODE: '1710', S4_GROW_TAX_CODE: 'V1', S4_GROW_GL_ACCOUNT: '600000' })
  const cfg = cfgOf.settings('Grow')
  const invoice = { cfg, docType: 'invoice', payload: { header: { senderName: 'TS SUPPLY ENTERPRISE', documentNumber: 'INV-1' }, items: [] } }
  const order = { cfg, docType: 'purchaseOrder', payload: { header: { senderName: 'Acme Retail Sdn Bhd', documentNumber: 'PO-ACME-1' }, items: [] } }
  const advice = {
    cfg,
    docType: 'paymentAdvice',
    payload: { header: { senderName: 'Acme Retail Sdn Bhd', documentNumber: 'RA-1', grossAmount: '1060.00', currencyCode: 'MYR' }, items: [{ documentNumber: '90000001', netAmount: '1060.00' }] }
  }
  const run = (ctx, name, args) => tools.run(ctx, name, args)
  const raw = r => /__metadata|__deferred|to_PurchaseOrderItem|NetPriceAmount|PurchasingDocumentDeletionCode|SupplierName"/.test(JSON.stringify(r))

  try {
    // ---- definitions
    const names = tools.definitions.map(d => d.function.name).sort().join()
    check('the tools the model sees', names === 'customerMaterials,findInvoice,findOpenPurchaseOrders,findParties,findSalesOrder,getParty,getPurchaseOrder,preparePayment,searchParties', names)
    check('every tool has a description and a closed parameter object', tools.definitions.every(d => d.type === 'function' && d.function.description.length > 30 && d.function.parameters.type === 'object' && d.function.parameters.additionalProperties === false))
    check('every description says it only reads', tools.definitions.every(d => /read-only|reads|looks up|finds|lists/i.test(d.function.description)))

    // ---- getPurchaseOrder
    let r = await run(invoice, 'getPurchaseOrder', { number: '4100000600' })
    check('getPurchaseOrder: the PO with its items, price per unit and as SAP stores it', r.result?.found && r.result.supplier === '100001' && r.result.items[0].netPrice === 1.25 && r.result.items[0].priceAmount === 125 && r.result.items[0].priceQuantity === 100, JSON.stringify(r.result))
    check('...reduced, no raw SAP fields', !raw(r.result), JSON.stringify(r.result).slice(0, 120))
    check('...a one-line summary written by code', /^PO 4100000600: supplier 100001, MYR, 1 open item/.test(r.summary) && !/\n/.test(r.summary), r.summary)
    r = await run(invoice, 'getPurchaseOrder', { number: '4199999999' })
    check('getPurchaseOrder: not in SAP is an answer, not an error', r.result?.found === false && !r.error && /not found/.test(r.summary), JSON.stringify(r))
    r = await run(invoice, 'getPurchaseOrder', { number: '12345' })
    check('getPurchaseOrder: a number that is not 10 digits is an argument error, SAP is not asked', /10 digits/.test(r.error || '') && !r.result, JSON.stringify(r))

    // ---- parties: the kind follows the document type
    r = await run(invoice, 'findParties', { name: 'TS Supply Enterprise Sdn Bhd' })
    check('findParties (invoice): the automatic match, as a supplier', r.result?.matches?.[0]?.number === '100001' && r.result.matches[0].how === 'same-name', JSON.stringify(r.result))
    r = await run(invoice, 'findParties', { name: 'TS Supply Entreprise' })
    check('findParties: a misspelt name has no automatic match (empty list, not an error)', Array.isArray(r.result?.matches) && r.result.matches.length === 0 && !r.error && /no automatic match/.test(r.summary), JSON.stringify(r))
    r = await run(invoice, 'searchParties', { text: 'TS Supply Entreprise' })
    check('searchParties: candidates for a fuzzy name, best first, with a score', r.result?.hits?.[0]?.number === '100001' && typeof r.result.hits[0].score === 'number' && /best: TS SUPPLY ENTERPRISE \(100001/.test(r.summary), r.summary)
    r = await run(order, 'searchParties', { text: 'Acme' })
    check('searchParties (customer purchase order): customers, not suppliers', r.result?.hits?.[0]?.number === '17100001', JSON.stringify(r.result))
    r = await run(invoice, 'getParty', { number: '100002' })
    check('getParty: blocked is reported', r.result?.found && r.result.blocked === true && /blocked/.test(r.summary), JSON.stringify(r))
    r = await run(invoice, 'getParty', { number: '999999' })
    check('getParty: unknown number: found false', r.result?.found === false && !r.error)
    r = await run(invoice, 'searchParties', { text: 'x' })
    check('searchParties: too short a text is an argument error', /2 to 100/.test(r.error || ''), r.error)

    // ---- findOpenPurchaseOrders (new lookup)
    r = await run(invoice, 'findOpenPurchaseOrders', { supplier: '100001' })
    const numbers = (r.result?.orders || []).map(o => o.number)
    check('findOpenPurchaseOrders: the supplier\'s open POs, newest first', numbers[0] === '4100000900' && numbers.includes('4100000600'), numbers.join())
    check('...not the deleted one, not another supplier\'s', !numbers.includes('4100000500') && !numbers.includes('4100000200'), numbers.join())
    check('...with currency, open items and net value', r.result.orders.find(o => o.number === '4100000600')?.netValue === 1250 && r.result.orders.find(o => o.number === '4100000600').openItems === 1, JSON.stringify(r.result.orders.find(o => o.number === '4100000600')))
    check('...at most 10, and no raw SAP fields', r.result.orders.length <= 10 && !raw(r.result))
    const asked = sap.state.requests.filter(q => /A_PurchaseOrder\?/.test(q.path + q.query)).pop()
    check('...asked for this company code only', /CompanyCode eq '1710'/.test(decodeURIComponent(asked?.query || '')), asked && decodeURIComponent(asked.query))
    r = await run(order, 'findOpenPurchaseOrders', { supplier: '100001' })
    check('findOpenPurchaseOrders: only for invoices', /invoice/.test(r.error || ''), r.error)

    // ---- findInvoice
    r = await run(invoice, 'findInvoice', { supplier: '100005', reference: 'SEEDED-1' })
    check('findInvoice: the invoice SAP has, not made by Docu AI', r.result?.found && r.result.number === '5105609999' && r.result.createdByDocuAI === false, JSON.stringify(r.result))
    r = await run(invoice, 'findInvoice', { supplier: '100001', reference: 'OWN-1' })
    check('findInvoice: one Docu AI posted (the marker itself is not shown)', r.result?.createdByDocuAI === true && !/DOX-/.test(JSON.stringify(r.result)), JSON.stringify(r.result))
    r = await run(invoice, 'findInvoice', { supplier: '100001', reference: 'NOPE' })
    check('findInvoice: none: found false', r.result?.found === false)

    // ---- customer documents
    r = await run(order, 'findSalesOrder', { customer: '17100001', reference: 'PO-ACME-1' })
    check('findSalesOrder: the sales order SAP already has', r.result?.found && r.result.number === '240', JSON.stringify(r.result))
    r = await run(order, 'customerMaterials', { customer: '17100001' })
    check('customerMaterials: what the customer ordered before', r.result?.materials?.some(m => m.material === 'TG11') && r.result.materials.length <= 25, JSON.stringify(r.result).slice(0, 120))
    r = await run(invoice, 'customerMaterials', { customer: '17100001' })
    check('customerMaterials: not for invoices', /purchase order/.test(r.error || ''), r.error)
    r = await run(advice, 'preparePayment', {})
    check('preparePayment: the stored advice against SAP\'s invoices, read only', r.result?.customer === '17100001' && r.result.pairs?.[0]?.billingDocument === '90000001' && Array.isArray(r.result.problems), JSON.stringify(r.result))
    r = await run(advice, 'preparePayment', { payload: { header: {}, items: [] } })
    check('preparePayment: the model cannot pass a payload of its own', /payload/.test(r.error || ''), r.error)
    r = await run(invoice, 'preparePayment', {})
    check('preparePayment: only for payment advices', /payment advice/.test(r.error || ''), r.error)

    // ---- bad calls: an answer the model can read, never a throw
    r = await run(invoice, 'postInvoice', { number: '1' })
    check('an unknown tool', /Unknown tool/.test(r.error || ''))
    r = await run(invoice, 'getPurchaseOrder', { __invalid: true })
    check('arguments that were not JSON', /not valid JSON/.test(r.error || ''))
    r = await run(invoice, 'getPurchaseOrder', { number: '4100000600', companyCode: '9999' })
    check('an argument the tool does not have', /companyCode/.test(r.error || ''), r.error)
    r = await run(invoice, 'getPurchaseOrder', 'not an object')
    check('arguments that are not an object', /not valid JSON|object/.test(r.error || ''), r.error)

    // ---- SAP down
    lookup.clearCache()
    sap.state.failNextGets = 5
    r = await run(invoice, 'searchParties', { text: 'Twin Name' })
    sap.state.failNextGets = 0
    check('SAP down: "SAP could not be reached", marked as a SAP failure, no SAP text', r.error === 'SAP could not be reached' && r.sapDown === true && !/500|Internal/.test(JSON.stringify(r)), JSON.stringify(r))

    // ---- the trace entry
    const t = tools.traceEntry(3, 'searchParties', { text: 'TS Supply Entreprise', extra: 'x'.repeat(500) }, { result: { hits: [] }, summary: 'no hits', ms: 12 })
    check('trace: step, tool, the arguments, ok, the summary, the time', t.step === 3 && t.tool === 'searchParties' && t.args.text === 'TS Supply Entreprise' && t.ok === true && t.summary === 'no hits' && t.ms === 12, JSON.stringify(t).slice(0, 160))
    check('trace: no result in it, long argument values cut', !('result' in t) && t.args.extra.length <= 100, String(t.args.extra?.length))
    const te = tools.traceEntry(4, 'getParty', { number: '1' }, { error: 'SAP could not be reached', summary: 'SAP could not be reached', ms: 3 })
    check('trace: a failed call is ok false, with the reason as the summary', te.ok === false && te.summary === 'SAP could not be reached')

    // ---- nothing was posted
    check('no tool call sent a POST to SAP', sap.state.requests.every(q => q.method === 'GET'), sap.state.requests.filter(q => q.method !== 'GET').map(q => q.path).join())
  } catch (e) {
    check('the test ran to the end', false, e && e.stack)
  } finally {
    await sap.stop()
  }
  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exitCode = failures ? 1 : 0
})()
