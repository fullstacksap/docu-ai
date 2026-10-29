'use strict'
/**
 * "In SAP": what became of a submitted document in SAP, read live (never changes anything there).
 *
 *   invoice        the supplier invoice: SAP's own number, parked / posted / reversed, reference, amount
 *   purchaseOrder  the sales order: credit block, delivered, billed, and the customer invoices billed from it
 *   paymentAdvice  the incoming payment (its journal entry); the clearing result is in SAP's Message Dashboard
 *
 * Plus "Open in Grow" links. The launchpad address comes from S4_<TARGET>_UI_URL (e.g. https://my000000.s4hana.cloud.sap),
 * else from S4_<TARGET>_URL without "-api". The app-to-app links (intents) can be changed per system:
 *   S4_LINK_INVOICE, S4_LINK_SALES_ORDER, S4_LINK_BILLING, S4_LINK_JOURNAL_ENTRY   with {number} {year} {companyCode}
 */
const cfgOf = require('./s4-config')
const client = require('./s4-client')

const DEFAULT_LINKS = {
  invoice: '#SupplierInvoice-displayAdvanced?SupplierInvoice={number}&FiscalYear={year}',
  salesOrder: '#SalesOrder-display?SalesOrder={number}',
  billing: '#BillingDocument-displayBillingDocument?BillingDocument={number}',
  journalEntry: '#AccountingDocument-displayV2?AccountingDocument={number}&CompanyCode={companyCode}&FiscalYear={year}'
}
const LINK_ENV = { invoice: 'S4_LINK_INVOICE', salesOrder: 'S4_LINK_SALES_ORDER', billing: 'S4_LINK_BILLING', journalEntry: 'S4_LINK_JOURNAL_ENTRY' }

function uiBase (target, env = process.env) {
  const p = `S4_${String(target).toUpperCase()}_`
  const ui = (env[p + 'UI_URL'] || '').trim()
  if (ui) return ui.replace(/\/+$/, '')
  const api = (env[p + 'URL'] || '').trim()
  if (/-api\./.test(api)) return api.replace(/-api\./, '.').replace(/\/+$/, '')
  return null
}

/** Full link templates for the browser: { invoice, salesOrder, billing, journalEntry } (null when unknown). */
function linkTemplates (target, env = process.env) {
  const base = uiBase(target, env)
  const out = {}
  for (const k of Object.keys(DEFAULT_LINKS)) {
    const intent = (env[LINK_ENV[k]] || DEFAULT_LINKS[k]).trim()
    out[k] = base ? base + '/ui' + (intent.startsWith('#') ? intent : '#' + intent) : null
    // the company code is the same for every document of this deployment: filled in here, so the browser needs only the number
    const cc = (env[`S4_${String(target).toUpperCase()}_COMPANY_CODE`] || '').trim()
    if (out[k] && cc) out[k] = out[k].replace('{companyCode}', encodeURIComponent(cc))
  }
  return out
}

const fill = (tpl, v) => tpl ? tpl.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(v[k] ?? '')) : null

/** "5105600551/2026 (parked)" -> { number, year }; "Sales order 247 (credit block)" -> { number } */
function parseRef (ref) {
  const s = String(ref || '')
  let m = /(\w+)\/(\d{4})/.exec(s)
  if (m) return { number: m[1], year: m[2] }
  m = /Sales order (\w+)/i.exec(s)
  if (m) return { number: m[1] }
  m = /^MOCK-/.exec(s)
  return m ? { number: s, mock: true } : null
}

const INVOICE_STATUS = {
  A: ['Parked', 'Warning', 'Saved as a draft. AP still has to post it.'],
  B: ['Parked (complete)', 'Warning', 'Parked and marked complete. AP still has to post it.'],
  D: ['Held', 'Warning', 'Held in SAP. AP still has to post it.'],
  E: ['Parked (released)', 'Warning', 'Parked and released. AP still has to post it.'],
  5: ['Posted', 'Success', 'Posted: the amount is owed to the supplier.']
}
const DELIVERY = { A: 'Not delivered', B: 'Partly delivered', C: 'Delivered', '': 'No delivery needed' }
const BILLING = { A: 'Not billed', B: 'Partly billed', C: 'Billed', '': 'No billing needed' }
const odataDay = v => {
  const n = /\d+/.exec(String(v || ''))
  const d = n ? new Date(Number(n[0])) : new Date(v)
  return v && !isNaN(d) ? d.toISOString().slice(0, 10) : ''
}
const money = (n, cur) => (n == null || n === '' ? '' : `${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ''}`.trim())

/**
 * @param doc { docType, submittedRef, sapPaymentRef, status }
 * @returns { status, state, note, rows: [{label, value, link}], links: [{text, url}] } or null when nothing went to SAP
 */
