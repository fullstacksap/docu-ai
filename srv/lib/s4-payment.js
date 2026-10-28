'use strict'
/**
 * A customer's payment advice -> an incoming payment in SAP that clears the invoices it pays.
 * Communication scenario SAP_COM_0002 (Finance - Posting Integration), two SOAP services:
 *
 *   1. Journal Entry - Post (synchronous)      the payment: bank G/L account (debit) / customer (credit, on account).
 *                                              SAP answers at once with the journal entry number.
 *   2. Journal Entry - Clearing (asynchronous) clears the paid invoices against that payment. SAP only says "received";
 *                                              the outcome is in the Fiori app "Message Dashboard" (or the clearing
 *                                              confirmation, when the arrangement sends it back).
 *
 * Step 1 is never repeated: its journal entry number is kept on the document (sapPaymentRef) as soon as SAP gives it,
 * so a retry after a failed step 2 only asks for the clearing again.
 *
 * Only full payments are handled: every line must pay exactly the open amount of one posted invoice of this customer.
 * Discounts, deductions and short payments leave a residual item, which an AR clerk clears in SAP.
 */
const crypto = require('crypto')
const client = require('./s4-client')
const lookup = require('./s4-lookup')
const { parseAmount, parseDate, paidOf } = require('./validate')
const { S4Error } = client

const NS = 'http://sap.com/xi/SAPSCORE/SFIN'
const TOLERANCE = 0.01
// The journal entry numbers its lines in the order of ReferenceDocumentItem; the customer line is written first,
// so it is line 1 of the payment. The clearing request refers to it by that number.
const PAYMENT_CUSTOMER_ITEM = '1'
// The customer line of an invoice posted from billing is its first line.
const INVOICE_CUSTOMER_ITEM = '1'

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const day = d => d.toISOString().slice(0, 10)
const money = n => n.toFixed(2)
const messageId = (key, step) => crypto.createHash('sha1').update(`${key}|${step}|${Date.now()}`).digest('hex').slice(0, 32).toUpperCase()
const marker = key => 'DOX-' + String(key).replace(/[^0-9a-z]/gi, '').slice(0, 12)

function postingDate (today = new Date()) {
  // S4_POSTING_DATE=YYYY-MM-DD overrides the posting date (e.g. when today's period is closed in the tenant)
  const override = process.env.S4_POSTING_DATE
  if (/^\d{4}-\d{2}-\d{2}$/.test(override || '')) return new Date(override + 'T00:00:00Z')
  return new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()))
}

/**
 * Which invoice each advice line pays, checked against SAP. Pure (the billing documents are passed in).
 * bills: { [number on the advice]: billingRow | null }
 * { pairs: [{ line, bill, amount }], total, problems: [{ field, severity, code, message }] }
 */
function planPayment (header, items, bills, { customer, companyCode } = {}) {
  const problems = []
  const add = (field, severity, code, message) => problems.push({ field, severity, code, message })
  const pairs = []
  const usedDocs = new Set()
  items.forEach((l, i) => {
    const name = `Line ${i + 1} (invoice ${l.documentNumber || '?'})`
    const bill = bills[l.documentNumber]
    const amount = paidOf(l)
    if (!bill) { add(null, 'error', 'invoice-missing', `${name}: SAP has no invoice (billing document) ${l.documentNumber}.`); return }
    if (bill.cancelled) { add(null, 'error', 'invoice-cancelled', `${name}: invoice ${bill.number} is cancelled in SAP.`); return }
    if (!bill.posted) { add(null, 'error', 'invoice-not-posted', `${name}: invoice ${bill.number} is not posted to accounting in SAP yet, so it cannot be cleared.`); return }
    if (customer && bill.customer !== customer && bill.payer !== customer) {
      add(null, 'error', 'invoice-customer', `${name}: invoice ${bill.number} belongs to customer ${bill.customer}, not ${customer}.`); return
    }
    if (companyCode && bill.companyCode && bill.companyCode !== companyCode) {
      add(null, 'error', 'invoice-company', `${name}: invoice ${bill.number} is in company code ${bill.companyCode}, but this system posts in ${companyCode}.`); return
    }
    if (header.currencyCode && bill.currency && bill.currency !== header.currencyCode) {
      add(null, 'error', 'invoice-currency', `${name}: invoice ${bill.number} is in ${bill.currency}, the payment in ${header.currencyCode}.`); return
    }
    if (amount === null) return // the format check already reported it
    if (Math.abs(amount - bill.gross) >= TOLERANCE) {
      add(null, 'error', amount < bill.gross ? 'short-payment' : 'over-payment',
        `${name}: pays ${money(amount)}, but the invoice is for ${money(bill.gross)}. Only full payments are cleared automatically; post this one in SAP ("Clear Incoming Payments").`)
      return
    }
    if (usedDocs.has(bill.accountingDocument)) { add(null, 'error', 'invoice-twice', `${name}: invoice ${bill.number} is paid twice on this advice.`); return }
    usedDocs.add(bill.accountingDocument)
    pairs.push({ line: l, bill, amount })
  })
  const total = Math.round(pairs.reduce((a, p) => a + p.amount, 0) * 100) / 100
  return { pairs, total, problems }
}

