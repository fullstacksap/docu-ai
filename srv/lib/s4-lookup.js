'use strict'
/**
 * Reads from SAP master data: the vendor and the purchase order. Used by validation and by submit.
 * Vendors are cached for a few minutes (the same vendor appears on many invoices).
 *
 * How an invoice's supplier name becomes an SAP supplier (findVendors), first match wins:
 *   1. alias      - a person picked the SAP supplier for this exact name before (review screen, docx.SupplierAliases)
 *   2. exact      - SAP has a supplier with this name (ignoring upper/lower case and punctuation)
 *   3. same-name  - the same name apart from legal suffixes: "TS SUPPLY ENTERPRISE" = "TS Supply Enterprise Sdn Bhd"
 * Anything looser (a typo, a different word) is never matched automatically: the review screen shows
 * searchVendors() suggestions and a person picks.
 */
const client = require('./s4-client')

const CACHE_MS = 10 * 60 * 1000
const vendorCache = new Map() // target|name -> { at, rows }

const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
// words that say what kind of company it is, not which one
const LEGAL = new Set(['sdn', 'bhd', 'berhad', 'pte', 'pty', 'ltd', 'limited', 'inc', 'incorporated', 'co', 'corp', 'corporation',
  'company', 'plc', 'llc', 'llp', 'gmbh', 'ag', 'sa', 'bv', 'nv', 'tbk', 'pt', 'the'])
const tokens = s => norm(s).split(' ').filter(w => w && !LEGAL.has(w))
/** The name without legal suffixes: "TS Supply Enterprise Sdn. Bhd." -> "ts supply enterprise" */
const coreName = s => tokens(s).join(' ')

/** 0..1: how many words two names share (Dice coefficient, legal suffixes ignored). */
function similarity (a, b) {
  const A = new Set(tokens(a))
  const B = new Set(tokens(b))
  if (!A.size || !B.size) return 0
  let shared = 0
  for (const w of A) if (B.has(w)) shared++
  return (2 * shared) / (A.size + B.size)
}

// Suppliers (invoices) and customers (purchase orders, payment advices) are matched the same way. Rows always use
// the key `supplier` for the SAP number, whatever the kind, so the review screen and its service types stay one shape.
const KINDS = {
  supplier: {
    entity: 'A_Supplier', id: 'Supplier', name: 'SupplierName', select: 'Supplier,SupplierName,PostingIsBlocked',
    blocked: r => !!r.PostingIsBlocked, aliasTarget: t => t
  },
  customer: {
    entity: 'A_Customer', id: 'Customer', name: 'CustomerName',
    select: 'Customer,CustomerName,PostingIsBlocked,OrderIsBlockedForCustomer,DeletionIndicator',
    blocked: r => !!r.PostingIsBlocked || !!r.OrderIsBlockedForCustomer || !!r.DeletionIndicator,
    aliasTarget: t => `${t}-C`   // aliases share one table; customers get their own "target" so names never mix
  }
}
const kindOf = k => KINDS[k] || KINDS.supplier
const rowOf = (r, how, kind = 'supplier') => {
  const K = kindOf(kind)
  return { supplier: r[K.id], name: r[K.name], blocked: K.blocked(r), how }
}

async function queryParties (cfg, kind, filter, top = 20) {
  const K = kindOf(kind)
  const rows = await client.get(cfg, 'partner',
    `/${K.entity}?$filter=${encodeURIComponent(filter)}&$select=${K.select}&$top=${top}`)
  return Array.isArray(rows) ? rows : []
}

// ---- 1. aliases: what people picked before ------------------------------------------------------
// Kept in the database (docx.SupplierAliases). Without a database (unit tests) there are simply no aliases.
function aliasTable () {
  try {
    const cds = require('@sap/cds')
    const { SupplierAliases } = cds.entities('docx')
    return cds.db && SupplierAliases ? { db: cds.db, SupplierAliases } : null
  } catch { return null }
}

async function aliasFor (target, name) {
  const t = aliasTable()
  const alias = norm(name)
  if (!t || !alias) return null
  try {
    return await t.db.run(SELECT.one.from(t.SupplierAliases).where({ target, alias }))
  } catch { return null }
}

