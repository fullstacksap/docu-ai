'use strict'
/**
 * Matching rules: an invoice's lines against the purchase order items SAP has. Pure functions, no network, no database
 * (docs/agent-plan.md, section 4, decision D10). srv/lib/validation.js reads SAP and calls these.
 *
 * Prices are compared the way SAP stores them:
 *   - the PO price is NetPriceAmount for NetPriceQuantity units (the price unit, e.g. 125.00 per 100): s4-lookup.js
 *     divides, so poItem.netPrice is per ONE unit
 *   - the price is in OrderPriceUnit, the quantity in the order unit (PurchaseOrderQuantityUnit). When the two differ
 *     (priced per KG, ordered in PC), the price is not compared: po-unit
 *   - the invoice line is converted to the PO's order unit when its unit differs and the conversion is known
 *     (G -> KG, a dozen -> pieces); when it is not known (BOX -> PC): po-unit, and neither price nor quantity is compared
 *   - both prices are rounded to the decimals of the currency, then compared exactly (or within the tolerance)
 *
 * Severity: po-price and po-quantity are errors when the deployment POSTS invoices, warnings when it PARKS them (an AP
 * clerk looks at a parked invoice in SAP anyway). po-unit is always a warning: it says a check could not be made.
 */
const { parseAmount } = require('./validate')

// ---- units --------------------------------------------------------------------------------------------
// The spellings an invoice uses, to one code. Anything not listed is kept as written (in capitals).
const SPELLINGS = {
  PC: ['PC', 'PCS', 'PCE', 'EA', 'EACH', 'ST', 'PIECE', 'PIECES', 'UNIT', 'UNITS', 'NOS', 'NO', 'NR'],
  DZ: ['DZ', 'DOZ', 'DOZEN', 'DOZENS'],
  G: ['G', 'GR', 'GM', 'GRAM', 'GRAMS', 'GRAMME', 'GRAMMES'],
  KG: ['KG', 'KGS', 'KILO', 'KILOS', 'KILOGRAM', 'KILOGRAMS'],
  MG: ['MG', 'MILLIGRAM', 'MILLIGRAMS'],
  TO: ['TO', 'T', 'TONNE', 'TONNES'],
  ML: ['ML', 'MILLILITRE', 'MILLILITRES', 'MILLILITER', 'MILLILITERS'],
  L: ['L', 'LT', 'LTR', 'LTRS', 'LITRE', 'LITRES', 'LITER', 'LITERS'],
  MM: ['MM', 'MILLIMETRE', 'MILLIMETRES', 'MILLIMETER', 'MILLIMETERS'],
  CM: ['CM', 'CENTIMETRE', 'CENTIMETRES', 'CENTIMETER', 'CENTIMETERS'],
  M: ['M', 'MTR', 'MTRS', 'METRE', 'METRES', 'METER', 'METERS'],
  KM: ['KM', 'KILOMETRE', 'KILOMETRES', 'KILOMETER', 'KILOMETERS'],
  MIN: ['MIN', 'MINS', 'MINUTE', 'MINUTES'],
  H: ['H', 'HR', 'HRS', 'HOUR', 'HOURS']
}
const CODE = new Map(Object.entries(SPELLINGS).flatMap(([code, list]) => list.map(s => [s, code])))
// How much of the base unit one unit is. Only units of the same base convert into each other.
const SIZE = {
  PC: ['PC', 1], DZ: ['PC', 12],
  MG: ['G', 0.001], G: ['G', 1], KG: ['G', 1000], TO: ['G', 1000000],
  ML: ['L', 0.001], L: ['L', 1],
  MM: ['M', 0.001], CM: ['M', 0.01], M: ['M', 1], KM: ['M', 1000],
  MIN: ['H', 1 / 60], H: ['H', 1]
}

/** "pcs" -> "PC", "Ltr" -> "L", "box" -> "BOX", "" -> null */
function unitOf (text) {
  const s = String(text == null ? '' : text).toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!s) return null
  return CODE.get(s) || s
}

/** How many `to` units one `from` unit is (G -> KG = 0.001), or null when that is not known. */
function conversion (from, to) {
  const a = unitOf(from); const b = unitOf(to)
  if (!a || !b) return null
  if (a === b) return 1
  if (!SIZE[a] || !SIZE[b] || SIZE[a][0] !== SIZE[b][0]) return null
  return roundTo(SIZE[a][1] / SIZE[b][1], 12)
}

// ---- currency -------------------------------------------------------------------------------------------
// Decimals per ISO 4217; every other currency has 2. A SAP system can define its own (table TCURX); add the
// exceptions here if a tenant differs.
const DECIMALS = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3
}
const decimalsOf = currency => DECIMALS[String(currency || '').toUpperCase()] ?? 2

/** Rounded half away from zero, without float noise (1.005 -> 1.01). */
function roundTo (n, decimals) {
  const f = 10 ** decimals
  return Math.sign(n) * Math.round(Math.abs(n) * f + 1e-9) / f
}

// ---- settings -------------------------------------------------------------------------------------------
const nonNegative = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0 }
/** MATCH_PRICE_TOLERANCE_PCT, MATCH_PRICE_TOLERANCE_ABS, MATCH_QTY_TOLERANCE_PCT. Default 0: exact (decision D11). */
const tolerances = (env = process.env) => ({
  pricePct: nonNegative(env.MATCH_PRICE_TOLERANCE_PCT),
  priceAbs: nonNegative(env.MATCH_PRICE_TOLERANCE_ABS),
  qtyPct: nonNegative(env.MATCH_QTY_TOLERANCE_PCT)
})

