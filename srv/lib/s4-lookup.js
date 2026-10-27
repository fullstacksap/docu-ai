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

const rowOf = (r, how) => ({ supplier: r.Supplier, name: r.SupplierName, blocked: !!r.PostingIsBlocked, how })

async function querySuppliers (cfg, filter, top = 20) {
  const rows = await client.get(cfg, 'partner',
    `/A_Supplier?$filter=${encodeURIComponent(filter)}&$select=Supplier,SupplierName,PostingIsBlocked&$top=${top}`)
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

/** Remember that invoices showing `name` come from SAP supplier `supplier` (in this target system). */
async function rememberAlias (target, name, supplier, supplierName, by) {
  const t = aliasTable()
  const alias = norm(name)
  if (!t || !alias || !supplier) return
  await t.db.run(UPSERT.into(t.SupplierAliases).entries({ target, alias, supplier, supplierName, createdBy: by || null }))
  clearCache()
}

// ---- lookups ------------------------------------------------------------------------------------

/** Vendors for the name on an invoice (see the top of this file). [{ supplier, name, blocked, how }] */
async function findVendors (cfg, name) {
  const wanted = String(name || '').trim()
  if (!wanted) return []

  // 1. a person's pick wins, and is checked before the cache so a new pick counts at once
  const alias = await aliasFor(cfg.target, wanted)
  if (alias) return [{ supplier: alias.supplier, name: alias.supplierName || alias.supplier, blocked: false, how: 'alias' }]

  const key = `${cfg.target}|${wanted.toLowerCase()}`
  const hit = vendorCache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows

  // 2. exact. Grow's OData V2 has no tolower(): ask with the name as written, then with its longest word,
  //    and do the case-insensitive comparison here
  let rows = await querySuppliers(cfg, `SupplierName eq '${client.esc(wanted)}'`)
  if (!rows.length) {
    const word = wanted.split(/\s+/).sort((a, b) => b.length - a.length)[0]
    if (word) rows = await querySuppliers(cfg, `substringof('${client.esc(word)}',SupplierName)`)
  }
  let out = rows.filter(r => norm(r.SupplierName) === norm(wanted)).map(r => rowOf(r, 'exact'))

  // 3. same name apart from legal suffixes, upper/lower case and punctuation
  if (!out.length && coreName(wanted)) {
    const hits = await searchVendors(cfg, wanted, { top: 20 })
    out = hits.filter(h => coreName(h.name) === coreName(wanted)).map(h => ({ ...h, how: 'same-name' }))
  }

  vendorCache.set(key, { at: Date.now(), rows: out })
  return out
}

/**
 * Suppliers whose name looks like `text` (or whose number is `text`), best first: [{ supplier, name, blocked, score }].
 * For the search box on the review screen and for "did you mean" suggestions. Never used to pick on its own.
 * SAP's substringof() is case-sensitive, so each search word is asked in its common spellings (as typed, UPPER, Title).
 */
async function searchVendors (cfg, text, { top = 10 } = {}) {
  const q = String(text || '').trim()
  if (q.length < 2) return []
  const key = `${cfg.target}|search|${norm(q)}`
  const hit = vendorCache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows.slice(0, top)

  const conds = []
  if (/^\d{3,}$/.test(q)) conds.push(`Supplier eq '${client.esc(q)}'`)
  const words = q.split(/\s+/)
    .map(w => w.replace(/[^\p{L}\p{N}&-]/gu, ''))
    .filter(w => w.length >= 2 && !LEGAL.has(w.toLowerCase()))
    .sort((a, b) => b.length - a.length)
    .slice(0, 2)
  if (!words.length && !conds.length) words.push(q)
  const spellings = w => [...new Set([w, w.toUpperCase(), w.toLowerCase(), w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()])]
  for (const w of words) for (const s of spellings(w)) conds.push(`substringof('${client.esc(s)}',SupplierName)`)

  const rows = await querySuppliers(cfg, conds.join(' or '), 50)
  const seen = new Set()
  const out = rows
    .filter(r => !seen.has(r.Supplier) && seen.add(r.Supplier))
    .map(r => ({ ...rowOf(r), score: r.Supplier === q ? 1 : Math.round(similarity(q, r.SupplierName) * 100) / 100 }))
    .sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  vendorCache.set(key, { at: Date.now(), rows: out })
  return out.slice(0, top)
}

/** One supplier by its SAP number, or null. { supplier, name, blocked } */
async function getVendor (cfg, supplier) {
  const r = await client.get(cfg, 'partner',
    `/A_Supplier('${client.esc(supplier)}')?$select=Supplier,SupplierName,PostingIsBlocked`, { allowNotFound: true })
  return r && r.Supplier ? rowOf(r) : null
}

/** The purchase order with its items, or null when SAP does not know it. */
async function getPurchaseOrder (cfg, number) {
  const po = await client.get(cfg, 'order', `/A_PurchaseOrder('${client.esc(number)}')?$expand=to_PurchaseOrderItem`, { allowNotFound: true })
  if (!po) return null
  const items = po.to_PurchaseOrderItem?.results || po.to_PurchaseOrderItem || []
  return {
    number: po.PurchaseOrder,
    supplier: po.Supplier,
    currency: po.DocumentCurrency,
    companyCode: po.CompanyCode,
    deleted: !!po.PurchasingDocumentDeletionCode,
    // items that can still be invoiced
    items: items
      .filter(i => !i.PurchasingDocumentDeletionCode && !i.IsFinallyInvoiced)
      .map(i => ({
        item: i.PurchaseOrderItem,
        quantity: Number(i.OrderQuantity),
        unit: i.PurchaseOrderQuantityUnit,
        material: i.Material,
        // price per single unit (the API gives the price for NetPriceQuantity units)
        netPrice: Number(i.NetPriceAmount) / (Number(i.NetPriceQuantity) || 1)
      }))
  }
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

module.exports = { findVendors, searchVendors, getVendor, rememberAlias, getPurchaseOrder, findInvoice, clearCache, similarity, coreName }
