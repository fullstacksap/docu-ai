'use strict'
/**
 * The SAP supplier (invoices) or customer (purchase orders, payment advices) of a document: search, the automatic
 * match by name (srv/lib/s4-lookup.js), and the pick a person makes on the review screen.
 */
const cds = require('@sap/cds')
const s4config = require('../lib/s4-config')
const lookup = require('../lib/s4-lookup')
const strict = require('../lib/strict')
const { explain } = require('../lib/errors')
const { TARGET_NAMES, isPostable, partyKind, pickTarget, idOf } = require('./shared')

module.exports = (srv, ctx) => {
  const { db, log } = ctx
  const { Documents } = srv.entities
  const { Documents: Docs, ExtractedFields: Fields } = cds.entities('docx')

  // ---- SAP supplier of an invoice ----------------------------------------------------------------
  // null when SAP can be asked; otherwise why not (no connection set up). Local runs without SAP get sample data.
  const supplierUnavailable = () => {
    if (s4config.mode() !== 'mock') return null
    return strict.on() ? `The connection to ${TARGET_NAMES[pickTarget()] || 'SAP'} is not set up on this system yet.` : null
  }
  const MOCK_SUPPLIERS = [
    { supplier: '1000001', name: 'Orion Aviation Supplies Sdn Bhd' },
    { supplier: '1000002', name: 'Skyline Ground Handling Sdn Bhd' },
    { supplier: '1000023', name: 'TS Supply Enterprise Sdn Bhd' }
  ]
  const MOCK_CUSTOMERS = [
    { supplier: '54100001', name: 'Domestic MY Customer 1' },
    { supplier: '54100002', name: 'Domestic MY Customer 2' }
  ]
  const mockSearch = (q, kind = 'supplier') => (kind === 'customer' ? MOCK_CUSTOMERS : MOCK_SUPPLIERS)
    .map(s => ({ ...s, blocked: false, score: s.supplier === q ? 1 : lookup.similarity(q, s.name) }))
    .filter(s => s.score > 0).sort((a, b) => b.score - a.score)

  srv.on('searchSuppliers', async req => {
    const q = String(req.data.query || '').trim()
    if (q.length < 2) return []
    const why = supplierUnavailable()
    if (why) return req.error(424, why)
    if (s4config.mode() === 'mock') return mockSearch(q)
    try {
      return await lookup.searchVendors(s4config.settings(pickTarget()), q, { top: 10 })
    } catch (e) { return req.error(424, 'Could not search the SAP suppliers: ' + explain(e).message) }
  })

  // the same search for customers (purchase orders and payment advices come from customers)
  srv.on('searchCustomers', async req => {
    const q = String(req.data.query || '').trim()
    if (q.length < 2) return []
    const why = supplierUnavailable()
    if (why) return req.error(424, why)
    if (s4config.mode() === 'mock') return mockSearch(q, 'customer')
    try {
      return await lookup.searchParties(s4config.settings(pickTarget()), 'customer', q, { top: 10 })
    } catch (e) { return req.error(424, 'Could not search the SAP customers: ' + explain(e).message) }
  })

  // The name the document gives for its sender: the supplier on an invoice (Documents.supplierName), the customer on
  // a purchase order or payment advice (the senderName field: it is not copied to a column, see header-map.js).
  const senderOf = async (ID, doc) => {
    if (partyKind(doc.docType) === 'supplier') return doc.supplierName
    const f = await db.run(SELECT.one.from(Fields).columns('value').where({ document_ID: ID, lineNo: 0, name: 'senderName' }))
    return f?.value || null
  }

  // What the review screen shows under "SAP supplier": the match, how it was found, and suggestions when none.
  srv.on('supplierMatch', Documents, async req => {
    const ID = idOf(req)
    const doc = await db.run(SELECT.one.from(Docs).columns('docType', 'supplierName', 'sapSupplier', 'sapSupplierName').where({ ID }))
    if (!doc) return req.error(404, 'Document not found')
    const kind = partyKind(doc.docType)
    const answer = (how, extra = {}) => ({ supplier: null, name: null, how, message: null, hits: [], ...extra })
    if (doc.sapSupplier) return answer('picked', { supplier: doc.sapSupplier, name: doc.sapSupplierName })
    const sender = await senderOf(ID, doc)
    if (!sender) return answer('none', { message: `The document has no ${kind} name. Search for the ${kind}.` })
    const why = supplierUnavailable()
    if (why) return answer('unavailable', { message: why })
    try {
      if (s4config.mode() === 'mock') {
        const hits = mockSearch(sender, kind)
        const same = hits.filter(h => lookup.coreName(h.name) === lookup.coreName(sender))
        return same.length === 1 ? answer('same-name', { supplier: same[0].supplier, name: same[0].name }) : answer('none', { hits: hits.slice(0, 5) })
      }
      const cfg = s4config.settings(pickTarget())
      const found = await lookup.findParties(cfg, kind, sender)
      if (found.length === 1) return answer(found[0].how || 'exact', { supplier: found[0].supplier, name: found[0].name })
      const hits = found.length > 1 ? found : await lookup.searchParties(cfg, kind, sender, { top: 5 })
      return answer(found.length > 1 ? 'ambiguous' : 'none', { hits: hits.map(h => ({ supplier: h.supplier, name: h.name, blocked: !!h.blocked, score: h.score ?? 1 })) })
    } catch (e) {
      return answer('unavailable', { message: `Could not ask SAP for the ${kind}: ` + explain(e).message })
    }
  })

  /**
   * Is this SAP supplier / customer one a document may be given? Its name comes from SAP, not from the caller.
   * { name } or { code, message } (400 unknown, 409 blocked, 424 SAP not reachable or not set up).
   * nameIfMock: the name to keep in demo mode, where SAP cannot be asked.
   */
  const checkParty = async (kind, supplier, nameIfMock) => {
    const why = supplierUnavailable()
    if (why) return { code: 424, message: why }
    if (s4config.mode() === 'mock') return { name: String(nameIfMock || '').slice(0, 80) }
    let party
    try { party = await lookup.getParty(s4config.settings(pickTarget()), kind, supplier) } catch (e) {
      return { code: 424, message: `Could not check the ${kind} in SAP: ` + explain(e).message }
    }
    if (!party) return { code: 400, message: `SAP has no ${kind} ${supplier}.` }
    if (party.blocked) return { code: 409, message: `SAP ${kind} ${supplier} (${party.name}) is blocked.` }
    return { name: party.name }
  }

  /** Stores the pick on the document (submit uses it) and remembers it for the name on the document. */
  const storeParty = async (ID, doc, kind, supplier, name, user) => {
    await db.run(UPDATE(Docs, ID).with({ sapSupplier: supplier, sapSupplierName: name }))
    const sender = await senderOf(ID, doc)
    if (sender) {
      await lookup.rememberAlias(pickTarget(), sender, supplier, name, user.id, kind)
        .catch(e => log.warn(`${kind} alias not saved: ` + e.message))
    }
  }

  // A person picks the SAP supplier. Stored on the document (submit uses it), remembered for the name on the
  // invoice (the next invoice with that name matches by itself), and the document is checked again.
  // Applying a suggestion of the checking agent goes through checkParty and storeParty as well (handlers/agent.js).
  srv.on('setSupplier', Documents, async req => {
    const ID = idOf(req)
    const supplier = String(req.data.supplier || '').trim()
    const doc = await db.run(SELECT.one.from(Docs).columns('status', 'submittedRef', 'supplierName', 'docType').where({ ID }))
    if (!doc) return req.error(404, 'Document not found')
    const kind = partyKind(doc.docType)
    if (!supplier) return req.error(400, `Choose a ${kind}.`)
    if (doc.status === 'Submitted' || doc.submittedRef) return req.error(409, `Already submitted, the ${kind} cannot be changed.`)

    const ok = await checkParty(kind, supplier, req.data.name)
    if (ok.code) return req.error(ok.code, ok.message)
    await storeParty(ID, doc, kind, supplier, ok.name, req.user)
    await ctx.logHistory(ID, `SAP ${kind} set to ${ok.name} (${supplier})`, req.user)
    if (isPostable(doc.docType)) {
      try { await ctx.runValidation(ID, pickTarget()) } catch (e) { log.warn(`document ${ID}: validation after supplier change failed: ${e.message}`) }
    }
    return ctx.reload(ID)
  })

  return { checkParty, storeParty }
}