/** Remember that documents showing `name` come from SAP supplier (or customer, kind) `supplier` in this target system. */
async function rememberAlias (target, name, supplier, supplierName, by, kind = 'supplier') {
  const t = aliasTable()
  const alias = norm(name)
  if (!t || !alias || !supplier) return
  await t.db.run(UPSERT.into(t.SupplierAliases).entries({ target: kindOf(kind).aliasTarget(target), alias, supplier, supplierName, createdBy: by || null }))
  clearCache()
}

// ---- lookups ------------------------------------------------------------------------------------

/** SAP suppliers (or customers) for the name on a document (see the top of this file). [{ supplier, name, blocked, how }] */
async function findParties (cfg, kind, name) {
  const K = kindOf(kind)
  const wanted = String(name || '').trim()
  if (!wanted) return []

  // 1. a person's pick wins, and is checked before the cache so a new pick counts at once
  const alias = await aliasFor(K.aliasTarget(cfg.target), wanted)
  if (alias) return [{ supplier: alias.supplier, name: alias.supplierName || alias.supplier, blocked: false, how: 'alias' }]

  const key = `${cfg.target}|${kind}|${wanted.toLowerCase()}`
  const hit = vendorCache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows

  // 2. exact. Grow's OData V2 has no tolower(): ask with the name as written, then with its longest word,
  //    and do the case-insensitive comparison here
  let rows = await queryParties(cfg, kind, `${K.name} eq '${client.esc(wanted)}'`)
  if (!rows.length) {
    const word = wanted.split(/\s+/).sort((a, b) => b.length - a.length)[0]
    if (word) rows = await queryParties(cfg, kind, `substringof('${client.esc(word)}',${K.name})`)
  }
  let out = rows.filter(r => norm(r[K.name]) === norm(wanted)).map(r => rowOf(r, 'exact', kind))

  // 3. same name apart from legal suffixes, upper/lower case and punctuation
  if (!out.length && coreName(wanted)) {
    const hits = await searchParties(cfg, kind, wanted, { top: 20 })
    out = hits.filter(h => coreName(h.name) === coreName(wanted)).map(h => ({ ...h, how: 'same-name' }))
  }

  vendorCache.set(key, { at: Date.now(), rows: out })
  return out
}

/**
 * Suppliers (or customers) whose name looks like `text` (or whose number is `text`), best first: [{ supplier, name, blocked, score }].
 * For the search box on the review screen and for "did you mean" suggestions. Never used to pick on its own.
 * SAP's substringof() is case-sensitive, so each search word is asked in its common spellings (as typed, UPPER, Title).
 */
async function searchParties (cfg, kind, text, { top = 10 } = {}) {
  const K = kindOf(kind)
  const q = String(text || '').trim()
  if (q.length < 2) return []
  const key = `${cfg.target}|${kind}|search|${norm(q)}`
  const hit = vendorCache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows.slice(0, top)

  const conds = []
  if (/^\d{3,}$/.test(q)) conds.push(`${K.id} eq '${client.esc(q)}'`)
  const words = q.split(/\s+/)
    .map(w => w.replace(/[^\p{L}\p{N}&-]/gu, ''))
    .filter(w => w.length >= 2 && !LEGAL.has(w.toLowerCase()))
    .sort((a, b) => b.length - a.length)
    .slice(0, 2)
  if (!words.length && !conds.length) words.push(q)
  const spellings = w => [...new Set([w, w.toUpperCase(), w.toLowerCase(), w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()])]
  for (const w of words) for (const s of spellings(w)) conds.push(`substringof('${client.esc(s)}',${K.name})`)

  const rows = await queryParties(cfg, kind, conds.join(' or '), 50)
  const seen = new Set()
  const out = rows
    .filter(r => !seen.has(r[K.id]) && seen.add(r[K.id]))
    .map(r => ({ ...rowOf(r, undefined, kind), score: r[K.id] === q ? 1 : Math.round(similarity(q, r[K.name]) * 100) / 100 }))
    .sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  vendorCache.set(key, { at: Date.now(), rows: out })
  return out.slice(0, top)
}

/** One supplier (or customer) by its SAP number, or null. { supplier, name, blocked } */
async function getParty (cfg, kind, number) {
  const K = kindOf(kind)
  const r = await client.get(cfg, 'partner',
    `/${K.entity}('${client.esc(number)}')?$select=${K.select}`, { allowNotFound: true })
  return r && r[K.id] ? rowOf(r, undefined, kind) : null
}

const findVendors = (cfg, name) => findParties(cfg, 'supplier', name)
const searchVendors = (cfg, text, opts) => searchParties(cfg, 'supplier', text, opts)
const getVendor = (cfg, supplier) => getParty(cfg, 'supplier', supplier)

