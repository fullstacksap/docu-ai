'use strict'
/**
 * The extraction pipeline: read the file -> hash -> duplicate check -> classify -> schema -> DOX -> store the fields
 * -> validate. Started by the upload (PUT content), the Extract button and setType; lost runs are picked up again by
 * the recovery. Also the local copy of the DOX schemas (seed at start, syncSchemas for admins).
 */
const cds = require('@sap/cds')
const crypto = require('crypto')
const dox = require('../lib/dox')
const { recoverStuck } = require('../lib/recovery')
const { classifyDocument, TYPES: SUPPORTED_TYPES } = require('../lib/classify-step')
const { resolveSchemaFromTable } = require('../lib/resolve-schema')
const { seedSchemas, syncSchemas } = require('../lib/schemas')
const { explain, errorText } = require('../lib/errors')
const { partyKind, pickTarget, idOf, asBuffer } = require('./shared')

module.exports = (srv, ctx) => {
  const { db, log } = ctx
  const { Documents } = srv.entities
  const { Documents: Docs, ExtractedFields: Fields, Notification: Notif, DocumentHistory: Hist } = cds.entities('docx')

  // The local copy of the DOX schemas: the three SAP ones are loaded at every start (rows matched on name + version).
  seedSchemas(db, cds.entities('docx').Schemas).catch(e => log.warn('schema seed failed: ' + e.message))

  // ---- duplicate files -------------------------------------------------------------------------
  const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex')

  // Shared documents: the original may belong to anyone (db.run bypasses @restrict). Only an EARLIER document
  // can be the original, and the uploader's own copy wins over someone else's. Failed originals count too.
  const findOriginal = async (ID, row, fileHash) => {
    const earlier = { fileHash, ID: { '!=': ID }, status: { 'not in': ['Duplicate'] }, createdAt: { '<': row.createdAt } }
    const first = where => db.run(SELECT.one.from(Docs).columns('ID', 'fileName').where(where).orderBy('createdAt'))
    return (await first({ ...earlier, createdBy: row.createdBy })) || (await first(earlier))
  }

  // fileHash is stored together with the Duplicate status: the UI relies on fileHash being there when it sees Duplicate.
  const markDuplicate = async (ID, original, fileHash, fileSize) => {
    await db.run(UPDATE(Docs, ID).with({ fileHash, fileSize }))
    await ctx.setStatus(ID, 'Duplicate', { errorText: `Same file as "${original.fileName}" (${original.ID})`, duplicateOf: original.ID })
  }

  // Runs inside the upload request (PUT content), before it answers. The Extract dialog then knows on its first
  // check that the file is a duplicate, asks "open existing / cancel" and deletes the new row. Returns true when it was one.
  const checkDuplicateOnUpload = async ID => {
    const row = await db.run(SELECT.one.from(Docs).columns('content', 'createdBy', 'createdAt').where({ ID }))
    const buffer = await asBuffer(row?.content)
    if (!buffer?.length) return false
    const fileHash = sha256(buffer)
    const original = await findOriginal(ID, row, fileHash)
    if (!original) return false
    await markDuplicate(ID, original, fileHash, buffer.length)
    log.info(`document ${ID}: same file as ${original.ID}, not extracted`)
    return true
  }

  // A duplicate row normally lives a few seconds (the dialog deletes it). One left behind (tab closed while the
  // dialog was open, delete failed) is removed after 10 minutes so it never shows up in the lists.
  const purgeDuplicates = async () => {
    const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const stale = await db.run(SELECT.from(Docs).columns('ID').where({ status: 'Duplicate', createdAt: { '<': cutoff } }))
    if (!stale.length) return
    const ids = stale.map(d => d.ID)
    await db.run(DELETE.from(Notif).where({ documentID: { in: ids } }))
    await db.run(DELETE.from(Hist).where({ documentID: { in: ids } }))
    await db.run(DELETE.from(Docs).where({ ID: { in: ids } }))
    log.info(`removed ${ids.length} leftover duplicate document(s)`)
  }
  const cleanDuplicates = () => purgeDuplicates().catch(e => log.warn('duplicate cleanup failed: ' + e.message))
  cleanDuplicates()
  setInterval(cleanDuplicates, 10 * 60 * 1000).unref()

  /**
   * The extraction pipeline: read file -> hash -> duplicate check -> classify -> resolveSchema -> DOX -> store fields.
   * Called after a document is first saved, by the "Extract" button and by setType.
   * opts.docType (from setType) is never reclassified; a document that already has a doxJobId keeps its docType.
   * With CLASSIFY_ENABLED=false (it is on by default) the classifier is skipped and the document keeps its docType (invoice by default).
   * Below 0.8 confidence, or with no text layer, the document becomes "Needs type" and DOX is not called.
   */
  const runExtraction = async (ID, opts = {}) => {
    try {
      await ctx.setStatus(ID, 'Extracting', { errorText: null })

      const row = await db.run(SELECT.one.from(Docs).columns('fileName', 'mimeType', 'docType', 'typeChosen', 'schemaName', 'schemaVersion', 'doxJobId', 'content', 'createdBy', 'createdAt').where({ ID }))
      const buffer = await asBuffer(row?.content)
      if (!buffer?.length) throw new Error('No file content found. Upload a PDF first.')

      // 1. hash check (a duplicate never reaches the classifier or DOX). Uploads are already checked in the
      //    PUT request (checkDuplicateOnUpload); this catches the other ways in (Extract button, recovery, inbox).
      const fileHash = sha256(buffer)
      await db.run(UPDATE(Docs, ID).with({ fileHash, fileSize: buffer.length }))
      const original = await findOriginal(ID, row, fileHash)
      if (original) return markDuplicate(ID, original, fileHash, buffer.length)

      // 2. classify (skipped while CLASSIFY_ENABLED is off)
      // a type picked by a person (on upload or with setType) is used as it is; the classifier only decides the rest
      let docType = opts.docType || (row.doxJobId || row.typeChosen ? row.docType : null)
      let classification = {}
      if (!docType) {
        const c = await classifyDocument(buffer)
        if (c.ran) {
          classification = { suggestedType: c.suggestedType, classifyConfidence: c.classifyConfidence, classifyMethod: c.classifyMethod }
          if (c.needsType) {
            log.info(`document ${ID}: needs type (${c.suggestedType || 'unknown'}, ${c.classifyConfidence}, ${c.classifyMethod}${c.reason ? ', ' + c.reason : ''})`)
            return ctx.setStatus(ID, 'Needs type', { errorText: null, ...classification }) // bypasses DOX
          }
          docType = c.docType
        } else {
          docType = row.docType || 'invoice' // classifier off: legacy behaviour
        }
      }

      // 3. resolve the schema; saved before DOX so syncHeader and the labels see the right type
            const SchemaTable = cds.entities('docx').Schemas
      const schema = await resolveSchemaFromTable(docType, type =>
        db.run(SELECT.from(SchemaTable).columns('name', 'version', 'documentType').where({ isSAP: true, active: true, documentType: type })))
              await db.run(UPDATE(Docs, ID).with({
        docType, ...classification,
        schemaName: schema.schemaName,
        ...(schema.schemaVersion ? { schemaVersion: schema.schemaVersion } : {})
      }))
      
      // 4. DOX
      const job = await dox.extract(buffer, { ...row, docType, schemaName: schema.schemaName, schemaVersion: schema.schemaVersion })
      const rows = dox.toFieldRows(job, docType).map(r => ({ ...r, document_ID: ID }))

      await db.run(DELETE.from(Fields).where({ document_ID: ID }))
      if (rows.length) await db.run(INSERT.into(Fields).entries(rows))
      await ctx.syncHeader(ID)
      await ctx.setStatus(ID, 'Extracted', {
        errorText: null,
        duplicateOf: null,
        extractAttempts: 0,
        doxJobId: job.id,
        schemaName: job.schemaName,
        schemaVersion: job.schemaVersion,
        pageCount: job.pageCount
      })
      log.info(`document ${ID}: extracted ${rows.length} fields as ${docType} (${dox.mode()} mode)`)
      try {
        const v = await ctx.runValidation(ID, pickTarget())
        log.info(`document ${ID}: validated against ${pickTarget()}: ${v.valid ? 'valid' : v.issues.filter(i => i.severity === 'error').length + ' error(s)'}`)
      } catch (e) {
        log.warn(`document ${ID}: automatic validation failed: ${e.message}`)
      }
    } catch (e) {
      log.error(`document ${ID}: extraction failed`, e)
      const why = explain(e)   // plain message for people, technical detail kept on the document
      await ctx.setStatus(ID, 'Failed', { errorText: errorText(why) }, why.message)
    }
  }
  srv.runExtraction = runExtraction // reused later by the inbox entry point

  // Extraction runs in the background (cds.spawn below). When the app restarts in the middle of one, the document
  // would stay "Extracting" forever, so every minute lost work is found again and re-run (srv/lib/recovery.js).
  const recover = () => recoverStuck({ db, Docs, run: runExtraction, fail: (ID, text) => ctx.setStatus(ID, 'Failed', { errorText: text }), log })
    .catch(e => log.warn('extraction recovery failed: ' + e.message))
  recover()
  setInterval(recover, 60 * 1000).unref()

  // ---- events ------------------------------------------------------------------------------
  // The UI uploads in two calls: POST Documents (metadata), then PUT Documents(ID)/content (the file).
  // Extraction starts after the file is stored, never after the first call (there is no file yet).
  // If the app restarts before it finishes, recoverStuck() (above) finds the document again and re-runs it.
  // The duplicate check runs first, in this request, so the upload only answers once it is known; a duplicate
  // is never extracted. A failed check is not fatal: runExtraction checks again.
  srv.after('UPDATE', Documents, async (_, req) => {
    if (!('content' in req.data)) return
    const ID = req.data.ID || idOf(req)
    let duplicate = false
    try { duplicate = await checkDuplicateOnUpload(ID) } catch (e) { log.warn(`document ${ID}: duplicate check on upload failed: ${e.message}`) }
    if (duplicate) return
    await ctx.logHistory(ID, 'Uploaded', req.user)
    cds.spawn({ user: cds.User.privileged }, () => runExtraction(ID))
  })

  // ---- actions -----------------------------------------------------------------------------
  srv.on('extract', Documents, async req => {
    const ID = idOf(req)
    const cur = await db.run(SELECT.one.from(Docs).columns('status').where({ ID }))
    if (!cur) return req.error(404, 'Document not found')
    if (cur.status === 'Submitted') return req.error(409, 'Already submitted, it cannot be extracted again')
    if (cur.status === 'Extracting') return req.error(409, 'Extraction is already running')
    await runExtraction(ID)
    return ctx.reload(ID)
  })

  // Sets or overrides the document type, throws away the old fields and extracts again.
  // The UI must ask the user to confirm first: this uses one DOX attempt.
  srv.on('setType', Documents, async req => {
    const ID = idOf(req)
    const { docType } = req.data
    if (!SUPPORTED_TYPES.includes(docType)) return req.error(400, `Unknown document type. Use one of: ${SUPPORTED_TYPES.join(', ')}`)
    const cur = await db.run(SELECT.one.from(Docs).columns('status', 'submittedRef', 'sapPaymentRef', 'docType').where({ ID }))
    if (!cur) return req.error(404, 'Document not found')
    if (cur.status === 'Submitted' || cur.submittedRef) return req.error(409, 'Already submitted, the type cannot be changed')
    if (cur.sapPaymentRef) return req.error(409, `SAP already has the payment ${cur.sapPaymentRef} of this payment advice, so the type cannot be changed.`)
    if (cur.status === 'Extracting') return req.error(409, 'Extraction is already running')
    if (cur.status === 'Duplicate') return req.error(409, 'This file was already uploaded. Open the original and set the type there.')
    await db.run(DELETE.from(Fields).where({ document_ID: ID }))
    await db.run(UPDATE(Docs, ID).with({
      supplierName: null, purchaseOrderNumber: null, typeChosen: true,
      validationStatus: null, validationIssues: null, payloadHash: null, validatedAt: null,
      // a supplier and a customer are different things in SAP: a pick made for the old type does not carry over
      ...(partyKind(cur.docType) !== partyKind(docType) ? { sapSupplier: null, sapSupplierName: null } : {})
    }))
    log.info(`document ${ID}: type set to ${docType} by ${req.user.id}`)
    await ctx.logHistory(ID, `Document type set to ${docType}`, req.user)
    await runExtraction(ID, { docType })
    return ctx.reload(ID)
  })

  // read-only copy of the DOX schema list into docx.Schemas (admin only, see review-service.cds)
  srv.on('syncSchemas', () => syncSchemas(db, cds.entities('docx').Schemas, dox))

  return { runExtraction }
}