async function sapStatus (doc, { target } = {}) {
  const ref = parseRef(doc.submittedRef)
  const payRef = parseRef(doc.sapPaymentRef)
  if (!ref && !payRef) return null
  const t = target || cfgOf.forcedTarget() || 'Grow'
  const links = linkTemplates(t)
  const cfg = cfgOf.settings(t)
  const rows = []
  const row = (label, value, link) => { if (value) rows.push({ label, value: String(value), link: link || null }) }

  if ((ref && ref.mock) || cfgOf.mode() === 'mock') {
    return { status: 'Demo', state: 'None', note: 'Submitted in demo mode: nothing was created in SAP.', rows: [{ label: 'Reference', value: doc.submittedRef, link: null }], links: [] }
  }

  const type = doc.docType || 'invoice'
  if (type === 'invoice') {
    const url = fill(links.invoice, { number: ref.number, year: ref.year, companyCode: cfg.companyCode })
    const inv = await client.get(cfg, 'invoice', `/A_SupplierInvoice(SupplierInvoice='${client.esc(ref.number)}',FiscalYear='${client.esc(ref.year)}')`, { allowNotFound: true })
    if (!inv) {
      return { status: 'Not in SAP any more', state: 'Error', note: 'SAP no longer has this invoice: the parked draft was probably deleted in SAP.', rows: [{ label: 'SAP invoice', value: `${ref.number} / ${ref.year}`, link: null }], links: [] }
    }
    const reversed = !!inv.ReverseDocument
    const [status, state, note] = reversed
      ? ['Reversed', 'Error', `Cancelled in SAP by ${inv.ReverseDocument}${inv.ReverseDocumentFiscalYear ? ' / ' + inv.ReverseDocumentFiscalYear : ''}.`]
      : (INVOICE_STATUS[inv.SupplierInvoiceStatus] || [`Status ${inv.SupplierInvoiceStatus || '?'}`, 'None', ''])
    row('SAP invoice', `${inv.SupplierInvoice} / ${inv.FiscalYear}`, url)
    row("Supplier's invoice no.", inv.SupplierInvoiceIDByInvcgParty)
    row('Supplier', inv.InvoicingParty)
    row('Amount', money(inv.InvoiceGrossAmount, inv.DocumentCurrency))
    row('Posting date', odataDay(inv.PostingDate))
    row('Company code', inv.CompanyCode)
    return { status, state, note, rows, links: url ? [{ text: 'Open in Grow', url }] : [] }
  }

  if (type === 'purchaseOrder') {
    const url = fill(links.salesOrder, { number: ref.number })
    const so = await client.get(cfg, 'salesOrder', `/A_SalesOrder('${client.esc(ref.number)}')`, { allowNotFound: true })
    if (!so) return { status: 'Not in SAP any more', state: 'Error', note: 'SAP no longer has this sales order.', rows: [{ label: 'Sales order', value: ref.number, link: null }], links: [] }
    const blocked = so.TotalCreditCheckStatus === 'B'
    const delivered = DELIVERY[so.OverallTotalDeliveryStatus ?? ''] || so.OverallTotalDeliveryStatus
    const billed = BILLING[so.OverallOrdReltdBillgStatus ?? ''] || ''
    row('Sales order', so.SalesOrder, url)
    row("Customer's PO no.", so.PurchaseOrderByCustomer)
    row('Customer', so.SoldToParty)
    row('Amount', money(so.TotalNetAmount, so.TransactionCurrency))
    row('Delivery', delivered)
    // the customer invoices billed from this order (billing documents); readable with the billing document API
    let bills = []
    try {
      const items = await client.get(cfg, 'billing', `/A_BillingDocumentItem?$filter=${encodeURIComponent(`SalesDocument eq '${client.esc(so.SalesOrder)}'`)}&$select=BillingDocument&$top=50`)
      bills = [...new Set((Array.isArray(items) ? items : []).map(i => i.BillingDocument).filter(Boolean))]
    } catch { /* billing API not reachable: the order status still shows */ }
    for (const b of bills) {
      const h = await client.get(cfg, 'billing', `/A_BillingDocument('${client.esc(b)}')`, { allowNotFound: true }).catch(() => null)
      const posted = h && h.AccountingPostingStatus === 'C'
      row('Customer invoice', `${b}${h ? ' · ' + money(Number(h.TotalNetAmount || 0) + Number(h.TaxAmount || 0), h.TransactionCurrency) : ''}${h ? (posted ? ' · posted' : ' · not posted yet') : ''}`,
        fill(links.billing, { number: b }))
    }
    const status = blocked ? 'Credit block' : bills.length ? 'Billed' : so.OverallTotalDeliveryStatus === 'C' ? 'Delivered' : 'Open'
    const state = blocked ? 'Warning' : bills.length ? 'Success' : 'Information'
    const note = blocked
      ? 'SAP blocked the order in its credit check. Credit management has to release it before delivery.'
      : bills.length ? `Billed: ${bills.length} customer invoice${bills.length > 1 ? 's' : ''} created from this order.` : `Waiting for ${so.OverallTotalDeliveryStatus === 'C' ? 'billing' : 'delivery'}.`
    return { status, state, note, rows, links: url ? [{ text: 'Open in Grow', url }] : [] }
  }

  // payment advice: the payment journal entry; whether the invoices got cleared needs journal entry read access
  const pay = payRef || ref
  const url = fill(links.journalEntry, { number: pay.number, year: pay.year, companyCode: cfg.companyCode })
  row('Payment journal entry', `${pay.number} / ${pay.year}`, url)
  row('Company code', cfg.companyCode)
  const cleared = !!doc.submittedRef
  return {
    status: cleared ? 'Posted, clearing sent' : 'Posted, clearing not sent',
    state: cleared ? 'Success' : 'Warning',
    note: cleared
      ? 'The payment is posted. Whether SAP cleared the invoices shows in the Message Dashboard app in Grow.'
      : 'The payment is posted, but the clearing request did not go through. Submit again to retry the clearing.',
    rows,
    links: url ? [{ text: 'Open in Grow', url }] : []
  }
}

module.exports = { sapStatus, linkTemplates, parseRef, uiBase, DEFAULT_LINKS }