/** SOAP: the incoming payment. Bank G/L account debit, customer credit (on account until cleared). */
function paymentXml (header, total, { cfg, customer, key, today }) {
  const cur = esc(header.currencyCode)
  const docDate = parseDate(header.documentDate) || postingDate(today)
  const now = new Date().toISOString()
  const text = esc(`Payment advice ${header.documentNumber}`.slice(0, 50))
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sfin="${NS}">
 <soapenv:Header/>
 <soapenv:Body>
  <sfin:JournalEntryBulkCreateRequest>
   <MessageHeader><ID>${messageId(key, 'post')}</ID><CreationDateTime>${now}</CreationDateTime></MessageHeader>
   <JournalEntryCreateRequest>
    <MessageHeader><ID>${messageId(key, 'post-1')}</ID><CreationDateTime>${now}</CreationDateTime></MessageHeader>
    <JournalEntry>
     <OriginalReferenceDocumentType>BKPFF</OriginalReferenceDocumentType>
     <BusinessTransactionType>RFBU</BusinessTransactionType>
     <AccountingDocumentType>${esc(cfg.paymentDocType || 'DZ')}</AccountingDocumentType>
     <DocumentReferenceID>${esc(String(header.documentNumber).slice(0, 16))}</DocumentReferenceID>
     <DocumentHeaderText>${esc(marker(key))}</DocumentHeaderText>
     ${cfg.apiUser ? `<CreatedByUser>${esc(cfg.apiUser)}</CreatedByUser>` : ''}
     <CompanyCode>${esc(cfg.companyCode)}</CompanyCode>
     <DocumentDate>${day(docDate)}</DocumentDate>
     <PostingDate>${day(postingDate(today))}</PostingDate>
     <Item>
      <ReferenceDocumentItem>2</ReferenceDocumentItem>
      <GLAccount>${esc(cfg.bankGlAccount)}</GLAccount>
      <AmountInTransactionCurrency currencyCode="${cur}">${money(total)}</AmountInTransactionCurrency>
      <DebitCreditCode>S</DebitCreditCode>
      <DocumentItemText>${text}</DocumentItemText>
     </Item>
     <DebtorItem>
      <ReferenceDocumentItem>${PAYMENT_CUSTOMER_ITEM}</ReferenceDocumentItem>
      <Debtor>${esc(customer)}</Debtor>
      <AmountInTransactionCurrency currencyCode="${cur}">${money(-total)}</AmountInTransactionCurrency>
      <DebitCreditCode>H</DebitCreditCode>
      <DocumentItemText>${text}</DocumentItemText>
     </DebtorItem>
    </JournalEntry>
   </JournalEntryCreateRequest>
  </sfin:JournalEntryBulkCreateRequest>
 </soapenv:Body>
</soapenv:Envelope>`
}

/** SOAP: clear the paid invoices against the payment's customer line. */
function clearingXml (header, pairs, payment, { cfg, customer, key, today }) {
  const now = new Date().toISOString()
  const date = day(postingDate(today))
  const item = (n, doc, docItem, year) => `
     <APARItems>
      <ReferenceDocumentItem>${n}</ReferenceDocumentItem>
      <CompanyCode>${esc(cfg.companyCode)}</CompanyCode>
      <AccountType>D</AccountType>
      <APARAccount>${esc(customer)}</APARAccount>
      <FiscalYear>${esc(year)}</FiscalYear>
      <AccountingDocument>${esc(doc)}</AccountingDocument>
      <AccountingDocumentItem>${esc(docItem)}</AccountingDocumentItem>
     </APARItems>`
  const items = pairs.map((p, i) => item(i + 1, p.bill.accountingDocument, INVOICE_CUSTOMER_ITEM, p.bill.fiscalYear)).join('') +
    item(pairs.length + 1, payment.document, PAYMENT_CUSTOMER_ITEM, payment.fiscalYear)
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sfin="${NS}">
 <soapenv:Header/>
 <soapenv:Body>
  <sfin:JournalEntryBulkClearingRequest>
   <MessageHeader><ID>${messageId(key, 'clear')}</ID><CreationDateTime>${now}</CreationDateTime><TestDataIndicator>false</TestDataIndicator></MessageHeader>
   <JournalEntryClearingRequest>
    <MessageHeader><ID>${messageId(key, 'clear-1')}</ID><CreationDateTime>${now}</CreationDateTime></MessageHeader>
    <JournalEntry>
     <CompanyCode>${esc(cfg.companyCode)}</CompanyCode>
     <AccountingDocumentType>${esc(cfg.paymentDocType || 'DZ')}</AccountingDocumentType>
     <DocumentDate>${date}</DocumentDate>
     <PostingDate>${date}</PostingDate>
     <CurrencyCode>${esc(header.currencyCode)}</CurrencyCode>
     <DocumentHeaderText>${esc(`Clearing ${header.documentNumber}`.slice(0, 25))}</DocumentHeaderText>
     ${cfg.apiUser ? `<CreatedByUser>${esc(cfg.apiUser)}</CreatedByUser>` : ''}${items}
    </JournalEntry>
   </JournalEntryClearingRequest>
  </sfin:JournalEntryBulkClearingRequest>
 </soapenv:Body>
</soapenv:Envelope>`
}