/** A purchase order as SAP sends it (with to_PurchaseOrderItem expanded) -> the shape the app uses. */
function orderOf (po) {
  const items = po.to_PurchaseOrderItem?.results || po.to_PurchaseOrderItem || []
  return {
    number: po.PurchaseOrder,
    supplier: po.Supplier,
    currency: po.DocumentCurrency,
    companyCode: po.CompanyCode,
    deleted: !!po.PurchasingDocumentDeletionCode,
    // items that can still be invoiced
    items: (Array.isArray(items) ? items : [])
      .filter(i => !i.PurchasingDocumentDeletionCode && !i.IsFinallyInvoiced)
      .map(i => ({
        item: i.PurchaseOrderItem,
        quantity: Number(i.OrderQuantity),
        unit: i.PurchaseOrderQuantityUnit,          // the order unit
        material: i.Material,
        // price per single unit (the API gives the price for NetPriceQuantity units)
        netPrice: Number(i.NetPriceAmount) / (Number(i.NetPriceQuantity) || 1),
        // as SAP stores it: priceAmount for priceQuantity units of orderPriceUnit (e.g. 125.00 per 100 PC)
        priceAmount: i.NetPriceAmount == null || i.NetPriceAmount === '' ? null : Number(i.NetPriceAmount),
        priceQuantity: Number(i.NetPriceQuantity) || 1,
        orderPriceUnit: i.OrderPriceUnit || i.PurchaseOrderQuantityUnit
      }))
  }
}

/** The purchase order with its items, or null when SAP does not know it. */
async function getPurchaseOrder (cfg, number) {
  const po = await client.get(cfg, 'order', `/A_PurchaseOrder('${client.esc(number)}')?$expand=to_PurchaseOrderItem`, { allowNotFound: true })
  return po ? orderOf(po) : null
}

/**
 * A supplier's purchase orders that can still be invoiced, newest first, in this system's company code:
 * [{ number, currency, openItems, netValue, items }]. For the agent, when an invoice names no purchase order.
 * Read only. netValue = ordered quantity x price of the open items (null when SAP gives no price).
 */
async function findOpenPurchaseOrders (cfg, supplier, { top = 10 } = {}) {
  const filter = `Supplier eq '${client.esc(supplier)}'` + (cfg.companyCode ? ` and CompanyCode eq '${client.esc(cfg.companyCode)}'` : '')
  const rows = await client.get(cfg, 'order',
    `/A_PurchaseOrder?$filter=${encodeURIComponent(filter)}&$expand=to_PurchaseOrderItem&$orderby=PurchaseOrder desc&$top=${Math.max(top * 2, 20)}`)
  return (Array.isArray(rows) ? rows : [])
    .map(orderOf)
    .filter(o => !o.deleted && o.items.length)
    .slice(0, top)
    .map(o => {
      const values = o.items.map(i => i.quantity * i.netPrice)
      const netValue = values.every(Number.isFinite) ? Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100 : null
      return { number: o.number, currency: o.currency, openItems: o.items.length, netValue, items: o.items }
    })
}

/** An invoice SAP already has for this vendor and invoice number (parked or posted). */
async function findInvoice (cfg, { companyCode, supplier, reference }) {
  const filter = `SupplierInvoiceIDByInvcgParty eq '${client.esc(reference)}' and InvoicingParty eq '${client.esc(supplier)}' and CompanyCode eq '${client.esc(companyCode)}'`
  const rows = await client.get(cfg, 'invoice',
    `/A_SupplierInvoice?$filter=${encodeURIComponent(filter)}&$select=SupplierInvoice,FiscalYear,SupplierInvoiceStatus,DocumentHeaderText&$top=1`)
  const r = Array.isArray(rows) ? rows[0] : null
  return r ? { number: r.SupplierInvoice, fiscalYear: r.FiscalYear, status: r.SupplierInvoiceStatus, headerText: r.DocumentHeaderText || '' } : null
}

function clearCache () { vendorCache.clear() }

// ---- customers: sales areas, what they ordered before, our open sales orders and billing documents ----------

