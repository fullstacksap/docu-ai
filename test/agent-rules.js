'use strict'
/**
 * The exact check: the agent's rules that need no AI model (srv/lib/agent-rules.js, docs/agent-plan.md D43 to D59).
 *   npm run test:agentrules
 *
 *   1. pure: name normalisation and the similarity score; the "clearly ahead" pick of a supplier; the open purchase
 *      orders that match an invoice (currency, net amount within tolerance, items); the fixed wording of the price,
 *      quantity, unit and duplicate explanations, with the exact numbers and the tolerance
 *   2. the line details the SAP check now hands over (match-rules.js checkLines, validation.js facts.lines)
 *   3. rules.run() with a scripted lookup: what it looks up, what it proposes, what it only lists
 *   4. the same against the fake SAP (test/fake-s4.js): only GET requests
 *
 * No server, no AI model, no network beyond localhost.
 */
const fake = require('./fake-s4')

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
const same = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
process.exitCode = 1   // until the last line

for (const k of Object.keys(process.env)) if (/^(S4_|MATCH_|AGENT_RULES_)/.test(k)) delete process.env[k]

;(async () => {
  // ---- nothing in the exact check can post ---------------------------------------------------------
  const src = require('fs').readFileSync(require('path').join(__dirname, '../srv/lib/agent-rules.js'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  check('agent-rules.js does not load the submit code (s4.js, s4-sales, s4-payment)', !/require\(['"]\.\/(s4|s4-sales|s4-payment)['"]\)/.test(src))
  check('...and makes no POST', !/\.submit\s*\(|\.post\s*\(|method:\s*['"]POST/i.test(src))

  const rules = require('../srv/lib/agent-rules')
  const match = require('../srv/lib/match-rules')

  // ---- 1. names ------------------------------------------------------------------------------------
  const cases = [
    ['TS Supply Enterprise Sdn. Bhd.', 'ts supply enterprise'],
    ['TS SUPPLY ENTERPRISE SDN BHD', 'ts supply enterprise'],
    ['Acme (M) Sdn Bhd', 'acme'],
    ['Acme Sendirian Berhad', 'acme'],
    ['Lion Pte. Ltd.', 'lion'],
    ['Lion Private Limited', 'lion'],
    ['Smith & Sons Bhd', 'smith and sons'],
    ['Café Ünïcode GmbH', 'cafe unicode'],
    ['  T.S.   Supply,  Enterprise ', 't s supply enterprise'],
    ['', '']
  ]
  for (const [raw, want] of cases) same(`normalise "${raw}"`, rules.normaliseName(raw), want)

  check('the same company with other suffixes, case and punctuation: score 1', rules.nameScore('TS Supply Enterprise Sdn. Bhd.', 'TS SUPPLY ENTERPRISE') === 1)
  check('"T.S. Supply" and "TS Supply": score 1 (spaces do not count)', rules.nameScore('T.S. Supply', 'TS Supply') === 1)
  same('one letter missing: 0.95', rules.nameScore('Domestic MY Suplier 1', 'Domestic MY Supplier 1'), 0.95)
  same('one letter missing, the other number: 0.89', rules.nameScore('Domestic MY Suplier 1', 'Domestic MY Supplier 2'), 0.89)
  check('another company: low', rules.nameScore('Domestic MY Supplier 1', 'Blocked Trading') < 0.5)
  check('an empty name: 0', rules.nameScore('', 'Acme') === 0 && rules.nameScore('Sdn Bhd', 'Acme') === 0)

  // ---- 1. the pick ---------------------------------------------------------------------------------
  const s = rules.settings({})
  same('settings: 0.85 and 0.10 by default', [s.minScore, s.minLead], [0.85, 0.1])
  same('settings: AGENT_RULES_MIN_SCORE and AGENT_RULES_MIN_LEAD', (({ minScore, minLead }) => [minScore, minLead])(rules.settings({ AGENT_RULES_MIN_SCORE: '0.9', AGENT_RULES_MIN_LEAD: '0.2' })), [0.9, 0.2])
  same('settings: nonsense falls back to the default', (({ minScore, minLead }) => [minScore, minLead])(rules.settings({ AGENT_RULES_MIN_SCORE: 'x', AGENT_RULES_MIN_LEAD: '-1' })), [0.85, 0.1])

  const hit = (supplier, name, blocked = false) => ({ supplier, name, blocked })
  const ranked = rules.rankParties('Domestic MY Suplier 1', [hit('100011', 'Domestic MY Supplier 2'), hit('100010', 'Domestic MY Supplier 1'), hit('100002', 'Blocked Trading', true)])
  same('ranked by the score, best first', ranked.map(r => [r.supplier, r.score]), [['100010', 0.95], ['100011', 0.89], ['100002', ranked[2].score]])

  const one = rules.pickParty(rules.rankParties('Domestic MY Suplier 1', [hit('100010', 'Domestic MY Supplier 1')]), s)
  same('one close name, nothing else: picked', one.pick && one.pick.supplier, '100010')
  const two = rules.pickParty(ranked, s)
  check('two close names (0.95, 0.89): not clearly ahead, nothing picked', two.pick === null && /not clearly ahead/.test(two.why), two.why)
  same('...and both listed as candidates', two.candidates.map(c => c.supplier).slice(0, 2), ['100010', '100011'])
  const low = rules.pickParty(rules.rankParties('Domestic', [hit('100010', 'Domestic MY Supplier 1')]), s)
  check('the best is below the minimum score: nothing picked', low.pick === null && /below/.test(low.why), low.why)
  const blocked = rules.pickParty(rules.rankParties('Blocked Tradng', [hit('100002', 'Blocked Trading', true)]), s)
  check('the best is blocked: never picked', blocked.pick === null && /blocked/.test(blocked.why), blocked.why)
  const twins = rules.pickParty(rules.rankParties('Twin Name', [hit('100003', 'Twin Name'), hit('100004', 'Twin Name')]), s)
  check('two SAP suppliers with the same name: nothing picked', twins.pick === null)
  const none = rules.pickParty([], s)
  check('no hits: nothing picked, no candidates', none.pick === null && none.candidates.length === 0)
  const strict = rules.pickParty(rules.rankParties('Domestic MY Suplier 1', [hit('100010', 'Domestic MY Supplier 1')]), rules.settings({ AGENT_RULES_MIN_SCORE: '0.96' }))
  check('a stricter minimum (0.96): the 0.95 name is not picked', strict.pick === null)
  check('at most 5 candidates', rules.pickParty(rules.rankParties('A', 'abcdefgh'.split('').map((c, i) => hit(String(i), 'A' + c))), s).candidates.length === 5)

  // ---- 1. open purchase orders ------------------------------------------------------------------------
  const header = { currencyCode: 'MYR', netAmount: '980.00', grossAmount: '980.00' }
  const lines = [{ quantity: '1', unitPrice: '980.00', netAmount: '980.00', unitOfMeasure: 'PC' }]
  const item = (no, quantity, netPrice) => ({ item: no, quantity, unit: 'PC', netPrice, material: null })
  const order = (number, currency, netValue, items) => ({ number, currency, openItems: items.length, netValue, items })
  const tol0 = { pricePct: 0, priceAbs: 0, qtyPct: 0 }
  const orders = [
    order('4500000174', 'MYR', 980, [item('10', 1, 980)]),
    order('4500000180', 'MYR', 500, [item('10', 1, 500)]),
    order('4500000181', 'EUR', 980, [item('10', 1, 980)]),
    order('4500000182', 'MYR', 980, [item('10', 1, 490), item('20', 1, 490)])
  ]
  const m = rules.matchOrders(header, lines, orders, tol0)
  same('only the PO in the invoice currency, with its net amount and items that fit, matches', m.matches.map(o => o.number), ['4500000174'])
  same('...the one in EUR is not compared at all', m.checked.find(c => c.number === '4500000181').sameCurrency, false)
  same('...the one with two items does not fit one invoice line', m.checked.find(c => c.number === '4500000182').itemsOk, false)
  same('...the one with another amount', m.checked.find(c => c.number === '4500000180').amountOk, false)
  same('two that match: both listed', rules.matchOrders(header, lines, [orders[0], order('4500000183', 'MYR', 980, [item('10', 1, 980)])], tol0).matches.map(o => o.number), ['4500000174', '4500000183'])
  same('within the absolute tolerance (5.00)', rules.matchOrders(header, lines, [order('4500000184', 'MYR', 984, [item('10', 1, 984)])], { ...tol0, priceAbs: 5 }).matches.length, 1)
  same('just outside it', rules.matchOrders(header, lines, [order('4500000184', 'MYR', 985.01, [item('10', 1, 985.01)])], { ...tol0, priceAbs: 5 }).matches.length, 0)
  same('within the percentage (1%)', rules.matchOrders(header, lines, [order('4500000185', 'MYR', 989, [item('10', 1, 989)])], { ...tol0, pricePct: 1 }).matches.length, 1)
  same('an invoice without a currency: nothing matches', rules.matchOrders({ ...header, currencyCode: '' }, lines, orders, tol0).matches.length, 0)
  same('a PO without prices: nothing matches', rules.matchOrders(header, lines, [order('4500000186', 'MYR', null, [item('10', 1, NaN)])], tol0).matches.length, 0)

  // ---- 1. the fixed wording ----------------------------------------------------------------------------
  const price = { code: 'po-price', line: 1, name: 'Line 1 (TG0011)', purchaseOrder: '4500000174', item: '10', currency: 'MYR', decimals: 2, unit: 'PC', invoiced: 1000, ordered: 980, diff: 20, allowed: 0, pricePct: 0, priceAbs: 0, severity: 'warning' }
  const pt = rules.explainLine(price)
  check('price: both prices, the difference and the percentage', /1,000\.00 MYR per PC/.test(pt) && /980\.00 MYR per PC/.test(pt) && /20\.00 MYR per PC \(2\.04%/.test(pt), pt)
  check('price: no tolerance set, said so', /no tolerance is set/i.test(pt), pt)
  check('price, parked: a warning', /parked/.test(pt), pt)
  const pt2 = rules.explainLine({ ...price, allowed: 9.8, pricePct: 1, priceAbs: 5, severity: 'error' })
  check('price: the tolerance in words, with what it allows', /up to 9\.80 MYR/.test(pt2) && /1%/.test(pt2) && /5\.00 MYR/.test(pt2), pt2)
  check('price, posted: blocks Submit', /blocks Submit/.test(pt2), pt2)
  const qty = { code: 'po-quantity', line: 2, name: 'Line 2', purchaseOrder: '4500000174', item: '20', unit: 'PC', invoicedQty: 5, invoicedUnit: 'PC', inOrderUnit: 5, ordered: 4, allowedQty: 4, qtyPct: 0, severity: 'error' }
  const qt = rules.explainLine(qty)
  check('quantity: invoiced, ordered, how much more, the allowance', /5 PC/.test(qt) && /ordered 4 PC/.test(qt) && /1 PC more/.test(qt) && /up to 4 PC/.test(qt) && /no tolerance is set/.test(qt), qt)
  check('quantity: says the ordered quantity is used, not the open one', /ordered quantity/.test(qt), qt)
  const qt2 = rules.explainLine({ ...qty, invoicedQty: 5000, invoicedUnit: 'G', inOrderUnit: 5, unit: 'KG', ordered: 2, allowedQty: 2.2, qtyPct: 10 })
  check('quantity in another unit: the conversion shown', /5,000 G \(5 KG\)/.test(qt2) && /10%/.test(qt2), qt2)
  const ut = rules.explainLine({ code: 'po-unit', line: 1, name: 'Line 1', purchaseOrder: '4500000174', item: '10', invoicedUnit: 'BOX', orderUnit: 'PC', priceUnit: 'PC', why: 'no-conversion' })
  check('unit: both units, nothing compared, check by hand', /BOX/.test(ut) && /PC/.test(ut) && /not compared/.test(ut) && /by hand/.test(ut), ut)
  const dt = rules.explainDuplicate({ number: '5105609999', fiscalYear: '2026', status: '5' }, { documentNumber: 'INV-1' }, '100010')
  check('duplicate: the invoice number, the supplier and SAP\'s document', /INV-1/.test(dt) && /100010/.test(dt) && /5105609999\/2026/.test(dt), dt)

  // ---- 2. the line details the SAP check hands over ----------------------------------------------------
  const details = []
  const poItem = { item: '10', quantity: 1000, unit: 'PC', netPrice: 1.25, priceAmount: 125, priceQuantity: 100, orderPriceUnit: 'PC' }
  const issues = match.checkLines([{ poItem, line: { quantity: '2000', unitPrice: '1.30', unitOfMeasure: 'PC' }, index: 0 }], { purchaseOrder: '4100000600', currency: 'MYR', mode: 'post', tolerance: { pricePct: 0, priceAbs: 0.01, qtyPct: 0 } }, details)
  same('checkLines: the issues as before', issues.map(i => i.code), ['po-quantity', 'po-price'])
  same('checkLines: one detail per issue, with the numbers', details.map(d => [d.code, d.line, d.item]), [['po-quantity', 1, '10'], ['po-price', 1, '10']])
  const dp = details.find(d => d.code === 'po-price')
  same('...price: invoiced, ordered, difference, allowed, the tolerance, the severity', [dp.invoiced, dp.ordered, dp.diff, dp.allowed, dp.priceAbs, dp.currency, dp.severity], [1.3, 1.25, 0.05, 0.01, 0.01, 'MYR', 'error'])
  const dq = details.find(d => d.code === 'po-quantity')
  same('...quantity: invoiced, ordered, allowed', [dq.invoicedQty, dq.ordered, dq.allowedQty], [2000, 1000, 1000])
  check('checkLines without the third argument works as before', match.checkLines([{ poItem, line: { quantity: '1', unitPrice: '9', unitOfMeasure: 'PC' }, index: 0 }], { purchaseOrder: '1', currency: 'MYR', mode: 'park', tolerance: {} }).length === 1)

  // ---- 3. run() with a scripted lookup ---------------------------------------------------------------
  const asked = []
  const lookupWith = ({ parties = [], open = {} } = {}) => ({
    async searchParties (cfg, kind, text) { asked.push(['searchParties', kind, text]); return parties },
    async findOpenPurchaseOrders (cfg, supplier) { asked.push(['findOpenPurchaseOrders', supplier]); return open[supplier] || [] }
  })
  const cfg = { target: 'Grow', mode: 'park' }
  const payload = (h = {}) => ({ header: { senderName: 'Domestic MY Suplier 1', documentNumber: 'INV-1', ...header, ...h }, items: lines })
  const checked = (codes, facts = {}) => ({ issues: codes.map(code => ({ code, severity: 'error', message: code })), facts: { vendor: null, vendorMatches: [], purchaseOrder: null, duplicate: null, lines: [], ...facts } })

  asked.length = 0
  let r = await rules.run({ docType: 'invoice', payload: payload(), check: checked(['vendor']), cfg, lookup: lookupWith({ parties: [hit('100010', 'Domestic MY Supplier 1')] }), env: {} })
  same('misspelt vendor, one close name: setSupplier proposed', r.proposal && r.proposal.changes, [{ kind: 'setSupplier', supplier: '100010' }])
  same('...asked SAP once, by the name on the invoice', asked, [['searchParties', 'supplier', 'Domestic MY Suplier 1']])
  check('...the explanation names the supplier and the score', /Domestic MY Supplier 1/.test(r.explanations[0].text) && /0\.95/.test(r.explanations[0].text), r.explanations[0].text)
  check('...the number is evidence for the verifier', r.evidence.has('100010'))
  check('...one step in plain words', r.trace.length === 1 && /^Searched the SAP suppliers for "Domestic MY Suplier 1"/.test(r.trace[0].text), JSON.stringify(r.trace))
  check('...the vendor is not "resolved" until the verifier keeps the proposal', !r.resolved.has('vendor'))

  r = await rules.run({ docType: 'invoice', payload: payload(), check: checked(['vendor']), cfg, lookup: lookupWith({ parties: [hit('100010', 'Domestic MY Supplier 1'), hit('100011', 'Domestic MY Supplier 2')] }), env: {} })
  check('two close names: no proposal, both listed in the explanation', r.proposal === null && /100010/.test(r.explanations[0].text) && /100011/.test(r.explanations[0].text) && /not clearly ahead/.test(r.explanations[0].text), r.explanations[0]?.text)

  r = await rules.run({ docType: 'invoice', payload: payload(), check: checked(['vendor']), cfg, lookup: lookupWith(), env: {} })
  check('no hits: said so, no proposal', r.proposal === null && /no SAP supplier/i.test(r.explanations[0].text), r.explanations[0]?.text)

  asked.length = 0
  r = await rules.run({
    docType: 'invoice', payload: payload({ purchaseOrderNumber: '' }), check: checked(['po-absent'], { vendor: { supplier: '100010', name: 'Domestic MY Supplier 1' } }), cfg, env: {},
    lookup: lookupWith({ open: { 100010: orders } })
  })
  same('no PO number, the supplier known: its open POs, exactly one matches, setField proposed', r.proposal && r.proposal.changes, [{ kind: 'setField', field: 'purchaseOrderNumber', value: '4500000174' }])
  same('...asked SAP for that supplier\'s open POs', asked, [['findOpenPurchaseOrders', '100010']])
  check('...the explanation says why this one', /4500000174/.test(r.explanations[0].text) && /980\.00 MYR/.test(r.explanations[0].text), r.explanations[0]?.text)

  r = await rules.run({
    docType: 'invoice', payload: payload(), check: checked(['po-missing'], { vendor: { supplier: '100010', name: 'x' } }), cfg, env: {},
    lookup: lookupWith({ open: { 100010: [orders[0], order('4500000183', 'MYR', 980, [item('10', 1, 980)])] } })
  })
  check('PO unknown, two open POs match: both listed, nothing proposed', r.proposal === null && /4500000174/.test(r.explanations[0].text) && /4500000183/.test(r.explanations[0].text), r.explanations[0]?.text)

  asked.length = 0
  r = await rules.run({ docType: 'invoice', payload: payload(), check: checked(['po-absent']), cfg, env: {}, lookup: lookupWith() })
  check('no PO, no supplier known: nothing looked up, said why', asked.length === 0 && /supplier/.test(r.explanations[0]?.text || ''), r.explanations[0]?.text)

  asked.length = 0
  r = await rules.run({
    docType: 'invoice', payload: payload({ purchaseOrderNumber: '' }), check: checked(['vendor', 'po-absent']), cfg, env: {},
    lookup: lookupWith({ parties: [hit('100010', 'Domestic MY Supplier 1')], open: { 100010: orders } })
  })
  same('misspelt vendor and no PO: the supplier picked first, then its open POs; both changes proposed', r.proposal && r.proposal.changes.map(c => c.kind), ['setSupplier', 'setField'])

  r = await rules.run({ docType: 'invoice', payload: payload(), check: checked(['po-price', 'duplicate'], { lines: [price], duplicate: { number: '5105609999', fiscalYear: '2026' } }), cfg, env: {}, lookup: lookupWith() })
  same('price and duplicate: explained from the facts, resolved, no lookup, no proposal', [r.explanations.map(e => e.issueCode), [...r.resolved].sort(), r.proposal], [['po-price', 'duplicate'], ['duplicate', 'po-price'], null])

  r = await rules.run({ docType: 'invoice', payload: payload(), check: checked(['po-vendor', 'po-lines']), cfg, env: {}, lookup: lookupWith() })
  check('problems the rules have no answer for: nothing said, nothing resolved', r.explanations.length === 0 && r.resolved.size === 0 && r.proposal === null)

  r = await rules.run({ docType: 'purchaseOrder', payload: payload(), check: checked(['customer']), cfg, env: {}, lookup: lookupWith({ parties: [hit('17100001', 'Acme')] }) })
  check('a customer document: not handled by the exact check in this step', r.explanations.length === 0 && r.proposal === null)

  r = await rules.run({ docType: 'invoice', payload: payload(), check: checked(['vendor']), cfg, env: {}, party: '100010', lookup: lookupWith({ parties: [hit('100010', 'x')] }) })
  check('a supplier picked by a person: no name search over it', r.proposal === null && r.explanations.length === 0)

  // ---- 4. against the fake SAP: GET only -------------------------------------------------------------
  const sap = await fake.start()
  try {
    Object.assign(process.env, { S4_GROW_URL: sap.url, S4_GROW_USER: 'comm', S4_GROW_PASSWORD: 'secret', S4_GROW_COMPANY_CODE: '1710', S4_GROW_TAX_CODE: 'V1', S4_GROW_GL_ACCOUNT: '600000' })
    sap.state.vendors.push({ Supplier: '100010', SupplierName: 'Domestic MY Supplier 1', PostingIsBlocked: false })
    sap.state.orders['4500000174'] = { PurchaseOrder: '4500000174', Supplier: '100010', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ PurchaseOrderItem: '10', OrderQuantity: '1', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: '980.00', NetPriceQuantity: '1' }] } }
    const cfgOf = require('../srv/lib/s4-config')
    r = await rules.run({ docType: 'invoice', payload: payload({ purchaseOrderNumber: '' }), check: checked(['vendor', 'po-absent']), cfg: cfgOf.settings('Grow'), env: {} })
    same('fake SAP: supplier and PO found by the rules', r.proposal && r.proposal.changes, [{ kind: 'setSupplier', supplier: '100010' }, { kind: 'setField', field: 'purchaseOrderNumber', value: '4500000174' }])
    check('fake SAP: GET requests only', sap.state.requests.length > 0 && sap.state.requests.every(q => q.method === 'GET'), sap.state.requests.map(q => q.method).join())
  } finally { await sap.stop() }

  console.log(failures ? `\n${failures} FAILED` : '\nAll passed.')
  process.exitCode = failures ? 1 : 0
})().catch(e => { console.error(e); process.exitCode = 1 })
