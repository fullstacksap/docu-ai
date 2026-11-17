'use strict'
/**
 * The exact check: what the checking agent can work out WITHOUT an AI model (docs/agent-plan.md, decisions D43 to D59).
 * It runs before the model, also when no model is configured or the AI check is switched off, and its result is
 * stored with source "rules" ("Exact check · no AI" on the review screen). A proposal it makes goes through the same
 * verifier as the model's (srv/lib/agent.js verify): a value must come from a lookup, SAP is asked again, and a dry
 * run of the SAP check must fix a problem and add none.
 *
 * Invoices only in this step. For each problem of the SAP check:
 *   po-price, po-quantity, po-unit   explained from the numbers the SAP check used (facts.lines, match-rules.js):
 *                                    both values, the difference, the tolerance of this system
 *   duplicate                        explained from SAP's invoice the SAP check found (facts.duplicate)
 *   vendor, vendor-ambiguous         the name on the invoice against searchParties' hits, by a similarity score on
 *                                    normalised names (case, punctuation, legal suffixes such as Sdn Bhd / Pte Ltd).
 *                                    The best is proposed only when it is clearly ahead: score >= AGENT_RULES_MIN_SCORE
 *                                    (0.85) and AGENT_RULES_MIN_LEAD (0.10) ahead of the next, and not blocked.
 *                                    Otherwise the candidates are listed and nothing is proposed.
 *   po-absent, po-missing            once the SAP supplier is known (or just picked above): its open purchase orders.
 *                                    One is proposed only when exactly one is in the invoice's currency, has its net
 *                                    amount within the price tolerance (MATCH_PRICE_TOLERANCE_PCT / _ABS) and items the
 *                                    invoice lines fit (s4-map.js planPurchaseOrder). Otherwise the candidates are listed.
 * Everything else (po-vendor, po-lines, customer documents, ...) is left to the model, when there is one.
 *
 * Read-only: searchParties and findOpenPurchaseOrders are GET lookups. This file loads no submit code.
 */
const { planPurchaseOrder, netTotal } = require('./s4-map')
const { tolerances, decimalsOf, roundTo } = require('./match-rules')

const num = (v, d) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 && n <= 1 ? n : d }
/** AGENT_RULES_MIN_SCORE (default 0.85) and AGENT_RULES_MIN_LEAD (default 0.10). */
const settings = (env = process.env) => ({
  minScore: num(env.AGENT_RULES_MIN_SCORE, 0.85),
  minLead: num(env.AGENT_RULES_MIN_LEAD, 0.1),
  tolerance: tolerances(env)
})
const MAX_CANDIDATES = 5

// ---- names --------------------------------------------------------------------------------------------
// Words that say what kind of company it is, not which one. Phrases first (before punctuation is gone).
const LEGAL_PHRASES = [/\(m\)/g, /\bs\/b\b/g]
const LEGAL = new Set(['sdn', 'bhd', 'berhad', 'sendirian', 'pte', 'pvt', 'pty', 'private', 'ltd', 'limited', 'inc', 'incorporated', 'co',
  'corp', 'corporation', 'company', 'plc', 'llc', 'llp', 'gmbh', 'ag', 'sa', 'bv', 'nv', 'tbk', 'pt', 'the'])

