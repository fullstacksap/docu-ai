'use strict'
/**
 * The tools the checking agent's AI model may ask for (docs/agent-plan.md, section 3). READ ONLY: every tool is a GET
 * on SAP, or a calculation on what was read. Nothing here can create, change, park or post anything in SAP, and the
 * file does not load the submit code (test/agent-tools.js checks that).
 *
 *   definitions             what the model sees (OpenAI tool shape)
 *   run(ctx, name, args)    runs one call; never throws: { result, summary, ms } or { error, summary, ms, sapDown? }
 *   traceEntry(step, ...)   the line kept in the document's trace: the arguments and a one-line summary written HERE,
 *                           never SAP's raw answer
 *
 * ctx comes from the run, not from the model: { cfg (the SAP system), docType, payload (the document's checked
 * payload) }. So the model cannot choose another system, another company code or another document, and the kind of
 * business partner follows the document: suppliers for invoices, customers for purchase orders and payment advices.
 *
 * "Not found" is never an error: it is { found: false } or an empty list.
 */
const lookup = require('./s4-lookup')
const payment = require('./s4-payment')   // prepare() only: reads SAP, posts nothing
const { S4Error } = require('./errors')

const MAX_ROWS = 25
const INVOICE = 'invoice'
const PURCHASE_ORDER = 'purchaseOrder'
const PAYMENT_ADVICE = 'paymentAdvice'
const kindOf = docType => (docType === PURCHASE_ORDER || docType === PAYMENT_ADVICE ? 'customer' : 'supplier')

// ---- what the model sees ------------------------------------------------------------------------
const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } }
})
const text = (description, extra = {}) => ({ type: 'string', description, ...extra })

const definitions = [
  fn('getPurchaseOrder', 'Reads one purchase order from SAP: its supplier, currency, company code, and the items that can still be invoiced, with quantity, order unit, material and price (per unit, and as SAP stores it per price unit). Read-only. found: false when SAP does not know the number.',
    { number: text('the 10-digit purchase order number', { pattern: '^\\d{10}$' }) }, ['number']),
  fn('findParties', 'Looks up the SAP business partner (supplier for an invoice, customer for a purchase order or payment advice) that the app matches automatically for a name: a match picked by a person before, the exact name, or the same name apart from legal suffixes. Read-only. An empty list means there is no automatic match; use searchParties for candidates.',
    { name: text('the name as printed on the document') }, ['name']),
  fn('searchParties', 'Finds SAP business partners whose name looks like the text, or whose number is the text, best first, with a similarity score from 0 to 1. Read-only. Use it for a name that has no automatic match. A candidate is not a match: say how sure it is.',
    { text: text('2 to 100 characters: a name or part of one, or a partner number') }, ['text']),
  fn('getParty', 'Reads one SAP business partner by number: its name and whether it is blocked. Read-only. found: false when SAP does not know the number.',
    { number: text('the SAP supplier or customer number') }, ['number']),
  fn('findOpenPurchaseOrders', 'Lists the purchase orders of one SAP supplier that can still be invoiced, newest first, at most 10, with currency, number of open items and net value. Read-only. For invoices only: use it when the invoice names no purchase order, or SAP does not know the one it names.',
    { supplier: text('the SAP supplier number') }, ['supplier']),
  fn('findInvoice', 'Finds the supplier invoice SAP already has from this supplier with this invoice number (the number the supplier printed). Read-only. Says whether Docu AI created it. found: false when SAP has none. For invoices only.',
    { supplier: text('the SAP supplier number'), reference: text('the invoice number as printed') }, ['supplier', 'reference']),
  fn('findSalesOrder', 'Finds the sales order SAP already has for this customer and the customer\'s order number. Read-only. found: false when SAP has none. For customer purchase orders only.',
    { customer: text('the SAP customer number'), reference: text('the customer\'s order number as printed') }, ['customer', 'reference']),
  fn('customerMaterials', 'Lists what one customer ordered before (from their last sales orders): material, its text, the customer\'s own number for it, unit and last price. Read-only. For customer purchase orders only: use it to find the SAP material for a line that only has a description.',
    { customer: text('the SAP customer number') }, ['customer']),
  fn('preparePayment', 'Reads SAP\'s invoices that this payment advice says it pays, and works out which invoice each line pays and what SAP would object to. Read-only: it posts nothing. Works on the advice being checked; pass a customer number only to try another customer than the one matched by name. For payment advices only.',
    { customer: text('optional: the SAP customer number to try') })
]

