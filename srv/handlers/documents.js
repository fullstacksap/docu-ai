'use strict'
/**
 * Documents and their fields as the screens change them: create (which files and types are accepted), replacing
 * the file, delete (what may never be deleted), the lists (no duplicates), and a person's corrections to a field.
 * The supplier name and PO number are copied from the fields to the document here (syncHeader).
 */
const cds = require('@sap/cds')
const dox = require('../lib/dox')
const lookup = require('../lib/s4-lookup')
const headerMap = require('../lib/header-map')
const { TYPES: SUPPORTED_TYPES } = require('../lib/classify-step')
const { partyKind, pickTarget, idOf } = require('./shared')

module.exports = (srv, ctx) => {
  const { db, log } = ctx
  const { Documents, ExtractedFields } = srv.entities
  const { Documents: Docs, ExtractedFields: Fields, Notification: Notif, DocumentHistory: Hist } = cds.entities('docx')

  // ---- supplier and PO number on the document ------------------------------------------------
  // Copied from the header fields (never typed by hand) so the Documents search and Ask AI can filter on a
  // real column instead of reading every field row. Called after extraction and after a value is corrected.
  const syncHeader = async ID => {
    const doc = await db.run(SELECT.one.from(Docs).columns('docType').where({ ID }))
    const rows = await db.run(SELECT.from(Fields).columns('name', 'value').where({
      document_ID: ID, lineNo: 0, name: { in: headerMap.copiedNames() } }))
    await db.run(UPDATE(Docs, ID).with(headerMap.headerColumns(doc?.docType, rows)))
  }
  // Documents that existed before these columns: fill them once at start (does nothing when all are filled).
  const backfillHeader = async () => {
    const todo = await db.run(SELECT.from(Docs).columns('ID').where({ supplierName: null, purchaseOrderNumber: null }))
    for (const { ID } of todo) await syncHeader(ID)
    if (todo.length) log.info(`filled supplier and PO number on ${todo.length} existing documents`)
  }
  backfillHeader().catch(e => log.warn('supplier/PO backfill failed: ' + e.message))

  // ---- lists never show duplicates -----------------------------------------------------------
  // A Duplicate row only exists for the few seconds the Extract dialog needs (it reads it by key, which still
  // works), so every LIST read (Home, Documents, folder counts, $count, Ask AI) leaves them out.
  srv.before('READ', Documents, req => {
    if (req.params?.length) return // one document by key, or its content
    const sel = req.query?.SELECT
    if (!sel) return
    const status = { ref: ['status'] }
    const notDuplicate = [{ xpr: [status, 'is', 'null', 'or', status, '<>', { val: 'Duplicate' }] }]
    sel.where = sel.where?.length ? [{ xpr: sel.where }, 'and', ...notDuplicate] : notDuplicate
  })

  // Fields are created by the extraction only. The UI may change a value, never add or remove a field.
  // (A handler, because @restrict is not enforced with the dummy auth used in development.)
  srv.before(['CREATE', 'DELETE'], ExtractedFields, req => req.reject(405, 'Fields can only be edited, not created or deleted'))

  // ---- replacing the file of a document ------------------------------------------------------
  // PUT Documents(ID)/content fires the after-UPDATE hook below, which re-runs extraction. Reads and edits are shared,
  // so this must stay with the creator (or an admin), and never touch a document that was sent or is being extracted.
  // ---- new documents ---------------------------------------------------------------------------
  // Only files Document AI can read are accepted (PDF and images; dox.fileTypes()). A type chosen on the upload
  // screen is kept and never reclassified (typeChosen); "Auto" (no type) lets the classifier decide.
  const MIME_BY_EXT = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', tif: 'image/tiff', tiff: 'image/tiff' }
  srv.before('CREATE', Documents, async req => {
    const d = req.data
    // browsers sometimes send no type (or a generic one) for a file: the extension decides then
    const ext = String(d.fileName || '').split('.').pop().toLowerCase()
    if (!d.mimeType || d.mimeType === 'application/octet-stream') d.mimeType = MIME_BY_EXT[ext] || d.mimeType
    const { types } = await dox.fileTypes()
    if (!types.includes(String(d.mimeType || '').toLowerCase())) {
      return req.reject(415, `${d.fileName || 'This file'} cannot be read by Document AI. Send a PDF or an image (${types.map(t => t.split('/')[1].toUpperCase()).join(', ')}).`)
    }
    if (d.docType != null && d.docType !== '') {
      if (!SUPPORTED_TYPES.includes(d.docType)) return req.reject(400, `Unknown document type. Use one of: ${SUPPORTED_TYPES.join(', ')}`)
      d.typeChosen = true
    } else {
      delete d.docType
      d.typeChosen = false
    }
  })

  srv.before('UPDATE', Documents, async req => {
    if (!('content' in req.data)) return
    const doc = await db.run(SELECT.one.from(Docs).columns('status', 'submittedRef', 'createdBy').where({ ID: idOf(req) }))
    if (!doc) return // not there: the framework answers 404
    if (doc.status === 'Submitted' || doc.submittedRef || doc.status === 'Extracting') {
      return req.reject(409, 'The file of a submitted or extracting document cannot be replaced.')
    }
    if (req.user.id !== doc.createdBy && !req.user.is('admin')) {
      return req.reject(403, 'Only the person who uploaded this document can replace its file.')
    }
  })

  // ---- deleting a document -------------------------------------------------------------------
  // The fields go with it (composition: the database removes them, so the handler above is not involved).
  // Every user may delete (@restrict in review-service.cds). What may be deleted is decided here, for everyone:
  //  - Submitted: it is the trace of what was sent to SAP, so it stays.
  //  - Extracting: the result would arrive for a document that no longer exists. A lost job is turned into
  //    Failed by recoverStuck() above, and a Failed document can be deleted.
  // Everything else (Uploaded, Needs type, Extracted, Reviewed, Duplicate, Failed) can go. There is no recycle bin.
  srv.before('DELETE', Documents, async req => {
    const ID = idOf(req)
    const doc = await db.run(SELECT.one.from(Docs).columns('status', 'submittedRef', 'sapPaymentRef').where({ ID }))
    if (!doc) return // not there: the framework answers 404
    if (doc.status === 'Submitted' || doc.submittedRef) return req.reject(409, 'A submitted document cannot be deleted: it was already sent to SAP.')
    if (doc.sapPaymentRef) return req.reject(409, `This payment advice cannot be deleted: SAP already has its payment ${doc.sapPaymentRef}. Submit it again to finish the clearing.`)
    if (doc.status === 'Extracting') return req.reject(409, 'Extraction is still running. Delete the document when it has finished.')
  })

  // Notifications only keep the document id (no association), so they are removed here; otherwise the bell
  // would point at a document that is gone.
  srv.after('DELETE', Documents, async (_, req) => {
    const ID = idOf(req)
    await db.run(DELETE.from(Notif).where({ documentID: ID }))
    await db.run(DELETE.from(Hist).where({ documentID: ID }))
    log.info(`document ${ID}: deleted by ${req.user.id}`)
  })

  // The field as it was before the save, so the history can say what changed.
  const fieldBefore = new WeakMap()
  srv.before('UPDATE', ExtractedFields, async req => {
    const ID = req.data.ID || idOf(req)
    const old = await db.run(SELECT.one.from(Fields).columns('document_ID', 'name', 'label', 'value', 'reviewed', 'lineNo').where({ ID }))
    if (old) fieldBefore.set(req, old)
  })

  /**
   * After a field's value was saved: the History line (unless the caller writes its own), the corrected supplier
   * spelling remembered, the copy on the document, and an Extracted document counts as Reviewed.
   * old / f: the row before and after (document_ID, name, label, lineNo, value, reviewed).
   * Used by a person's save below and by applying a suggestion of the checking agent (handlers/agent.js).
   */
  const fieldSaved = async (old, f, user, { history = true } = {}) => {
    if (old) {
      const label = old.label || old.name
      const changed = (f.value ?? '') !== (old.value ?? '')
      if (history && changed) await ctx.logHistory(f.document_ID, `Changed ${label}: ${old.value || '(empty)'} → ${f.value || '(empty)'}`, user)
      else if (history && !!f.reviewed !== !!old.reviewed) await ctx.logHistory(f.document_ID, `${f.reviewed ? 'Confirmed' : 'Unconfirmed'} ${label}`, user)

      // the supplier name was corrected after the SAP supplier was picked: remember the corrected spelling too
      if (changed && !f.lineNo && f.name === 'senderName' && f.value) {
        const d = await db.run(SELECT.one.from(Docs).columns('sapSupplier', 'sapSupplierName', 'docType').where({ ID: f.document_ID }))
        if (d?.sapSupplier) {
          await lookup.rememberAlias(pickTarget(), f.value, d.sapSupplier, d.sapSupplierName, user.id, partyKind(d.docType))
            .catch(e => log.warn('supplier alias not saved: ' + e.message))
        }
      }
    }

    if (!f.lineNo && headerMap.copiedNames().includes(f.name)) await syncHeader(f.document_ID)
    const cur = await db.run(SELECT.one.from(Docs).columns('status').where({ ID: f.document_ID }))
    if (cur?.status === 'Extracted') await ctx.setStatus(f.document_ID, 'Reviewed')
  }

  // A person saved a corrected value on an extracted document -> count it as reviewed.
  srv.after('UPDATE', ExtractedFields, async (_, req) => {
    const ID = req.data.ID || idOf(req)
    const f = await db.run(SELECT.one.from(Fields).columns('document_ID', 'name', 'lineNo', 'value', 'reviewed').where({ ID }))
    if (!f) return
    await fieldSaved(fieldBefore.get(req), f, req.user)
  })

  return { syncHeader, fieldSaved }
}
