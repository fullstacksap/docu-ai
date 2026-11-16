'use strict'
/**
 * Submit: send a checked document to SAP (srv/lib/s4.js) as a supplier invoice, a sales order or an incoming payment.
 * The fields are checked again first, and exactly the payload that was checked is sent.
 */
const cds = require('@sap/cds')
const s4 = require('../lib/s4')
const { check: checkDocument } = require('../lib/validation')
const { INVOICE } = require('../lib/validate')
const { explain, clip, errorText } = require('../lib/errors')
const { REQUIRED_FOR_SUBMIT, SAP_OBJECT, TARGET_NAMES, isPostable, pickTarget, idOf } = require('./shared')

module.exports = (srv, ctx) => {
  const { db, log } = ctx
  const { Documents } = srv.entities
  const { Documents: Docs, ExtractedFields: Fields } = cds.entities('docx')

  // SAP errors are answered with 424 (failed dependency), not 502/503: in production CAP replaces the text of every
  // 5xx error with a bare "Bad Gateway", and the person needs SAP's own reason ("posting period closed", ...).
  srv.on('submit', Documents, async req => {
    const ID = idOf(req)
    const doc = await db.run(SELECT.one.from(Docs).where({ ID }))
    if (!doc) return req.error(404, 'Document not found')
    if (doc.submittedRef) return ctx.reload(ID) // idempotent: already posted
    if (!['Extracted', 'Reviewed'].includes(doc.status)) {
      return req.error(409, `Cannot submit a document in status ${doc.status}`)
    }

    if (!isPostable(doc.docType)) return req.error(422, 'This document type is extract and review only. Invoices, purchase orders and payment advices can be submitted to SAP.')

    const fields = await db.run(SELECT.from(Fields).where({ document_ID: ID }))
    const header = {}
    const items = {}
    for (const f of fields) {
      if (f.lineNo === 0) header[f.name] = f.value
      else (items[f.lineNo] ||= {})[f.name] = f.value
    }

    const missing = (REQUIRED_FOR_SUBMIT[doc.docType] || REQUIRED_FOR_SUBMIT.invoice).filter(n => !header[n])
    if (missing.length) return req.error(422, `Fill in these fields before submitting: ${missing.join(', ')}`)

    // Check again on what is saved right now (the stored result may be older than the last edit), refuse errors,
    // and send exactly the payload that was just checked: the one whose hash is stored on the document.
    const target = pickTarget(req.data.target, doc.validationTarget)
    let check
    try { check = await checkDocument(doc.docType, fields, { target, party: doc.sapSupplier || undefined, documentId: ID }) } catch (e) { return req.error(424, 'Could not check this document against SAP: ' + e.message) }
    if (!check.valid) {
      const problems = check.issues.filter(i => i.severity === 'error')
      return req.error(422, `Cannot submit: SAP would reject this document (${problems.length} problem${problems.length > 1 ? 's' : ''}). ` +
        problems.slice(0, 3).map(i => i.message).join(' '))
    }

    try {
      // the SAP supplier / customer picked on the review screen (sapSupplier) wins over matching by name
      const { reference } = await s4.submit(JSON.parse(check.payload), ID, {
        target,
        docType: doc.docType || INVOICE,
        supplier: doc.sapSupplier || undefined,
        // payment advice: the payment is posted first, then cleared. Its number is saved in a transaction of its own
        // (cds.spawn, like the error text below), so a failed clearing, which rolls this request back, keeps it and
        // a retry never posts the payment twice. Not awaited: on SQLite the second transaction waits for this one.
        paymentRef: doc.sapPaymentRef || undefined,
        onPosted: ref => {
          cds.spawn({ user: cds.User.privileged }, async () => {
            await db.run(UPDATE(Docs, ID).with({ sapPaymentRef: ref }))
            await ctx.logHistory(ID, `Payment posted in ${TARGET_NAMES[target] || target}: ${ref}`, req.user)
          })
        }
      })
      await ctx.setStatus(ID, 'Submitted', { submittedRef: reference, submittedAt: new Date().toISOString(), errorText: null, ...ctx.validationRecord(check, target) })
      await ctx.logHistory(ID, `Submitted to ${TARGET_NAMES[target] || target} as ${SAP_OBJECT[doc.docType] || 'document'}: ${reference}`, req.user)
    } catch (e) {
      log.error(`document ${ID}: submit failed`, e)
      const why = explain(e)   // SAP's own reason when it gave one (s4-client.js), else a plain sentence
      // req.error below rolls back this request's transaction, so the error text and the notification
      // are written separately (the same way the extraction runs: cds.spawn = its own transaction)
      cds.spawn({ user: cds.User.privileged }, async () => {
        await db.run(UPDATE(Docs, ID).with({ errorText: errorText(why) }))
        await ctx.notify(ID, 'SubmitFailed', why.message)
        await ctx.logHistory(ID, 'Submit failed: ' + clip(why.message, 300), req.user)
      })
      return req.error(424, why.message)
    }
    return ctx.reload(ID)
  })
}