/** "TS Supply Enterprise Sdn. Bhd." -> "ts supply enterprise"; "Smith & Sons" -> "smith and sons"; accents removed. */
function normaliseName (s) {
  let t = String(s == null ? '' : s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  for (const re of LEGAL_PHRASES) t = t.replace(re, ' ')
  t = t.replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()
  return t.split(' ').filter(w => w && !LEGAL.has(w)).join(' ')
}

function levenshtein (a, b) {
  if (a === b) return 0
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[b.length]
}

/**
 * 0..1, two decimals: 1 - edit distance / length of the longer, on the normalised names without spaces. One letter
 * wrong in a 20-letter name is 0.95; spaces and dots do not count ("T.S. Supply" = "TS Supply").
 */
function nameScore (a, b) {
  const x = normaliseName(a).replace(/ /g, ''); const y = normaliseName(b).replace(/ /g, '')
  if (!x || !y) return 0
  return Math.round((1 - levenshtein(x, y) / Math.max(x.length, y.length)) * 100) / 100
}

/** searchParties' hits scored against the name, best first: [{ supplier, name, blocked, score }]. */
const rankParties = (name, hits) => (hits || [])
  .map(h => ({ supplier: h.supplier, name: h.name, blocked: !!h.blocked, score: nameScore(name, h.name) }))
  .sort((p, q) => q.score - p.score || String(p.name).localeCompare(String(q.name)))

/** { pick: hit | null, candidates: up to 5, why } — the best only when it is clearly ahead and not blocked. */
function pickParty (ranked, { minScore, minLead }) {
  const candidates = ranked.slice(0, MAX_CANDIDATES)
  const [best, next] = ranked
  if (!best) return { pick: null, candidates, why: 'no SAP supplier has a similar name' }
  const lead = Math.round((best.score - (next ? next.score : 0)) * 100) / 100
  if (best.score + 1e-9 < minScore) return { pick: null, candidates, why: `the best score ${best.score.toFixed(2)} is below ${minScore.toFixed(2)}` }
  if (lead + 1e-9 < minLead) return { pick: null, candidates, why: `the best is not clearly ahead (${lead.toFixed(2)} ahead of the next, ${minLead.toFixed(2)} needed)` }
  if (best.blocked) return { pick: null, candidates, why: `the closest, ${best.name} (${best.supplier}), is blocked for posting` }
  return { pick: best, candidates, why: null }
}

// ---- open purchase orders ----------------------------------------------------------------------------
/**
 * Which of a supplier's open purchase orders fit the invoice: the same currency first (an amount in another currency
 * is not compared), then the net amount within the price tolerance, then the items (planPurchaseOrder).
 * @returns {{ matches, checked: [{ number, currency, netValue, sameCurrency, amountOk, itemsOk }] }}
 */
function matchOrders (header, lines, orders, tolerance) {
  const currency = String(header.currencyCode || '').toUpperCase()
  const net = netTotal(header)
  const checked = (orders || []).map(o => {
    const sameCurrency = !!currency && String(o.currency || '').toUpperCase() === currency
    let amountOk = false; let itemsOk = false
    if (sameCurrency && net !== null && o.netValue != null && Number.isFinite(o.netValue)) {
      const decimals = decimalsOf(currency)
      const diff = roundTo(Math.abs(net - o.netValue), decimals)
      const allowed = Math.max(tolerance.priceAbs || 0, Math.abs(o.netValue) * (tolerance.pricePct || 0) / 100)
      amountOk = diff <= allowed + 1e-9
      itemsOk = planPurchaseOrder(header, lines || [], o.items || []).ok
    }
    return { number: o.number, currency: o.currency, netValue: o.netValue, sameCurrency, amountOk, itemsOk }
  })
  const ok = new Set(checked.filter(c => c.sameCurrency && c.amountOk && c.itemsOk).map(c => c.number))
  return { matches: (orders || []).filter(o => ok.has(o.number)), checked }
}

// ---- the fixed wording ---------------------------------------------------------------------------------
const money = (n, decimals = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
const qty = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 })
const severityText = sev => sev === 'error'
  ? 'Invoices are posted directly on this system, so this blocks Submit.'
  : 'Invoices are parked on this system, so this is a warning: the AP clerk sees it in SAP.'

/** A price, quantity or unit problem of one line, with the exact numbers and the tolerance (facts.lines entry). */
function explainLine (d) {
  if (d.code === 'po-price') {
    const c = d.currency || ''; const dec = d.decimals ?? decimalsOf(c)
    const pct = d.ordered ? ` (${(Math.round(d.diff / d.ordered * 10000) / 100).toLocaleString('en-US')}% of the PO price)` : ''
    const tol = d.pricePct || d.priceAbs
      ? `This system accepts a difference up to ${money(d.allowed, dec)} ${c} per ${d.unit} (tolerance ${d.pricePct || 0}% or ${money(d.priceAbs || 0, dec)} ${c}, whichever is larger).`
      : 'No tolerance is set on this system, so the prices must match exactly.'
    return `${d.name}: the invoice charges ${money(d.invoiced, dec)} ${c} per ${d.unit}; purchase order ${d.purchaseOrder} item ${d.item} has ${money(d.ordered, dec)} ${c} per ${d.unit}. ` +
      `The difference is ${money(d.diff, dec)} ${c} per ${d.unit}${pct}. ${tol} ${severityText(d.severity)}`
  }
  if (d.code === 'po-quantity') {
    const conv = d.invoicedUnit && d.inOrderUnit !== d.invoicedQty ? ` (${qty(d.inOrderUnit)} ${d.unit})` : ''
    const over = Math.round((d.inOrderUnit - d.ordered) * 1000) / 1000
    const tol = d.qtyPct ? `tolerance ${d.qtyPct}%` : 'no tolerance is set'
    return `${d.name}: the invoice bills ${qty(d.invoicedQty)} ${d.invoicedUnit}${conv}; purchase order ${d.purchaseOrder} item ${d.item} ordered ${qty(d.ordered)} ${d.unit}. ` +
      `That is ${qty(over)} ${d.unit} more than ordered; this system allows up to ${qty(d.allowedQty)} ${d.unit} (${tol}). ` +
      `The check uses the ordered quantity, not what is still open. ${severityText(d.severity)}`
  }
  if (d.code === 'po-unit') {
    return d.why === 'price-unit'
      ? `Purchase order ${d.purchaseOrder} item ${d.item} is priced per ${d.priceUnit} but ordered in ${d.orderUnit}, so the unit price of ${d.name} was not compared. Compare it by hand.`
      : `${d.name} is invoiced in ${d.invoicedUnit} and purchase order ${d.purchaseOrder} item ${d.item} is ordered in ${d.orderUnit}. There is no known conversion between the two, so price and quantity were not compared. Compare them by hand.`
  }
  return null
}