/** The synchronous answer: { document, fiscalYear } or an S4Error with SAP's notes. */
function readPostAnswer (xml) {
  const tag = name => [...String(xml).matchAll(new RegExp(`<(?:\\w+:)?${name}[^>]*>([^<]*)</(?:\\w+:)?${name}>`, 'g'))].map(m => m[1].trim())
  const document = tag('AccountingDocument').find(d => d && !/^0+$/.test(d))
  if (document) return { document, fiscalYear: tag('FiscalYear')[0] || '' }
  const notes = [...new Set(tag('Note').filter(Boolean))].slice(0, 3)
  throw new S4Error(notes.length ? `SAP did not post the payment: ${notes.map(client.xmlText).join(' ')}` : 'SAP did not post the payment and gave no reason.')
}

/** Reads every invoice the advice names. { [number]: billingRow | null } */
async function readBills (cfg, items) {
  const bills = {}
  for (const l of items) {
    if (l.documentNumber && !(l.documentNumber in bills)) bills[l.documentNumber] = await lookup.getBillingDocument(cfg, l.documentNumber)
  }
  return bills
}

/** Everything SAP would say before the payment is posted (used by validation and by submit). */
async function prepare (cfg, payload, { customer: picked } = {}) {
  const { header, items } = payload
  const problems = []
  let customer = picked || null
  if (!customer && header.senderName) {
    const found = await lookup.findParties(cfg, 'customer', header.senderName)
    if (!found.length) problems.push({ field: 'senderName', severity: 'error', code: 'customer', message: `Customer "${header.senderName}" was not found in ${cfg.target}. Pick the SAP customer on the review screen.` })
    else if (found.length > 1) problems.push({ field: 'senderName', severity: 'error', code: 'customer-ambiguous', message: `More than one customer in ${cfg.target} is called "${header.senderName}". Pick the right one on the review screen.` })
    else customer = found[0].supplier
  }
  const plan = planPayment(header, items, await readBills(cfg, items), { customer, companyCode: cfg.companyCode })
  return { customer, plan, problems: problems.concat(plan.problems) }
}

/**
 * Posts the payment (unless options.paymentRef says it was posted before) and asks SAP to clear the invoices.
 * options.onPosted(ref) is called as soon as the payment exists, so the caller can keep it whatever happens next.
 * Returns { reference: "Payment 1400000012/2026, clearing sent" }.
 */
async function submit (cfg, payload, key, { customer, paymentRef, onPosted, today } = {}) {
  const ready = await prepare(cfg, payload, { customer })
  const errors = ready.problems.filter(p => p.severity === 'error')
  if (errors.length || !ready.customer) throw new S4Error(errors.map(p => p.message).join(' ') || 'The SAP customer is not known. Pick it on the review screen.')
  const ctx = { cfg, customer: ready.customer, key, today }

  let payment
  const before = /^(\w+)\/(\d{4})$/.exec(paymentRef || '')
  if (before) payment = { document: before[1], fiscalYear: before[2] }
  else {
    const answer = await client.soap(cfg, cfg.jePostPath, paymentXml(payload.header, ready.plan.total, ctx))
    payment = readPostAnswer(answer.text)
    if (onPosted) await onPosted(`${payment.document}/${payment.fiscalYear}`)
  }

  try {
    await client.soap(cfg, cfg.jeClearPath, clearingXml(payload.header, ready.plan.pairs, payment, ctx))
  } catch (e) {
    throw new S4Error(`The payment was posted in SAP (${payment.document}/${payment.fiscalYear}), but the clearing request failed: ${String(e.message).replace(/\.?\s*$/, '.')} Submit again to retry the clearing only, or clear the invoices in SAP.`)
  }
  return { reference: `Payment ${payment.document}/${payment.fiscalYear}, clearing sent` }
}

module.exports = { submit, prepare, planPayment, paymentXml, clearingXml, readPostAnswer }
