'use strict'
/**
 * Validation: is this document what SAP would accept? The check itself is srv/lib/validation.js (demo rules in mock
 * mode, the real SAP lookups otherwise). Here it is only run on the SAVED fields, the answer is stored on the
 * document, and the owner is told when it turns invalid.
 */
const cds = require('@sap/cds')
const { check: checkDocument } = require('../lib/validation')
const { coreName } = require('../lib/s4-lookup')
const agent = require('../lib/agent')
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

  /**
   * Other invoices in Docu AI with this supplier and invoice number (duplicate-local). A copy of the same file is
   * already status Duplicate and is left out. Same supplier = the same SAP supplier when both documents have one,
   * else the same name apart from case, punctuation and legal suffixes.
   */
  const localDuplicatesOf = ID => async ({ number, supplier, name }) => {
    const rows = await db.run(SELECT.from(Fields).columns('document_ID').where({ lineNo: 0, name: 'documentNumber', value: number }))
    const ids = [...new Set(rows.map(r => r.document_ID))].filter(id => id !== ID)
    if (!ids.length) return []
    const docs = await db.run(SELECT.from(Docs).columns('ID', 'fileName', 'status', 'docType', 'sapSupplier', 'supplierName', 'createdAt')
      .where({ ID: { in: ids } }).orderBy('createdAt'))
    return docs
      .filter(d => d.status !== 'Duplicate' && (d.docType || 'invoice') === 'invoice')
      .filter(d => supplier && d.sapSupplier ? d.sapSupplier === supplier : !!coreName(name) && coreName(d.supplierName) === coreName(name))
      .map(d => ({ fileName: d.fileName, status: d.status }))
  }

  const runValidation = async (ID, target) => {
    const doc = await db.run(SELECT.one.from(Docs).columns('docType', 'validationStatus', 'sapSupplier').where({ ID }))
    const fields = await db.run(SELECT.from(Fields).where({ document_ID: ID }))
    const result = await checkDocument(doc?.docType, fields, { target, party: doc?.sapSupplier || undefined, documentId: ID, localDuplicates: localDuplicatesOf(ID) })
    await db.run(UPDATE(Docs, ID).with(validationRecord(result, target)))
    // One notification when it turns invalid, not one per re-run. Field LABELS only, never values.
    if (!result.valid && doc?.validationStatus !== 'Invalid') {
      const label = Object.fromEntries(fields.filter(f => !f.lineNo).map(f => [f.name, f.label || f.name]))
      const names = [...new Set(result.issues.filter(i => i.severity === 'error').map(i => (i.field ? label[i.field] || i.field : 'document')))]
      await ctx.notify(ID, 'ValidationFailed', `${names.length} problem${names.length > 1 ? 's' : ''} (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''})`)
    }
    // the AI check looks at what this check found (srv/lib/agent.js): in the background, and only when it is needed,
    // switched on and AGENT_AUTO is not false. It never changes the result above.
    await agent.start(ID, { result, target, auto: true })
    return result
  }

  /**
   * What validate and checkDocument share: the guards, the check, the log and the history line.
   * Returns { result, target }, or nothing after req.error (the caller then returns nothing as well).
   */
  const checkAndRecord = async (req, ID) => {
    const doc = await db.run(SELECT.one.from(Docs).columns('status', 'docType', 'validationTarget').where({ ID }))
    if (!doc) return void req.error(404, 'Document not found')
    if (doc.status === 'Submitted') return void req.error(409, 'Already submitted, it cannot be validated again')
    if (!isPostable(doc.docType)) return void req.error(409, 'This document type is extract and review only. Invoices, purchase orders and payment advices can be validated.')
    if (['Uploaded', 'Extracting', 'Duplicate', 'Failed', 'Needs type'].includes(doc.status)) {
      return void req.error(409, doc.status === 'Needs type'
        ? 'Choose the document type first. This document has not been extracted yet.'
        : `Nothing to validate in status ${doc.status}`)
    }
    const target = pickTarget(req.data.target, doc.validationTarget)
    let result
    try { result = await runValidation(ID, target) } catch (e) { return void req.error(424, 'Could not check this document against SAP: ' + e.message) }
    const errors = result.issues.filter(i => i.severity === 'error').length
    log.info(`document ${ID}: validated by ${req.user.id} against ${target}: ${result.valid ? 'valid' : errors + ' error(s)'}`)
    await ctx.logHistory(ID, `Validated for ${TARGET_NAMES[target] || target}: ` + (result.valid ? 'passed' : `${errors} problem${errors === 1 ? '' : 's'}`), req.user)
    return { result, target }
  }

  srv.on('validate', Documents, async req => {
    const done = await checkAndRecord(req, idOf(req))
    if (!done) return
    const { result } = done
    return { status: result.valid ? 'VALID' : 'INVALID', errors: result.issues, payloadHash: result.payloadHash }
  })

  return { runValidation, validationRecord, checkAndRecord }
}