/** The SAP invoice the SAP check found with this supplier and invoice number. */
const explainDuplicate = (dup, header, supplier) =>
  `SAP already has invoice ${header.documentNumber} from supplier ${supplier || 'of this invoice'}: SAP document ${dup.number}/${dup.fiscalYear}${dup.status ? ` (status ${dup.status})` : ''}. ` +
  'Submitting this document would book the same invoice twice. If it is a corrected invoice, ask the supplier for a new invoice number; otherwise remove this document.'

const listParties = list => list.map(c => `${c.name} (${c.supplier}${c.blocked ? ', blocked' : ''}) ${c.score.toFixed(2)}`).join('; ')

// ---- the run -----------------------------------------------------------------------------------------
const RULE_CODES = new Set(['vendor', 'vendor-ambiguous', 'po-absent', 'po-missing', 'po-price', 'po-quantity', 'po-unit', 'duplicate'])
/** Is there anything the exact check could look at in these issues? (the gate of agent.js, before a run is claimed) */
const applies = (docType, issues) => (docType || 'invoice') === 'invoice' && (issues || []).some(i => RULE_CODES.has(i.code))

/**
 * @param o { docType, payload: { header, items }, check: the SAP check's answer (issues, facts), cfg, party (the SAP
 *            supplier picked by a person), env, lookup (s4-lookup.js, replaceable in tests) }
 * @returns {{ explanations: [{ issueCode, text }], proposal: null | { changes, reason }, evidence: Set, resolved: Set,
 *             trace: [{ step, text, ok, ms }] }}
 *   resolved: the codes explained completely (price, quantity, unit, duplicate). A proposal resolves its codes only
 *   once the verifier keeps it (agent.js). Throws what the lookup throws (S4Error: SAP not reachable).
 */