// ---- argument checks ------------------------------------------------------------------------------
const PARAMS = Object.fromEntries(definitions.map(d => [d.function.name, d.function.parameters]))
function checkArgs (name, args) {
  const p = PARAMS[name]
  for (const key of Object.keys(args)) if (!(key in p.properties)) throw new Error(`${key} is not an argument of ${name}`)
  for (const key of p.required) if (args[key] == null || args[key] === '') throw new Error(`${key} is required`)
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string') throw new Error(`${key} must be a text`)
    if (value.length > 100) throw new Error(`${key} must be at most 100 characters`)
  }
}
const only = (ctx, types, what) => { if (!types.includes(ctx.docType || INVOICE)) throw new Error(`${what} is for ${types.map(t => ({ invoice: 'invoices', purchaseOrder: 'customer purchase orders', paymentAdvice: 'payment advices' }[t])).join(' and ')} only`) }

// ---- the tools: { result, summary } -----------------------------------------------------------------
const money = (n, currency) => n == null ? 'no price' : `${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || ''}`.trim()
const party = r => ({ number: r.supplier, name: r.name, blocked: !!r.blocked })
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

const impl = {
  async getPurchaseOrder (ctx, a) {
    if (!/^\d{10}$/.test(a.number)) throw new Error('number must be 10 digits')
    const o = await lookup.getPurchaseOrder(ctx.cfg, a.number)
    if (!o) return { result: { found: false }, summary: `PO ${a.number}: not found in ${ctx.cfg.target}` }
    const result = {
      found: true, number: o.number, supplier: o.supplier, currency: o.currency, companyCode: o.companyCode, deleted: o.deleted,
      items: o.items.slice(0, MAX_ROWS).map(i => ({
        item: i.item, quantity: i.quantity, unit: i.unit, material: i.material || null,
        netPrice: Number.isFinite(i.netPrice) ? i.netPrice : null, priceAmount: i.priceAmount, priceQuantity: i.priceQuantity, orderPriceUnit: i.orderPriceUnit
      }))
    }
    return { result, summary: `PO ${o.number}: supplier ${o.supplier}, ${o.currency}, ${plural(o.items.length, 'open item')}${o.deleted ? ', deleted' : ''}` }
  },

  async findParties (ctx, a) {
    const rows = await lookup.findParties(ctx.cfg, kindOf(ctx.docType), a.name)
    const matches = rows.slice(0, MAX_ROWS).map(r => ({ ...party(r), how: r.how }))
    return {
      result: { matches },
      summary: matches.length ? `${plural(matches.length, 'match', 'matches')}: ${matches.slice(0, 3).map(m => `${m.name} (${m.number}, ${m.how})`).join(', ')}` : 'no automatic match'
    }
  },

  async searchParties (ctx, a) {
    if (a.text.trim().length < 2) throw new Error('text must be 2 to 100 characters')
    const rows = await lookup.searchParties(ctx.cfg, kindOf(ctx.docType), a.text, { top: 10 })
    const hits = rows.map(r => ({ ...party(r), score: r.score }))
    return {
      result: { hits },
      summary: hits.length ? `${plural(hits.length, 'hit')}, best: ${hits[0].name} (${hits[0].number}, ${hits[0].score})` : 'no hits'
    }
  },

  async getParty (ctx, a) {
    const r = await lookup.getParty(ctx.cfg, kindOf(ctx.docType), a.number)
    if (!r) return { result: { found: false }, summary: `${a.number}: not found in ${ctx.cfg.target}` }
    return { result: { found: true, ...party(r) }, summary: `${r.supplier}: ${r.name}${r.blocked ? ', blocked' : ''}` }
  },

  async findOpenPurchaseOrders (ctx, a) {
    only(ctx, [INVOICE], 'findOpenPurchaseOrders')
    const rows = await lookup.findOpenPurchaseOrders(ctx.cfg, a.supplier, { top: 10 })
    const orders = rows.map(o => ({ number: o.number, currency: o.currency, openItems: o.openItems, netValue: o.netValue }))
    return {
      result: { orders },
      summary: orders.length ? `${plural(orders.length, 'open PO')}: ${orders.slice(0, 3).map(o => `${o.number} (${money(o.netValue, o.currency)})`).join(', ')}${orders.length > 3 ? ', ...' : ''}` : `no open POs for ${a.supplier}`
    }
  },

  async findInvoice (ctx, a) {
    only(ctx, [INVOICE], 'findInvoice')
    const r = await lookup.findInvoice(ctx.cfg, { companyCode: ctx.cfg.companyCode, supplier: a.supplier, reference: a.reference })
    if (!r) return { result: { found: false }, summary: `no invoice ${a.reference} from ${a.supplier} in ${ctx.cfg.target}` }
    const createdByDocuAI = /^DOX-/.test(r.headerText || '')
    return {
      result: { found: true, number: r.number, fiscalYear: r.fiscalYear, status: r.status, createdByDocuAI },
      summary: `SAP has invoice ${r.number}/${r.fiscalYear}${createdByDocuAI ? ' (created by Docu AI)' : ''}`
    }
  },

  async findSalesOrder (ctx, a) {
    only(ctx, [PURCHASE_ORDER], 'findSalesOrder')
    const r = await lookup.findSalesOrder(ctx.cfg, { customer: a.customer, reference: a.reference })
    if (!r) return { result: { found: false }, summary: `no sales order for ${a.reference} of ${a.customer}` }
    return { result: { found: true, number: r.number, creditBlocked: r.creditBlocked }, summary: `SAP has sales order ${r.number}${r.creditBlocked ? ' (credit block)' : ''}` }
  },

  async customerMaterials (ctx, a) {
    only(ctx, [PURCHASE_ORDER], 'customerMaterials')
    const rows = await lookup.customerMaterials(ctx.cfg, a.customer)
    const materials = rows.slice(0, MAX_ROWS).map(m => ({ material: m.material, text: m.text, customerMaterial: m.customerMaterial || null, unit: m.unit || null, price: m.price }))
    return { result: { materials }, summary: materials.length ? `${plural(materials.length, 'material')} ordered before` : 'nothing ordered before' }
  },

  async preparePayment (ctx, a) {
    only(ctx, [PAYMENT_ADVICE], 'preparePayment')
    const ready = await payment.prepare(ctx.cfg, ctx.payload, { customer: a.customer || undefined })
    const pairs = (ready.plan?.pairs || []).slice(0, MAX_ROWS).map(p => ({ adviceLine: p.line?.documentNumber || null, billingDocument: p.bill?.number || null, amount: p.amount }))
    const problems = ready.problems.slice(0, MAX_ROWS).map(p => ({ field: p.field || null, code: p.code, message: p.message }))
    return {
      result: { customer: ready.customer || null, pairs, total: ready.plan?.total ?? null, problems },
      summary: `customer ${ready.customer || 'not found'}, ${plural(pairs.length, 'invoice')} matched, ${plural(problems.length, 'problem')}`
    }
  }
}

