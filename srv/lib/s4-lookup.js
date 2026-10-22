'use strict'
/**
 * Reads from SAP master data: the vendor and the purchase order. Used by validation and by submit.
 * Vendors are cached for a few minutes (the same vendor appears on many invoices).
 */
const client = require('./s4-client')

const CACHE_MS = 10 * 60 * 1000
const vendorCache = new Map() // target|name -> { at, rows }

/** Vendors whose name matches (ignoring upper/lower case). [{ supplier, name, blocked }] */
async function findVendors (cfg, name) {
  const wanted = String(name).trim()
  const key = `${cfg.target}|${wanted.toLowerCase()}`
  const hit = vendorCache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows

  const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const query = async filter => {
    const rows = await client.get(cfg, 'partner',
      `/A_Supplier?$filter=${encodeURIComponent(filter)}&$select=Supplier,SupplierName,PostingIsBlocked&$top=20`)
    return Array.isArray(rows) ? rows : []
  }

  // Grow's OData V2 has no tolower(): ask with the name as written, then with its longest word,
  // and do the case-insensitive comparison here
  let rows = await query(`SupplierName eq '${client.esc(wanted)}'`)
  if (!rows.length) {
    const word = wanted.split(/\s+/).sort((a, b) => b.length - a.length)[0]
    if (word) rows = await query(`substringof('${client.esc(word)}',SupplierName)`)
  }
  const out = rows
    .filter(r => norm(r.SupplierName) === norm(wanted))
    .map(r => ({ supplier: r.Supplier, name: r.SupplierName, blocked: !!r.PostingIsBlocked }))
  vendorCache.set(key, { at: Date.now(), rows: out })
  return out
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

const clearCache = () => vendorCache.clear()

module.exports = { findVendors, getPurchaseOrder, findInvoice, clearCache }