async function run ({ docType, payload, check, cfg, party, env = process.env, lookup = require('./s4-lookup') }) {
  const out = { explanations: [], proposal: null, evidence: new Set(), resolved: new Set(), trace: [] }
  if ((docType || 'invoice') !== 'invoice') return out
  const s = settings(env)
  const header = payload.header || {}
  const items = payload.items || []
  const facts = check.facts || {}
  const codes = new Set((check.issues || []).map(i => i.code))
  const say = (issueCode, text) => out.explanations.push({ issueCode, text })
  const step = (text, started, ok = true) => out.trace.push({ step: out.trace.length + 1, text, ok, ms: Date.now() - started })
  const changes = []; const reasons = []

  // price, quantity, unit: the numbers the SAP check compared
  const lines = (facts.lines || []).filter(d => codes.has(d.code))
  if (lines.length) {
    const t = Date.now()
    for (const d of lines) { const text = explainLine(d); if (text) { say(d.code, text); out.resolved.add(d.code) } }
    step(`Compared the invoice lines with purchase order ${lines[0].purchaseOrder} (price, quantity, unit): ${lines.length} difference${lines.length === 1 ? '' : 's'}`, t)
  }

  // SAP already has it
  if (codes.has('duplicate') && facts.duplicate) {
    const supplier = facts.vendor?.supplier || party || null
    say('duplicate', explainDuplicate(facts.duplicate, header, supplier))
    out.resolved.add('duplicate')
    step(`Looked in SAP for invoice ${header.documentNumber} of supplier ${supplier || '?'}: found ${facts.duplicate.number}/${facts.duplicate.fiscalYear}`, Date.now())
  }

  // the supplier: by a similarity score on searchParties' hits, never a person's pick
  let supplier = facts.vendor?.supplier || party || null
  const vendorCode = codes.has('vendor') ? 'vendor' : codes.has('vendor-ambiguous') ? 'vendor-ambiguous' : null
  if (vendorCode && !party && header.senderName) {
    const t = Date.now()
    const hits = await lookup.searchParties(cfg, 'supplier', header.senderName, { top: 20 })
    const ranked = rankParties(header.senderName, hits)
    ranked.forEach(r => out.evidence.add(String(r.supplier)))
    const { pick, candidates, why } = pickParty(ranked, s)
    step(`Searched the SAP suppliers for "${String(header.senderName).slice(0, 100)}" and scored the names: ` +
      (ranked.length ? `${ranked.length} found, best ${ranked[0].name} (${ranked[0].supplier}) ${ranked[0].score.toFixed(2)}${ranked[1] ? `, next ${ranked[1].score.toFixed(2)}` : ''}` : 'none similar'), t)
    if (pick) {
      const next = ranked[1]
      say(vendorCode, `SAP has no supplier matched to "${header.senderName}" automatically. The closest name is ${pick.name} (${pick.supplier}), similarity ${pick.score.toFixed(2)}` +
        `${next ? `, clearly ahead of ${next.name} (${next.supplier}) at ${next.score.toFixed(2)}` : ', and no other supplier is similar'}. Names are compared without case, punctuation and legal suffixes such as Sdn Bhd.`)
      changes.push({ kind: 'setSupplier', supplier: String(pick.supplier) })
      reasons.push(`${pick.name} is the only SAP supplier clearly closest to the name on the invoice`)
      supplier = String(pick.supplier)
    } else if (candidates.length) {
      say(vendorCode, `SAP has no supplier matched to "${header.senderName}" automatically. Closest names: ${listParties(candidates)}. ` +
        `Nothing is suggested because ${why} (a suggestion needs a score of at least ${s.minScore.toFixed(2)}, ${s.minLead.toFixed(2)} ahead of the next, and a supplier that is not blocked). Pick the supplier on the review screen.`)
    } else {
      say(vendorCode, `No SAP supplier has a name similar to "${header.senderName}". Check the name on the invoice, or ask master data whether the supplier exists in SAP.`)
    }
  }

  // the purchase order: the supplier's open ones
  const poCode = codes.has('po-absent') ? 'po-absent' : codes.has('po-missing') ? 'po-missing' : null
  if (poCode) {
    const which = poCode === 'po-absent' ? 'The invoice names no purchase order' : `SAP does not know purchase order ${header.purchaseOrderNumber}`
    if (!supplier) {
      say(poCode, `${which}. The SAP supplier of this invoice is not known yet, so its open purchase orders could not be looked up. Pick the supplier first.`)
    } else {
      const t = Date.now()
      const orders = await lookup.findOpenPurchaseOrders(cfg, supplier, { top: 10 })
      orders.forEach(o => out.evidence.add(String(o.number)))
      const { matches, checked } = matchOrders(header, items, orders, s.tolerance)
      const currency = header.currencyCode || '?'
      const net = netTotal(header)
      const amount = net === null ? 'its net amount' : `its net amount ${money(net, decimalsOf(currency))} ${currency}`
      const inCurrency = checked.filter(c => c.sameCurrency)
      step(`Listed the open purchase orders of supplier ${supplier}: ${orders.length}, ${inCurrency.length} in ${currency}, ${matches.length} matching the net amount and lines${matches.length ? ': ' + matches.slice(0, MAX_CANDIDATES).map(o => o.number).join(', ') : ''}`, t)
      if (matches.length === 1) {
        const o = matches[0]
        say(poCode, `${which}. Supplier ${supplier} has ${orders.length} open purchase order${orders.length === 1 ? '' : 's'} in SAP; exactly one, ${o.number}, is in ${currency}, has ${amount} (the PO: ${money(o.netValue, decimalsOf(currency))} ${o.currency}) and items the invoice lines fit.`)
        changes.push({ kind: 'setField', field: 'purchaseOrderNumber', value: String(o.number) })
        reasons.push(`purchase order ${o.number} is the only open one of the supplier that matches the invoice`)
      } else if (!orders.length) {
        say(poCode, `${which}. Supplier ${supplier} has no open purchase order in SAP that can still be invoiced.`)
      } else {
        const list = (matches.length ? matches : orders.filter(o => inCurrency.some(c => c.number === o.number))).slice(0, MAX_CANDIDATES)
        say(poCode, `${which}. Supplier ${supplier} has ${orders.length} open purchase order${orders.length === 1 ? '' : 's'} in SAP, ${inCurrency.length} in ${currency}. ` +
          (matches.length ? `${matches.length} match ${amount} and the lines: ${list.map(o => o.number).join(', ')}, so none can be chosen for sure.`
            : `None matches ${amount} and the lines${list.length ? ` (in ${currency}: ${list.map(o => o.number).join(', ')})` : ''}.`) +
          ' Nothing is suggested: enter the number from the invoice or ask the supplier.')
      }
    }
  }

  if (changes.length) out.proposal = { changes, reason: reasons.join('; ') + '.' }
  return out
}

module.exports = { settings, normaliseName, nameScore, rankParties, pickParty, matchOrders, explainLine, explainDuplicate, run, applies, RULE_CODES }
