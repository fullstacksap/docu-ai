'use strict'
/**
 * The matching rules of build step 4 (docs/agent-plan.md, section 4): an invoice against its purchase order in SAP.
 *   npm run test:match
 *
 *   1. pure: units, conversions, currency decimals, the price and quantity comparison (srv/lib/match-rules.js)
 *   2. the PO as SAP stores it: price per price unit (NetPriceQuantity), order unit, price unit of measure
 *   3. the whole SAP check (srv/lib/validation.js) against the fake SAP (test/fake-s4.js): po-price, po-quantity,
 *      po-unit, po-absent, the SAP duplicate at validation, and the facts the agent will get
 *
 * No server, no network beyond localhost.
 */
const fake = require('./fake-s4')

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
process.exitCode = 1   // until the last line: a test that stops half-way is not a pass

for (const k of Object.keys(process.env)) if (/^(S4_|MATCH_)/.test(k)) delete process.env[k]
const TODAY = new Date(2026, 9, 19)

/** Invoice fields as the database holds them: header (lineNo 0) and lines. Net = sum of the lines, no tax. */
function invoice ({ number = 'MATCH-1', supplier = 'TS SUPPLY ENTERPRISE', po = '4100000600', currency = 'MYR', lines = [], header = {} } = {}) {
  const net = lines.reduce((s, l) => s + (Number(l.netAmount) || 0), 0)
  const h = { documentNumber: number, documentDate: '2026-10-15', senderName: supplier, purchaseOrderNumber: po, currencyCode: currency, netAmount: net.toFixed(2), taxAmount: '0.00', grossAmount: net.toFixed(2), ...header }
  const rows = Object.entries(h).map(([name, value]) => ({ lineNo: 0, name, label: name, value }))
  lines.forEach((l, i) => { for (const [name, value] of Object.entries(l)) rows.push({ lineNo: i + 1, name, label: name, value: String(value) }) })
  return rows
}
const line = (quantity, unitPrice, unitOfMeasure = 'PC', extra = {}) => ({ quantity, unitPrice, unitOfMeasure, netAmount: (Number(quantity) * Number(unitPrice)).toFixed(2), description: 'Trading good', ...extra })

