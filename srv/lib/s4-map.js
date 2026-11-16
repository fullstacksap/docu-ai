'use strict'
/**
 * Our invoice ({ header, items }, as built by validate.js) -> the body SAP's supplier invoice API expects.
 * Pure function, no network. EVERY SAP field name sent lives in NAMES below, so one look (or `npm run check:s4`
 * against your tenant's $metadata) tells whether they are right for your release.
 *
 * Two shapes, depending on the invoice:
 *   - with a purchase order: lines refer to purchase-order items (the vendor invoice is matched to the order)
 *   - without one: lines are booked to one expense G/L account (S4_<TARGET>_GL_ACCOUNT)
 */
const { parseAmount, parseDate } = require('./validate')
const { S4Error } = require('./s4-client')

const NAMES = {
  header: ['CompanyCode', 'DocumentDate', 'PostingDate', 'TaxDeterminationDate', 'SupplierInvoiceIDByInvcgParty', 'InvoicingParty', 'DocumentCurrency',
    'InvoiceGrossAmount', 'DocumentHeaderText', 'TaxIsCalculatedAutomatically', 'SupplierInvoiceStatus'],
  navPurchaseOrder: 'to_SuplrInvcItemPurOrdRef',
  purchaseOrderItem: ['SupplierInvoiceItem', 'PurchaseOrder', 'PurchaseOrderItem', 'DocumentCurrency', 'SupplierInvoiceItemAmount',
    'TaxCode', 'QuantityInPurchaseOrderUnit', 'PurchaseOrderQuantityUnit'],
  navGlAccount: 'to_SupplierInvoiceItemGLAcct',
  glAccountItem: ['SupplierInvoiceItem', 'CompanyCode', 'GLAccount', 'DocumentCurrency', 'SupplierInvoiceItemAmount',
    'DebitCreditCode', 'TaxCode', 'SupplierInvoiceItemText']
}
const PARKED = 'A' // SupplierInvoiceStatus that makes SAP keep the invoice as a draft (needs a release that supports parking)
const TOLERANCE = 0.01

const odataDate = d => `/Date(${d.getTime()})/`
const money = n => n.toFixed(2)
/** Written on the invoice in SAP so a retry can tell its own invoice from somebody else's with the same number. */
const marker = key => 'DOX-' + String(key).replace(/[^0-9a-z]/gi, '').slice(0, 12)

/** Net total of the invoice: the net amount, else gross minus tax. null when it cannot be known. */
function netTotal (header) {
  const net = parseAmount(header.netAmount)
  if (net !== null) return net
  const gross = parseAmount(header.grossAmount)
  const tax = header.taxAmount ? parseAmount(header.taxAmount) : 0
  return gross !== null && tax !== null ? gross - tax : null
}

const sameNumber = (a, b) => a !== null && b !== null && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < TOLERANCE
const lineText = l => [l.description, l.materialNumber, l.material, l.itemCode, l.articleNumber].filter(Boolean).join(' ').toLowerCase()
const lineAmount = l => {
  const a = l.netAmount ? parseAmount(l.netAmount) : null
  if (a !== null) return a
  const q = parseAmount(l.quantity), p = parseAmount(l.unitPrice)
  return q !== null && p !== null ? q * p : null
}

/** How well an invoice line fits a PO item: material code in the line text = 2, same quantity = 1, same unit price = 1. */
function scoreItem (line, poItem) {
  const material = poItem.material && lineText(line).includes(String(poItem.material).toLowerCase()) ? 2 : 0
  const qty = sameNumber(parseAmount(line.quantity), poItem.quantity) ? 1 : 0
  const price = sameNumber(parseAmount(line.unitPrice), poItem.netPrice) ? 1 : 0
  return material + qty + price
}

/** Every line to exactly one distinct PO item by content, or null when that is not clear. */
function matchByContent (lines, poItems) {
  const used = new Set()
  const pairs = []
  for (const line of lines) {
    const scored = poItems.map(poItem => ({ poItem, score: scoreItem(line, poItem) })).filter(s => s.score >= 2)
    const best = Math.max(0, ...scored.map(s => s.score))
    const top = scored.filter(s => s.score === best)
    const amount = lineAmount(line)
    if (top.length !== 1 || used.has(top[0].poItem.item) || amount === null) return null
    used.add(top[0].poItem.item)
    pairs.push({ poItem: top[0].poItem, amount, quantity: parseAmount(line.quantity), line, index: lines.indexOf(line) })
  }
  return pairs
}

/**
 * Which purchase-order item each invoice line goes to. Each pair keeps its invoice line (line, index) when it has one.
 *  - the order has ONE open item: the whole net amount goes there
 *  - every line fits exactly one open item by material code, or by quantity and unit price (an invoice may bill only some items)
 *  - as many invoice lines as open items, all with an amount: line n goes to item n
 *  - anything else cannot be matched by a program: { ok: false, reason }
 */
