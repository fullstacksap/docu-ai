'use strict'
/**
 * Validation: is this document what SAP would accept? The check itself is srv/lib/validation.js (demo rules in mock
 * mode, the real SAP lookups otherwise). Here it is only run on the SAVED fields, the answer is stored on the
 * document, and the owner is told when it turns invalid.
 */
const cds = require('@sap/cds')
const { check: checkDocument } = require('../lib/validation')
const { TARGET_NAMES, isPostable, pickTarget, idOf } = require('./shared')

module.exports = (srv, ctx) => {
  const { db, log } = ctx
  const { Documents } = srv.entities
  const { Documents: Docs, ExtractedFields: Fields } = cds.entities('docx')

  // postable: false = not an invoice, so there is no result to store: the document stays "not validated"
  const validationRecord = (result, target) => result.postable === false
    ? { validationStatus: null, validationTarget: target, validationIssues: null, payloadHash: null, validatedAt: null }
    : {
        validationStatus: result.valid ? 'Valid' : 'Invalid',
        validationTarget: target,
        validationIssues: JSON.stringify(result.issues),
        payloadHash: result.payloadHash,
        validatedAt: new Date().toISOString()
      }

  const runValidation = async (ID, target) => {
    const doc = await db.run(SELECT.one.from(Docs).columns('docType', 'validationStatus', 'sapSupplier').where({ ID }))
    const fields = await db.run(SELECT.from(Fields).where({ document_ID: ID }))
    const result = await checkDocument(doc?.docType, fields, { target, party: doc?.sapSupplier || undefined })
    await db.run(UPDATE(Docs, ID).with(validationRecord(result, target)))
    // One notification when it turns invalid, not one per re-run. Field LABELS only, never values.
    if (!result.valid && doc?.validationStatus !== 'Invalid') {
      const label = Object.fromEntries(fields.filter(f => !f.lineNo).map(f => [f.name, f.label || f.name]))
      const names = [...new Set(result.issues.filter(i => i.severity === 'error').map(i => (i.field ? label[i.field] || i.field : 'document')))]
      await ctx.notify(ID, 'ValidationFailed', `${names.length} problem${names.length > 1 ? 's' : ''} (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''})`)
    }
    return result
  }

  srv.on('validate', Documents, async req => {
    const ID = idOf(req)
    const doc = await db.run(SELECT.one.from(Docs).columns('status', 'docType', 'validationTarget').where({ ID }))
    if (!doc) return req.error(404, 'Document not found')
    if (doc.status === 'Submitted') return req.error(409, 'Already submitted, it cannot be validated again')
    if (!isPostable(doc.docType)) return req.error(409, 'This document type is extract and review only. Invoices, purchase orders and payment advices can be validated.')
    if (['Uploaded', 'Extracting', 'Duplicate', 'Failed', 'Needs type'].includes(doc.status)) {
      return req.error(409, doc.status === 'Needs type'
        ? 'Choose the document type first. This document has not been extracted yet.'
        : `Nothing to validate in status ${doc.status}`)
    }
    const target = pickTarget(req.data.target, doc.validationTarget)
    let result
    try { result = await runValidation(ID, target) } catch (e) { return req.error(424, 'Could not check this document against SAP: ' + e.message) }
    const errors = result.issues.filter(i => i.severity === 'error').length
    log.info(`document ${ID}: validated by ${req.user.id} against ${target}: ${result.valid ? 'valid' : errors + ' error(s)'}`)
    await ctx.logHistory(ID, `Validated for ${TARGET_NAMES[target] || target}: ` + (result.valid ? 'passed' : `${errors} problem${errors === 1 ? '' : 's'}`), req.user)
    return { status: result.valid ? 'VALID' : 'INVALID', errors: result.issues, payloadHash: result.payloadHash }
  })

  return { runValidation, validationRecord }
}