;(async () => {
  let match
  try { match = require('../srv/lib/match-rules') } catch (e) { check('srv/lib/match-rules.js exists', false, e.message) }
  const { check: validateReal } = require('../srv/lib/validation')
  const lookup = require('../srv/lib/s4-lookup')
  const { planPurchaseOrder } = require('../srv/lib/s4-map')

  // ---- 1. pure ----------------------------------------------------------------------------------------
  if (match) {
    const { unitOf, conversion, decimalsOf, roundTo } = match
    check('units: the spellings of a piece are one unit', ['PC', 'pcs', 'PCE', 'EA', 'each', 'ST', 'piece', 'Units', 'NOS'].every(u => unitOf(u) === 'PC'), ['pcs', 'EA', 'ST'].map(unitOf).join())
    check('units: kg, g, litre, metre spellings', unitOf('kgs') === 'KG' && unitOf('Gram') === 'G' && unitOf('Ltr') === 'L' && unitOf('metres') === 'M', [unitOf('kgs'), unitOf('Gram'), unitOf('Ltr'), unitOf('metres')].join())
    check('units: an unknown unit stays as written, in capitals', unitOf('box') === 'BOX' && unitOf(' Ctn. ') === 'CTN', `${unitOf('box')} ${unitOf(' Ctn. ')}`)
    check('units: nothing written is null', unitOf('') === null && unitOf(null) === null)
    check('conversion: the same unit is 1', conversion('PC', 'pcs') === 1)
    check('conversion: g to kg is 0.001, kg to g is 1000', conversion('G', 'KG') === 0.001 && conversion('KG', 'G') === 1000, `${conversion('G', 'KG')} ${conversion('KG', 'G')}`)
    check('conversion: ml to l, cm to m, a dozen to pieces', conversion('ML', 'L') === 0.001 && conversion('CM', 'M') === 0.01 && conversion('DZ', 'PC') === 12)
    check('conversion: unknown between different kinds (box to piece, kg to piece) is null', conversion('BOX', 'PC') === null && conversion('KG', 'PC') === null && conversion('L', 'KG') === null)
    check('currency decimals: MYR 2, JPY 0, KRW 0, KWD 3, unknown 2', decimalsOf('MYR') === 2 && decimalsOf('jpy') === 0 && decimalsOf('KRW') === 0 && decimalsOf('KWD') === 3 && decimalsOf('XYZ') === 2 && decimalsOf('') === 2)
    check('rounding: half away from zero, no float noise', roundTo(1.005, 2) === 1.01 && roundTo(333.333, 0) === 333 && roundTo(0.1 + 0.2, 2) === 0.3 && roundTo(2.5, 0) === 3, `${roundTo(1.005, 2)} ${roundTo(0.1 + 0.2, 2)}`)

    const poItem = { item: '10', quantity: 1000, unit: 'PC', orderPriceUnit: 'PC', netPrice: 1.25, priceAmount: 125, priceQuantity: 100, material: 'TG11' }
    const run = (l, opts = {}) => match.checkLines([{ poItem: opts.poItem || poItem, line: l, index: 0 }], { purchaseOrder: '4100000600', currency: opts.currency || 'MYR', mode: opts.mode || 'park', tolerance: { pricePct: 0, priceAbs: 0, qtyPct: 0, ...opts.tolerance } })
    const codes = issues => issues.map(i => `${i.code}:${i.severity}`).sort().join()
    check('same price and quantity: nothing to say', run(line(1000, '1.25')).length === 0, codes(run(line(1000, '1.25'))))
    check('price 1.26 against 1.25 (exact by default): po-price, a warning when parking', codes(run(line(1000, '1.26'))) === 'po-price:warning', codes(run(line(1000, '1.26'))))
    check('...an error when posting', codes(run(line(1000, '1.26'), { mode: 'post' })) === 'po-price:error')
    const msg = run(line(1000, '1.30'))[0]?.message || ''
    check('the message gives both prices per unit and the PO price as SAP stores it', /1\.30 MYR per PC/.test(msg) && /1\.25 MYR per PC/.test(msg) && /125\.00 per 100 PC/.test(msg) && /4100000600/.test(msg) && /item 10/.test(msg), msg)
    check('quantity above the ordered quantity: po-quantity', codes(run(line(1001, '1.25'))) === 'po-quantity:warning', codes(run(line(1001, '1.25'))))
    check('quantity below the ordered quantity: nothing (a partial invoice)', run(line(400, '1.25')).length === 0)
    check('price tolerance in percent', run(line(1000, '1.30'), { tolerance: { pricePct: 5 } }).length === 0 && run(line(1000, '1.32'), { tolerance: { pricePct: 5 } }).length === 1)
    check('price tolerance as an amount', run(line(1000, '1.30'), { tolerance: { priceAbs: 0.05 } }).length === 0 && run(line(1000, '1.31'), { tolerance: { priceAbs: 0.05 } }).length === 1)
    check('quantity tolerance in percent', run(line(1100, '1.25'), { tolerance: { qtyPct: 10 } }).length === 0 && run(line(1101, '1.25'), { tolerance: { qtyPct: 10 } }).length === 1)
    check('rounded to the currency before comparing: 33.333 per unit on the PO equals 33.33 on the invoice', run(line(3, '33.33'), { poItem: { ...poItem, quantity: 3, netPrice: 100 / 3, priceAmount: 100, priceQuantity: 3 } }).length === 0)
    check('JPY has no decimals: 333.33 per unit on the PO equals 333 on the invoice, 334 does not', run(line(3, '333'), { currency: 'JPY', poItem: { ...poItem, quantity: 3, netPrice: 1000 / 3, priceAmount: 1000, priceQuantity: 3 } }).length === 0 &&
      codes(run(line(3, '334'), { currency: 'JPY', poItem: { ...poItem, quantity: 3, netPrice: 1000 / 3, priceAmount: 1000, priceQuantity: 3 } })) === 'po-price:warning')
    check('a unit spelled differently is the same unit', run(line(1000, '1.25', 'pcs')).length === 0 && run(line(1000, '1.25', 'EA')).length === 0)
    check('no unit on the invoice line: taken as the PO\'s order unit', run(line(1000, '1.25', '')).length === 0)
    const kg = { ...poItem, quantity: 2, unit: 'KG', orderPriceUnit: 'KG', netPrice: 10, priceAmount: 10, priceQuantity: 1 }
    check('a known conversion: 2000 G at 0.01 equals 2 KG at 10.00', run(line(2000, '0.01', 'G'), { poItem: kg }).length === 0, codes(run(line(2000, '0.01', 'G'), { poItem: kg })))
    check('...and is compared after converting: 2500 G is more than 2 KG, 0.02 per G is 20.00 per KG', codes(run(line(2500, '0.02', 'G'), { poItem: kg })) === 'po-price:warning,po-quantity:warning', codes(run(line(2500, '0.02', 'G'), { poItem: kg })))
    const box = run(line(10, '99.00', 'BOX'))
    check('no conversion known (BOX against PC): one po-unit warning, no price or quantity issue', codes(box) === 'po-unit:warning', codes(box))
    check('...that says what to do', /BOX/.test(box[0]?.message) && /PC/.test(box[0]?.message) && /not compared/i.test(box[0]?.message), box[0]?.message)
    check('...also when posting: a warning, not an error', codes(run(line(10, '99.00', 'BOX'), { mode: 'post' })) === 'po-unit:warning')
    const split = run(line(1000, '9.99'), { poItem: { ...poItem, orderPriceUnit: 'KG' } })
    check('the PO prices in another unit than it orders in (KG against PC): po-unit, the price is not compared', codes(split) === 'po-unit:warning' && /KG/.test(split[0]?.message), codes(split) + ' ' + (split[0]?.message || ''))
    check('no unit price on the invoice line: the price is not compared', run({ quantity: '1000', unitOfMeasure: 'PC', netAmount: '1300.00' }).length === 0)
    check('no price on the PO: the price is not compared', run(line(1000, '1.30'), { poItem: { ...poItem, netPrice: NaN, priceAmount: null, priceQuantity: null } }).length === 0)
    check('a pair without an invoice line (the whole invoice on one PO item): nothing compared', match.checkLines([{ poItem, line: null, index: null }], { purchaseOrder: '1', currency: 'MYR', mode: 'park', tolerance: {} }).length === 0)

    check('tolerances: default 0', JSON.stringify(match.tolerances({})) === JSON.stringify({ pricePct: 0, priceAbs: 0, qtyPct: 0 }))
    check('tolerances from the settings', JSON.stringify(match.tolerances({ MATCH_PRICE_TOLERANCE_PCT: '2.5', MATCH_PRICE_TOLERANCE_ABS: '0.10', MATCH_QTY_TOLERANCE_PCT: '5' })) === JSON.stringify({ pricePct: 2.5, priceAbs: 0.1, qtyPct: 5 }))
    check('tolerances: nonsense and negative values count as 0', JSON.stringify(match.tolerances({ MATCH_PRICE_TOLERANCE_PCT: 'abc', MATCH_QTY_TOLERANCE_PCT: '-3' })) === JSON.stringify({ pricePct: 0, priceAbs: 0, qtyPct: 0 }))
  }

  // ---- 2. pairing keeps the invoice line ---------------------------------------------------------------
  const single = planPurchaseOrder({ netAmount: '10.00' }, [{ quantity: '2', netAmount: '10.00' }], [{ item: '10', quantity: 2 }])
  check('one PO item and one line: the pair carries the line', single.ok && single.pairs[0].line?.quantity === '2' && single.pairs[0].index === 0)
  const many = planPurchaseOrder({ netAmount: '10.00' }, [{ quantity: '1', netAmount: '4.00' }, { quantity: '1', netAmount: '6.00' }], [{ item: '10', quantity: 2 }])
  check('one PO item and two lines: no line (the whole invoice goes on the item)', many.ok && many.pairs.length === 1 && many.pairs[0].line == null)
  const ordered = planPurchaseOrder({ netAmount: '3.00' }, [{ netAmount: '1.00', quantity: '1' }, { netAmount: '2.00', quantity: '2' }], [{ item: '10' }, { item: '20' }])
  check('line n to item n: each pair carries its line', ordered.ok && ordered.pairs[1].line?.netAmount === '2.00' && ordered.pairs[1].index === 1)

  // ---- 3. against the fake SAP -------------------------------------------------------------------------
  const sap = await fake.start()
  const set = (extra = {}) => {
    for (const k of Object.keys(process.env)) if (/^(S4_|MATCH_)/.test(k)) delete process.env[k]
    Object.assign(process.env, { S4_GROW_URL: sap.url, S4_GROW_USER: 'comm', S4_GROW_PASSWORD: 'secret', S4_GROW_COMPANY_CODE: '1710', S4_GROW_TAX_CODE: 'V1', S4_GROW_GL_ACCOUNT: '600000' }, extra)
    lookup.clearCache()
  }
  const run = (fields, opts = {}) => validateReal('invoice', fields, { target: 'Grow', today: TODAY, ...opts })
  const codes = r => r.issues.map(i => `${i.code}:${i.severity}`).sort().join()
  const has = (r, code, severity) => r.issues.some(i => i.code === code && (!severity || i.severity === severity))
  try {
    set()
    const po = await lookup.getPurchaseOrder({ ...require('../srv/lib/s4-config').settings('Grow') }, '4100000600')
    const it = po?.items?.[0] || {}
    check('the PO is read with its price per price unit: 125.00 per 100 PC is 1.25 per PC', it.netPrice === 1.25 && it.priceAmount === 125 && it.priceQuantity === 100 && it.unit === 'PC' && it.orderPriceUnit === 'PC', JSON.stringify(it))

    let r = await run(invoice({ lines: [line(1000, '1.25')] }))
    check('PO with a price unit of 100: the invoice at 1.25 per PC matches', r.valid && r.issues.length === 0, codes(r))
    r = await run(invoice({ lines: [line(1000, '125.00')] }))
    check('...an invoice that copied the price per 100 (125.00 per PC) is a price difference', has(r, 'po-price', 'warning') && r.valid, codes(r))
    r = await run(invoice({ lines: [line(1200, '1.25')] }))
    check('...more than ordered: po-quantity', has(r, 'po-quantity', 'warning') && r.valid, codes(r))
    r = await run(invoice({ lines: [line(10, '125.00', 'BOX')] }))
    check('...invoiced in BOX, ordered in PC: a po-unit warning instead of a price error', codes(r) === 'po-unit:warning' && r.valid, codes(r))
    r = await run(invoice({ po: '4100000700', lines: [line(2000, '0.01', 'G')] }))
    check('PO in KG, invoice in G: converted, matches', r.valid && r.issues.length === 0, codes(r))
    r = await run(invoice({ po: '4100000800', lines: [line(5, '7.00')] }))
    check('PO priced per KG but ordered in PC: po-unit', codes(r) === 'po-unit:warning', codes(r))
    r = await run(invoice({ po: '4100000900', currency: 'JPY', lines: [line(3, '333')] }))
    check('JPY PO at 1000 per 3: the invoice at 333 matches (no decimals)', r.valid && r.issues.length === 0, codes(r))
    r = await run(invoice({ po: '4100000900', currency: 'JPY', lines: [line(3, '334')] }))
    check('...334 does not', has(r, 'po-price', 'warning'), codes(r))

    set({ S4_GROW_SUBMIT_MODE: 'post' })
    r = await run(invoice({ lines: [line(1000, '1.30')] }))
    check('posting mode: a price difference is an error, the document is invalid', has(r, 'po-price', 'error') && !r.valid, codes(r))
    r = await run(invoice({ lines: [line(10, '125.00', 'BOX')] }))
    check('posting mode: po-unit stays a warning', codes(r) === 'po-unit:warning' && r.valid, codes(r))
    set({ MATCH_PRICE_TOLERANCE_PCT: '5' })
    r = await run(invoice({ lines: [line(1000, '1.30')] }))
    check('MATCH_PRICE_TOLERANCE_PCT=5: 1.30 against 1.25 (4%) is accepted', r.issues.length === 0, codes(r))
    set()

    r = await run(invoice({ po: '', lines: [line(1, '10.00')] }))
    check('no PO number: po-absent, a warning', has(r, 'po-absent', 'warning') && r.valid, codes(r))
    set({ MATCH_PO_REQUIRED: 'true' })
    r = await run(invoice({ po: '', lines: [line(1, '10.00')] }))
    check('MATCH_PO_REQUIRED=true: po-absent is an error', has(r, 'po-absent', 'error') && !r.valid, codes(r))
    set()

    // the SAP duplicate, found at validation (it was found only at submit before)
    r = await run(invoice({ number: 'SEEDED-1', supplier: 'Other Vendor', po: '', lines: [line(1, '1234.50')] }))
    check('SAP already has this invoice number from this vendor: duplicate, an error', has(r, 'duplicate', 'error') && !r.valid, codes(r))
    check('...the message names SAP\'s invoice', /5105609999\/2026/.test(r.issues.find(i => i.code === 'duplicate')?.message || ''), r.issues.find(i => i.code === 'duplicate')?.message)
    r = await run(invoice({ number: 'OWN-1', supplier: 'TS SUPPLY ENTERPRISE', lines: [line(1000, '1.25')] }), { documentId: 'doc-own-1' })
    check('the invoice in SAP is this document\'s own (a submit whose answer was lost): not a duplicate', !has(r, 'duplicate'), codes(r))
    r = await run(invoice({ number: 'OWN-1', supplier: 'TS SUPPLY ENTERPRISE', lines: [line(1000, '1.25')] }), { documentId: 'another-doc' })
    check('...for another document it is', has(r, 'duplicate', 'error'), codes(r))

    // Docu AI's own documents: asked through options.localDuplicates (the handler queries the database)
    const asked = []
    r = await run(invoice({ number: 'LOCAL-1', lines: [line(1000, '1.25')] }), {
      localDuplicates: async q => { asked.push(q); return [{ fileName: 'earlier.pdf', status: 'Reviewed' }] }
    })
    check('another Docu AI document with the same supplier and number: duplicate-local, a warning', has(r, 'duplicate-local', 'warning') && r.valid, codes(r))
    check('...asked with the number, the SAP supplier and the name', asked[0]?.number === 'LOCAL-1' && asked[0]?.supplier === '100001' && asked[0]?.name === 'TS SUPPLY ENTERPRISE', JSON.stringify(asked[0]))
    check('...the message names the other file', /earlier\.pdf/.test(r.issues.find(i => i.code === 'duplicate-local')?.message || ''))

    // a supplier picked on the review screen (or proposed by the agent) is checked as such, like submit uses it
    r = await run(invoice({ supplier: 'Nobody Ltd', lines: [line(1000, '1.25')] }), { party: '100001' })
    check('picked supplier: the invoice is checked against it, whatever the printed name', r.valid && !has(r, 'vendor') && r.facts?.vendor?.supplier === '100001', codes(r))
    r = await run(invoice({ supplier: 'Nobody Ltd', lines: [line(1000, '1.25')] }), { party: '100005' })
    check('picked supplier of another PO: po-vendor', has(r, 'po-vendor', 'error'), codes(r))
    r = await run(invoice({ supplier: 'TS SUPPLY ENTERPRISE', lines: [line(1000, '1.25')] }), { party: '100002' })
    check('picked supplier that is blocked: vendor-blocked', has(r, 'vendor-blocked', 'error'), codes(r))
    r = await run(invoice({ supplier: 'TS SUPPLY ENTERPRISE', lines: [line(1000, '1.25')] }), { party: '999999' })
    check('picked supplier SAP does not know: vendor, saying it was picked', has(r, 'vendor', 'error') && /picked/.test(r.issues.find(i => i.code === 'vendor')?.message || ''), codes(r))

    // what the agent (step 5) will get
    r = await run(invoice({ lines: [line(1000, '1.30')] }))
    check('facts: the PO with its items, the vendor and the vendor matches', r.facts?.purchaseOrder?.number === '4100000600' && r.facts.purchaseOrder.items[0].netPrice === 1.25 && r.facts.vendor?.supplier === '100001' && Array.isArray(r.facts.vendorMatches), JSON.stringify(r.facts || null).slice(0, 160))
    r = await run(invoice({ number: 'SEEDED-1', supplier: 'Other Vendor', po: '', lines: [line(1, '1234.50')] }))
    check('facts: the duplicate SAP has', r.facts?.duplicate?.number === '5105609999', JSON.stringify(r.facts?.duplicate))

    // demo mode: none of this
    for (const k of Object.keys(process.env)) if (k.startsWith('S4_')) delete process.env[k]
    let localAsked = false
    r = await run(invoice({ po: '', lines: [line(1000, '9.99', 'BOX')] }), { localDuplicates: async () => { localAsked = true; return [{ fileName: 'x.pdf', status: 'Reviewed' }] } })
    check('no SAP system (demo): no matching rules, no Docu AI duplicate check', !r.issues.some(i => /^(po-price|po-quantity|po-unit|po-absent|duplicate|duplicate-local)$/.test(i.code)) && !localAsked, codes(r))
  } catch (e) {
    check('the test ran to the end', false, e && e.stack)
  } finally {
    await sap.stop()
  }

  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exitCode = failures ? 1 : 0
})()