/** The sales areas a customer is set up for: [{ salesOrg, distributionChannel, division, currency }] */
async function customerSalesAreas (cfg, customer) {
  const rows = await client.get(cfg, 'partner',
    `/A_CustomerSalesArea?$filter=${encodeURIComponent(`Customer eq '${client.esc(customer)}'`)}&$select=SalesOrganization,DistributionChannel,Division,Currency&$top=50`)
  return (Array.isArray(rows) ? rows : []).map(r => ({
    salesOrg: r.SalesOrganization, distributionChannel: r.DistributionChannel, division: r.Division, currency: r.Currency
  }))
}

/**
 * What this customer ordered before (their last sales orders): the materials, how the order line called them,
 * the customer's own number for them, the unit and the last price. Used to find the SAP material for a line that
 * only says "Aluminium sheet". [{ material, text, customerMaterial, unit, price }], newest first, one per material.
 */
async function customerMaterials (cfg, customer) {
  const filter = `SoldToParty eq '${client.esc(customer)}'`
  const rows = await client.get(cfg, 'salesOrder',
    `/A_SalesOrder?$filter=${encodeURIComponent(filter)}&$orderby=SalesOrder desc&$top=30&$expand=to_Item`)
  const out = new Map()
  for (const so of Array.isArray(rows) ? rows : []) {
    for (const i of so.to_Item?.results || so.to_Item || []) {
      if (!i.Material || out.has(i.Material)) continue
      const qty = Number(i.RequestedQuantity) || 0
      const amount = Number(i.NetAmount) || 0
      out.set(i.Material, {
        material: i.Material,
        text: i.SalesOrderItemText || '',
        customerMaterial: i.MaterialByCustomer || '',
        unit: i.RequestedQuantityUnit || i.OrderQuantityUnit || '',
        price: qty > 0 && amount > 0 ? amount / qty : null
      })
    }
  }
  return [...out.values()]
}

/** A sales order SAP already has for this customer and their order number, or null. */
async function findSalesOrder (cfg, { customer, reference }) {
  const filter = `SoldToParty eq '${client.esc(customer)}' and PurchaseOrderByCustomer eq '${client.esc(reference)}'`
  const rows = await client.get(cfg, 'salesOrder', `/A_SalesOrder?$filter=${encodeURIComponent(filter)}&$select=SalesOrder,TotalCreditCheckStatus&$top=1`)
  const r = Array.isArray(rows) ? rows[0] : null
  return r ? { number: r.SalesOrder, creditBlocked: r.TotalCreditCheckStatus === 'B' } : null
}

const billingRow = r => {
  const net = Number(r.TotalNetAmount) || 0
  const tax = Number(r.TaxAmount) || 0
  const date = r.BillingDocumentDate ? new Date(Number(/\d+/.exec(r.BillingDocumentDate)?.[0]) || r.BillingDocumentDate) : null
  return {
    number: r.BillingDocument,
    customer: r.SoldToParty || r.PayerParty,
    payer: r.PayerParty || r.SoldToParty,
    gross: Math.round((net + tax) * 100) / 100,
    currency: r.TransactionCurrency,
    companyCode: r.CompanyCode,
    accountingDocument: r.AccountingDocument || '',
    posted: r.AccountingPostingStatus === 'C' && !!r.AccountingDocument,
    cancelled: !!r.BillingDocumentIsCancelled,
    // the fiscal year of the journal entry; a calendar fiscal year is assumed when SAP does not say
    fiscalYear: r.FiscalYear || (date && !isNaN(date) ? String(date.getUTCFullYear()) : '')
  }
}

/**
 * One of OUR invoices to a customer, by the number the customer quotes: the billing document number, or the
 * journal entry number of it. null when SAP knows neither.
 */
async function getBillingDocument (cfg, number) {
  const n = String(number || '').trim()
  if (!/^[0-9A-Za-z]{1,10}$/.test(n)) return null
  const one = await client.get(cfg, 'billing', `/A_BillingDocument('${client.esc(n)}')`, { allowNotFound: true })
  if (one && one.BillingDocument) return billingRow(one)
  const rows = await client.get(cfg, 'billing',
    `/A_BillingDocument?$filter=${encodeURIComponent(`AccountingDocument eq '${client.esc(n)}'`)}&$top=1`)
  const r = Array.isArray(rows) ? rows[0] : null
  return r ? billingRow(r) : null
}

module.exports = {
  findVendors, searchVendors, getVendor, findParties, searchParties, getParty, rememberAlias,
  getPurchaseOrder, findOpenPurchaseOrders, findInvoice, customerSalesAreas, customerMaterials, findSalesOrder, getBillingDocument,
  clearCache, similarity, coreName, norm
}