// ---- the rules ------------------------------------------------------------------------------------------
const show = (n, decimals) => Number(n).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
const showQty = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 })
const lineName = (line, index) => `Line ${index + 1}${line.materialNumber ? ` (${line.materialNumber})` : line.description ? ` ("${String(line.description).slice(0, 40)}")` : ''}`

/**
 * Each invoice line against the PO item it was paired with (s4-map.js planPurchaseOrder).
 * @param pairs  [{ poItem, line, index }]  a pair without a line (the whole invoice on one item) is not compared
 * @param ctx    { purchaseOrder, currency, mode: 'park' | 'post', tolerance: { pricePct, priceAbs, qtyPct } }
 * @param details optional list: one entry per issue is added with the numbers behind it (the exact check of the agent
 *                writes its explanation from them, srv/lib/agent-rules.js). Not stored.
 * @returns issues [{ field, severity, code, message, source }]
 */
function checkLines (pairs, { purchaseOrder, currency, mode, tolerance = {} }, details = []) {
  const issues = []
  const severity = mode === 'post' ? 'error' : 'warning'
  const add = (sev, code, message) => issues.push({ field: null, severity: sev, code, message, source: 'SAP' })
  const decimals = decimalsOf(currency)

  for (const { poItem, line, index } of pairs) {
    if (!line || !poItem) continue
    const name = lineName(line, index)
    const where = `purchase order ${purchaseOrder} item ${poItem.item}`
    const about = { line: index + 1, name, purchaseOrder, item: poItem.item }
    const orderUnit = unitOf(poItem.unit)
    const lineUnit = unitOf(line.unitOfMeasure) || orderUnit   // no unit on the line: the PO's order unit

    // the invoice line in the PO's order unit
    const factor = orderUnit ? conversion(lineUnit, orderUnit) : 1
    if (factor === null) {
      add('warning', 'po-unit', `${name} is invoiced in ${line.unitOfMeasure}, ${where} is ordered in ${poItem.unit}, and there is no known conversion between them. Price and quantity were not compared: check them by hand.`)
      details.push({ ...about, code: 'po-unit', invoicedUnit: line.unitOfMeasure, orderUnit: poItem.unit, priceUnit: poItem.orderPriceUnit || poItem.unit, why: 'no-conversion' })
      continue
    }

    // quantity: not more than ordered (Q4: the ordered quantity, not what is still open)
    const qty = parseAmount(line.quantity)
    if (qty !== null && Number.isFinite(poItem.quantity)) {
      const inOrderUnit = roundTo(qty * factor, 6)
      const allowed = poItem.quantity * (1 + (tolerance.qtyPct || 0) / 100)
      if (inOrderUnit > allowed + 1e-9) {
        const converted = factor !== 1 ? ` (${showQty(inOrderUnit)} ${poItem.unit})` : ''
        add(severity, 'po-quantity', `${name}: quantity ${showQty(qty)} ${line.unitOfMeasure || poItem.unit}${converted} is more than the ${showQty(poItem.quantity)} ${poItem.unit} ordered on ${where}.`)
        details.push({ ...about, code: 'po-quantity', severity, unit: poItem.unit, invoicedQty: qty, invoicedUnit: line.unitOfMeasure || poItem.unit, inOrderUnit, ordered: poItem.quantity, allowedQty: roundTo(allowed, 6), qtyPct: tolerance.qtyPct || 0 })
      }
    }

    // price: per order unit, rounded to the currency
    const price = parseAmount(line.unitPrice)
    if (price === null || !Number.isFinite(poItem.netPrice)) continue
    const priceUnit = unitOf(poItem.orderPriceUnit) || orderUnit
    if (orderUnit && priceUnit !== orderUnit) {
      add('warning', 'po-unit', `${name}: ${where} is priced per ${poItem.orderPriceUnit} but ordered in ${poItem.unit}, so the unit price was not compared. Check it by hand.`)
      details.push({ ...about, code: 'po-unit', invoicedUnit: line.unitOfMeasure || poItem.unit, orderUnit: poItem.unit, priceUnit: poItem.orderPriceUnit, why: 'price-unit' })
      continue
    }
    const invoiced = roundTo(price / factor, decimals)
    const ordered = roundTo(poItem.netPrice, decimals)
    const diff = roundTo(Math.abs(invoiced - ordered), decimals)
    const allowed = Math.max(tolerance.priceAbs || 0, ordered * (tolerance.pricePct || 0) / 100)
    if (diff > allowed + 1e-9) {
      const stored = Number.isFinite(poItem.priceAmount) && poItem.priceQuantity && poItem.priceQuantity !== 1
        ? ` (${show(poItem.priceAmount, decimals)} per ${showQty(poItem.priceQuantity)} ${poItem.orderPriceUnit || poItem.unit} in SAP)` : ''
      const asInvoiced = factor !== 1 ? ` (${show(price, decimals)} per ${line.unitOfMeasure})` : ''
      add(severity, 'po-price', `${name}: unit price ${show(invoiced, decimals)} ${currency} per ${poItem.unit}${asInvoiced}, but ${where} has ${show(ordered, decimals)} ${currency} per ${poItem.unit}${stored}.`)
      details.push({ ...about, code: 'po-price', severity, currency, decimals, unit: poItem.unit, invoiced, ordered, diff, allowed: roundTo(allowed, decimals), pricePct: tolerance.pricePct || 0, priceAbs: tolerance.priceAbs || 0 })
    }
  }
  return issues
}

module.exports = { checkLines, tolerances, unitOf, conversion, decimalsOf, roundTo }