/** Runs one tool call. Never throws: errors go back to the model as data. */
async function run (ctx, name, args) {
  const started = Date.now()
  const out = x => ({ ...x, ms: Date.now() - started })
  if (!Object.hasOwn(impl, name)) return out({ error: `Unknown tool ${name}`, summary: `unknown tool ${name}` })
  if (!args || typeof args !== 'object' || Array.isArray(args) || args.__invalid) return out({ error: 'Arguments were not valid JSON', summary: 'arguments were not valid JSON' })
  try {
    checkArgs(name, args)
    return out(await impl[name](ctx, args))
  } catch (e) {
    // SAP's own text can carry URLs and system details: the model and the trace get a plain sentence only
    if (e instanceof S4Error || e?.name === 'S4Error') return out({ error: 'SAP could not be reached', summary: 'SAP could not be reached', sapDown: true })
    const message = String(e?.message || e).slice(0, 200)
    return out({ error: message, summary: message })
  }
}

/** The line kept in the document's trace: what was asked and what came back, in one line. Never the result itself. */
function traceEntry (step, tool, args, outcome) {
  const kept = {}
  for (const [k, v] of Object.entries(args && typeof args === 'object' && !Array.isArray(args) ? args : {})) {
    if (k === '__invalid') continue
    kept[k] = typeof v === 'string' ? v.slice(0, 100) : v
  }
  return { step, tool, args: kept, ok: !outcome.error, summary: String(outcome.summary || outcome.error || '').slice(0, 200), ms: outcome.ms ?? null }
}

module.exports = { definitions, run, traceEntry, kindOf }