function planPurchaseOrder (header, lines, poItems) {
  const net = netTotal(header)
  if (!poItems.length) return { ok: false, reason: 'No item of this purchase order can still be invoiced.' }
  if (poItems.length === 1) {
    // one invoice line: it is that item's line (match-rules.js compares it); several: the whole invoice goes on the item
    const one = lines.length === 1
    return { ok: true, pairs: [{ poItem: poItems[0], amount: net, quantity: one ? parseAmount(lines[0].quantity) : null, line: one ? lines[0] : null, index: one ? 0 : null }] }
  }
  if (lines.length) {
    const pairs = matchByContent(lines, poItems)
    if (pairs) return { ok: true, pairs }
  }
  const amounts = lines.map(l => (l.netAmount ? parseAmount(l.netAmount) : null))
  if (lines.length === poItems.length && amounts.every(a => a !== null)) {
    return { ok: true, pairs: poItems.map((poItem, i) => ({ poItem, amount: amounts[i], quantity: parseAmount(lines[i].quantity), line: lines[i], index: i })) }
  }
  return { ok: false, reason: `The purchase order has ${poItems.length} open items and the invoice has ${lines.length} line(s), so they cannot be matched automatically (no line fits one item by material code, or by quantity and unit price).` }
}

/**
 * @param {{header: object, items: object[]}} payload
 * @param {{cfg: object, supplier: string, po?: object, key: string, today?: Date}} ctx
 */
function mapInvoice (payload, { cfg, supplier, po, key, today = new Date() }) {
  const { header, items } = payload
  const gross = parseAmount(header.grossAmount)
  const docDate = parseDate(header.documentDate)
  if (gross === null || !docDate) throw new S4Error('The invoice has no readable total or date.')
  if (gross < 0) throw new S4Error('Credit notes are not supported yet. Create this one in SAP.')
  const net = netTotal(header)
  if (net === null) throw new S4Error('The net amount is needed to create the invoice lines.')
  const currency = header.currencyCode
  // S4_POSTING_DATE=YYYY-MM-DD overrides the posting date (e.g. when today's period is closed in the tenant)
const override = /^\d{4}-\d{2}-\d{2}$/.test(process.env.S4_POSTING_DATE || '') ? new Date(process.env.S4_POSTING_DATE + 'T00:00:00Z') : null
const posting = override || new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()))
  const body = {
    CompanyCode: cfg.companyCode,
    DocumentDate: odataDate(docDate),
    PostingDate: odataDate(posting),
    TaxDeterminationDate: odataDate(docDate),
    SupplierInvoiceIDByInvcgParty: header.documentNumber,
    InvoicingParty: supplier,
    DocumentCurrency: currency,
    InvoiceGrossAmount: money(gross),
    DocumentHeaderText: marker(key),
    TaxIsCalculatedAutomatically: true
  }
  if (cfg.mode === 'park') body.SupplierInvoiceStatus = PARKED

  if (header.purchaseOrderNumber) {
    if (!po) throw new S4Error(`Purchase order ${header.purchaseOrderNumber} was not read from SAP.`)
    const plan = planPurchaseOrder(header, items, po.items)
    if (!plan.ok) throw new S4Error(plan.reason)
    body[NAMES.navPurchaseOrder] = plan.pairs.map((p, i) => ({
      SupplierInvoiceItem: String(i + 1),
      PurchaseOrder: header.purchaseOrderNumber,
      PurchaseOrderItem: p.poItem.item,
      DocumentCurrency: currency,
      SupplierInvoiceItemAmount: money(p.amount),
      TaxCode: cfg.taxCode,
      QuantityInPurchaseOrderUnit: String(p.quantity ?? p.poItem.quantity),
      PurchaseOrderQuantityUnit: p.poItem.unit
    }))
  } else {
    // one G/L line per invoice line when the lines add up to the net total, else a single line with the net total
    const amounts = items.map(l => (l.netAmount ? parseAmount(l.netAmount) : null))
    const sum = amounts.reduce((a, b) => a + b, 0)
    const perLine = items.length > 0 && amounts.every(a => a !== null) && Math.abs(sum - net) < TOLERANCE
    const lines = perLine ? items.map((l, i) => ({ amount: amounts[i], text: l.description })) : [{ amount: net, text: header.senderName }]
    body[NAMES.navGlAccount] = lines.map((l, i) => ({
      SupplierInvoiceItem: String(i + 1),
      CompanyCode: cfg.companyCode,
      GLAccount: cfg.glAccount,
      DocumentCurrency: currency,
      SupplierInvoiceItemAmount: money(l.amount),
      DebitCreditCode: 'S',
      TaxCode: cfg.taxCode,
      SupplierInvoiceItemText: String(l.text || '').slice(0, 50)
    }))
  }
  return body
}

module.exports = { mapInvoice, planPurchaseOrder, netTotal, marker, NAMES, PARKED }