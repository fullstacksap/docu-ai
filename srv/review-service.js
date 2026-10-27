'use strict'
const cds = require('@sap/cds')
const crypto = require('crypto')
const dox = require('./lib/dox')
const s4 = require('./lib/s4')
const { check: checkDocument } = require('./lib/validation')
const { INVOICE } = require('./lib/validate')
const s4config = require('./lib/s4-config')
const { ask } = require('./lib/ask')
const { purge: purgeNotifications } = require('./lib/notifications')
const { recoverStuck } = require('./lib/recovery')
const { CONFIDENCE_THRESHOLD } = require('./lib/config')
const headerMap = require('./lib/header-map')
const { classifyDocument, TYPES: SUPPORTED_TYPES } = require('./lib/classify-step')
const { resolveSchemaFromTable } = require('./lib/resolve-schema')
const { seedSchemas, syncSchemas } = require('./lib/schemas')
const { explain, clip, errorText } = require('./lib/errors')
const REQUIRED_FOR_SUBMIT = ['documentNumber', 'documentDate', 'grossAmount', 'currencyCode', 'senderName']
const TARGETS = ['Grow', 'RISE']

// Which system a document is checked against when nobody picked one (automatic run after extraction).
const DEFAULT_TARGET = TARGETS.includes(process.env.VALIDATION_TARGET) ? process.env.VALIDATION_TARGET : 'Grow'

module.exports = class ReviewService extends cds.ApplicationService {
  async init () {
    const { Documents, ExtractedFields, Notifications } = this.entities
    const db = await cds.connect.to('db')
    const { Documents: Docs, ExtractedFields: Fields } = cds.entities('docx')

    const log = cds.log('docx')

    // ---- helpers -----------------------------------------------------------------------------
    const idOf = req => {
      const p = req.params[req.params.length - 1]
      return typeof p === 'object' ? p.ID : p
    }
    const asBuffer = async c => {
      if (!c) return null
      if (Buffer.isBuffer(c)) return c
      const chunks = []
      for await (const chunk of c) chunks.push(Buffer.from(chunk))
      return Buffer.concat(chunks)
    }
    // ---- notifications ---------------------------------------------------------------------
    // Written in ONE place: setStatus() below, whenever a document really changes status (same status
    // twice = no second notification). Submit failures do not change the status, so they call notify() directly.
    const { Notification: Notif } = cds.entities('docx')
    // The reason is always the plain message (errors.js explain()), cut at a word boundary. Technical details stay
    // on the document (errorText) and in the log.
    const short = t => clip(t, 160)
    const MESSAGES = {
      ExtractionFinished: name => `${name}: extraction finished`,
      ExtractionFailed: (name, why) => `${name}: extraction failed${why ? '. ' + short(why) : ''}`,
      DuplicateFound: name => `${name}: the same file was uploaded before`,
      SubmitSucceeded: name => `${name}: submitted to SAP`,
      SubmitFailed: (name, why) => `${name}: submit failed. ${why ? short(why) : ''}`.trim(),
      ValidationFailed: (name, why) => `${name}: validation failed. ${why ? short(why) : ''}`.trim()
    }
    // Duplicate has no notification: the Extract dialog tells the uploader on the spot and the row is removed.
    const EVENT_FOR_STATUS = { Extracted: 'ExtractionFinished', Failed: 'ExtractionFailed', Submitted: 'SubmitSucceeded' }

    // Never breaks the work it reports on: a failed notification is only logged.
    const notify = async (ID, type, reason) => {
      try {
        const d = await db.run(SELECT.one.from(Docs).columns('createdBy', 'fileName').where({ ID }))
        if (!d?.createdBy) return
        const name = d.fileName || 'Document'
        await db.run(INSERT.into(Notif).entries({
          recipient: d.createdBy, type, documentID: ID, documentName: name,
          message: MESSAGES[type](name, reason).slice(0, 300)
        }))
      } catch (e) {
        log.warn(`notification ${type} for ${ID} not written: ${e.message}`)
      }
    }
    this.notify = notify // reused by the validation service later

    // reason: what the notification says (plain words). Without it, the stored errorText is used.
    const setStatus = async (ID, status, extra = {}, reason) => {
      const before = await db.run(SELECT.one.from(Docs).columns('status').where({ ID }))
      await db.run(UPDATE(Docs, ID).with({ status, ...extra }))
      if (before && before.status !== status && EVENT_FOR_STATUS[status]) await notify(ID, EVENT_FOR_STATUS[status], reason ?? extra.errorText)
    }

    // ---- validation ---------------------------------------------------------------------------
    // The check itself is srv/lib/validate.js (demo rules today, the validation service later). Here we only run it
    // on the SAVED fields, store the answer on the document, and tell the owner when it turns invalid.
    // With one real SAP system connected, that system is the target whatever the screen sent (s4-config.js).
    // A company has Grow OR RISE, never both: the deployment decides (connected system, else VALIDATION_TARGET, else Grow =
    // S/4HANA Public Cloud). Whatever a screen sends is ignored, so a document can never go to the wrong system.
    const pickTarget = () => s4config.forcedTarget() || DEFAULT_TARGET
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
      const doc = await db.run(SELECT.one.from(Docs).columns('docType', 'validationStatus').where({ ID }))
      const fields = await db.run(SELECT.from(Fields).where({ document_ID: ID }))
      const result = await checkDocument(doc?.docType, fields, { target })
      await db.run(UPDATE(Docs, ID).with(validationRecord(result, target)))
      // One notification when it turns invalid, not one per re-run. Field LABELS only, never values.
      if (!result.valid && doc?.validationStatus !== 'Invalid') {
        const label = Object.fromEntries(fields.filter(f => !f.lineNo).map(f => [f.name, f.label || f.name]))
        const names = [...new Set(result.issues.filter(i => i.severity === 'error').map(i => (i.field ? label[i.field] || i.field : 'document')))]
        await notify(ID, 'ValidationFailed', `${names.length} problem${names.length > 1 ? 's' : ''} (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''})`)
      }
      return result
    }

    // Old notifications are removed (default 30 days, NOTIFICATION_RETENTION_DAYS). At start and every 6 hours.
    const purge = () => purgeNotifications(db).catch(e => log.warn('notification cleanup failed: ' + e.message))
    purge()
    setInterval(purge, 6 * 3600 * 1000).unref()
    const reload = ID => db.run(SELECT.one.from(Documents).where({ ID }))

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
      await setStatus(ID, 'Duplicate', { errorText: `Same file as "${original.fileName}" (${original.ID})`, duplicateOf: original.ID })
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
     * While CLASSIFY_ENABLED is off the classifier is skipped and the document keeps its docType (invoice by default).
     * Below 0.8 confidence, or with no text layer, the document becomes "Needs type" and DOX is not called.
     */
    const runExtraction = async (ID, opts = {}) => {
      try {
        await setStatus(ID, 'Extracting', { errorText: null })

        const row = await db.run(SELECT.one.from(Docs).columns('fileName', 'mimeType', 'docType', 'schemaName', 'schemaVersion', 'doxJobId', 'content', 'createdBy', 'createdAt').where({ ID }))
        const buffer = await asBuffer(row?.content)
        if (!buffer?.length) throw new Error('No file content found. Upload a PDF first.')

        // 1. hash check (a duplicate never reaches the classifier or DOX). Uploads are already checked in the
        //    PUT request (checkDuplicateOnUpload); this catches the other ways in (Extract button, recovery, inbox).
        const fileHash = sha256(buffer)
        await db.run(UPDATE(Docs, ID).with({ fileHash, fileSize: buffer.length }))
        const original = await findOriginal(ID, row, fileHash)
        if (original) return markDuplicate(ID, original, fileHash, buffer.length)

        // 2. classify (skipped while CLASSIFY_ENABLED is off)
        let docType = opts.docType || (row.doxJobId ? row.docType : null)
        let classification = {}
        if (!docType) {
          const c = await classifyDocument(buffer)
          if (c.ran) {
            classification = { suggestedType: c.suggestedType, classifyConfidence: c.classifyConfidence, classifyMethod: c.classifyMethod }
            if (c.needsType) {
              log.info(`document ${ID}: needs type (${c.suggestedType || 'unknown'}, ${c.classifyConfidence}, ${c.classifyMethod}${c.reason ? ', ' + c.reason : ''})`)
              return setStatus(ID, 'Needs type', { errorText: null, ...classification }) // bypasses DOX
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
        await syncHeader(ID)
        await setStatus(ID, 'Extracted', {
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
          const v = await runValidation(ID, pickTarget())
          log.info(`document ${ID}: validated against ${pickTarget()}: ${v.valid ? 'valid' : v.issues.filter(i => i.severity === 'error').length + ' error(s)'}`)
        } catch (e) {
          log.warn(`document ${ID}: automatic validation failed: ${e.message}`)
        }
      } catch (e) {
        log.error(`document ${ID}: extraction failed`, e)
        const why = explain(e)   // plain message for people, technical detail kept on the document
        await setStatus(ID, 'Failed', { errorText: errorText(why) }, why.message)
      }
    }
    this.runExtraction = runExtraction // reused later by the inbox entry point

    // Extraction runs in the background (cds.spawn below). When the app restarts in the middle of one, the document
    // would stay "Extracting" forever, so every minute lost work is found again and re-run (srv/lib/recovery.js).
    const recover = () => recoverStuck({ db, Docs, run: runExtraction, fail: (ID, text) => setStatus(ID, 'Failed', { errorText: text }), log })
      .catch(e => log.warn('extraction recovery failed: ' + e.message))
    recover()
    setInterval(recover, 60 * 1000).unref()

    // ---- lists never show duplicates -----------------------------------------------------------
    // A Duplicate row only exists for the few seconds the Extract dialog needs (it reads it by key, which still
    // works), so every LIST read (Home, Documents, folder counts, $count, Ask AI) leaves them out.
    this.before('READ', Documents, req => {
      if (req.params?.length) return // one document by key, or its content
      const sel = req.query?.SELECT
      if (!sel) return
      const status = { ref: ['status'] }
      const notDuplicate = [{ xpr: [status, 'is', 'null', 'or', status, '<>', { val: 'Duplicate' }] }]
      sel.where = sel.where?.length ? [{ xpr: sel.where }, 'and', ...notDuplicate] : notDuplicate
    })

    // Fields are created by the extraction only. The UI may change a value, never add or remove a field.
    // (A handler, because @restrict is not enforced with the dummy auth used in development.)
    this.before(['CREATE', 'DELETE'], ExtractedFields, req => req.reject(405, 'Fields can only be edited, not created or deleted'))

    // ---- replacing the file of a document ------------------------------------------------------
    // PUT Documents(ID)/content fires the after-UPDATE hook below, which re-runs extraction. Reads and edits are shared,
    // so this must stay with the creator (or an admin), and never touch a document that was sent or is being extracted.
    this.before('UPDATE', Documents, async req => {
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
    // Who may delete is in the @restrict of review-service.cds (owner, or admin). What may be deleted is decided here,
    // for everyone including admins:
    //  - Submitted: it is the trace of what was sent to SAP, so it stays.
    //  - Extracting: the result would arrive for a document that no longer exists. A lost job is turned into
    //    Failed by recoverStuck() above, and a Failed document can be deleted.
    // Everything else (Uploaded, Needs type, Extracted, Reviewed, Duplicate, Failed) can go. There is no recycle bin.
    this.before('DELETE', Documents, async req => {
      const ID = idOf(req)
      const doc = await db.run(SELECT.one.from(Docs).columns('status', 'submittedRef').where({ ID }))
      if (!doc) return // not there: the framework answers 404
      if (doc.status === 'Submitted' || doc.submittedRef) return req.reject(409, 'A submitted document cannot be deleted: it was already sent to SAP.')
      if (doc.status === 'Extracting') return req.reject(409, 'Extraction is still running. Delete the document when it has finished.')
    })

    // Notifications only keep the document id (no association), so they are removed here; otherwise the bell
    // would point at a document that is gone.
    this.after('DELETE', Documents, async (_, req) => {
      const ID = idOf(req)
      await db.run(DELETE.from(Notif).where({ documentID: ID }))
      log.info(`document ${ID}: deleted by ${req.user.id}`)
    })

    // ---- events ------------------------------------------------------------------------------
    // The UI uploads in two calls: POST Documents (metadata), then PUT Documents(ID)/content (the file).
    // Extraction starts after the file is stored, never after the first call (there is no file yet).
    // If the app restarts before it finishes, recoverStuck() (above) finds the document again and re-runs it.
    // The duplicate check runs first, in this request, so the upload only answers once it is known; a duplicate
    // is never extracted. A failed check is not fatal: runExtraction checks again.
    this.after('UPDATE', Documents, async (_, req) => {
      if (!('content' in req.data)) return
      const ID = req.data.ID || idOf(req)
      let duplicate = false
      try { duplicate = await checkDuplicateOnUpload(ID) } catch (e) { log.warn(`document ${ID}: duplicate check on upload failed: ${e.message}`) }
      if (duplicate) return
      cds.spawn({ user: cds.User.privileged }, () => runExtraction(ID))
    })

    // A person saved a corrected value on an extracted document -> count it as reviewed.
    this.after('UPDATE', ExtractedFields, async (_, req) => {
      const ID = req.data.ID || idOf(req)
      const f = await db.run(SELECT.one.from(Fields).columns('document_ID', 'name', 'lineNo').where({ ID }))
      if (!f) return
      if (!f.lineNo && headerMap.copiedNames().includes(f.name)) await syncHeader(f.document_ID)
      const cur = await db.run(SELECT.one.from(Docs).columns('status').where({ ID: f.document_ID }))
      if (cur?.status === 'Extracted') await setStatus(f.document_ID, 'Reviewed')
    })

    // ---- actions -----------------------------------------------------------------------------
    this.on('extract', Documents, async req => {
      const ID = idOf(req)
      const cur = await db.run(SELECT.one.from(Docs).columns('status').where({ ID }))
      if (!cur) return req.error(404, 'Document not found')
      if (cur.status === 'Submitted') return req.error(409, 'Already submitted, it cannot be extracted again')
      if (cur.status === 'Extracting') return req.error(409, 'Extraction is already running')
      await runExtraction(ID)
      return reload(ID)
    })

    // Sets or overrides the document type, throws away the old fields and extracts again.
    // The UI must ask the user to confirm first: this uses one DOX attempt.
    this.on('setType', Documents, async req => {
      const ID = idOf(req)
      const { docType } = req.data
      if (!SUPPORTED_TYPES.includes(docType)) return req.error(400, `Unknown document type. Use one of: ${SUPPORTED_TYPES.join(', ')}`)
      const cur = await db.run(SELECT.one.from(Docs).columns('status', 'submittedRef').where({ ID }))
      if (!cur) return req.error(404, 'Document not found')
      if (cur.status === 'Submitted' || cur.submittedRef) return req.error(409, 'Already submitted, the type cannot be changed')
      if (cur.status === 'Extracting') return req.error(409, 'Extraction is already running')
      if (cur.status === 'Duplicate') return req.error(409, 'This file was already uploaded. Open the original and set the type there.')
      await db.run(DELETE.from(Fields).where({ document_ID: ID }))
      await db.run(UPDATE(Docs, ID).with({
        supplierName: null, purchaseOrderNumber: null,
        validationStatus: null, validationIssues: null, payloadHash: null, validatedAt: null
      }))
      log.info(`document ${ID}: type set to ${docType} by ${req.user.id}`)
      await runExtraction(ID, { docType })
      return reload(ID)
    })

    this.on('validate', Documents, async req => {
      const ID = idOf(req)
      const doc = await db.run(SELECT.one.from(Docs).columns('status', 'docType', 'validationTarget').where({ ID }))
      if (!doc) return req.error(404, 'Document not found')
      if (doc.status === 'Submitted') return req.error(409, 'Already submitted, it cannot be validated again')
      if (doc.docType !== INVOICE) return req.error(409, 'Only invoices are validated. This document type is extract and review only.')
      if (['Uploaded', 'Extracting', 'Duplicate', 'Failed', 'Needs type'].includes(doc.status)) {
        return req.error(409, doc.status === 'Needs type'
          ? 'Choose the document type first. This document has not been extracted yet.'
          : `Nothing to validate in status ${doc.status}`)
      }
      const target = pickTarget(req.data.target, doc.validationTarget)
      let result
      try { result = await runValidation(ID, target) } catch (e) { return req.error(502, 'Could not check this document against SAP: ' + e.message) }
      const errors = result.issues.filter(i => i.severity === 'error').length
      log.info(`document ${ID}: validated by ${req.user.id} against ${target}: ${result.valid ? 'valid' : errors + ' error(s)'}`)
      return { status: result.valid ? 'VALID' : 'INVALID', errors: result.issues, payloadHash: result.payloadHash }
    })

    this.on('submit', Documents, async req => {
      const ID = idOf(req)
      const doc = await db.run(SELECT.one.from(Docs).where({ ID }))
      if (!doc) return req.error(404, 'Document not found')
      if (doc.submittedRef) return reload(ID) // idempotent: already posted
      if (!['Extracted', 'Reviewed'].includes(doc.status)) {
        return req.error(409, `Cannot submit a document in status ${doc.status}`)
      }

      if (doc.docType !== INVOICE) return req.error(422, 'Only invoices can be submitted to SAP. This document type is extract and review only.')

      const fields = await db.run(SELECT.from(Fields).where({ document_ID: ID }))
      const header = {}
      const items = {}
      for (const f of fields) {
        if (f.lineNo === 0) header[f.name] = f.value
        else (items[f.lineNo] ||= {})[f.name] = f.value
      }

      const missing = REQUIRED_FOR_SUBMIT.filter(n => !header[n])
      if (missing.length) return req.error(422, `Fill in these fields before submitting: ${missing.join(', ')}`)

      // Check again on what is saved right now (the stored result may be older than the last edit), refuse errors,
      // and send exactly the payload that was just checked: the one whose hash is stored on the document.
      const target = pickTarget(req.data.target, doc.validationTarget)
      let check
      try { check = await checkDocument(doc.docType, fields, { target }) } catch (e) { return req.error(502, 'Could not check this document against SAP: ' + e.message) }
      if (!check.valid) {
        const problems = check.issues.filter(i => i.severity === 'error')
        return req.error(422, `Cannot submit: SAP would reject this document (${problems.length} problem${problems.length > 1 ? 's' : ''}). ` +
          problems.slice(0, 3).map(i => i.message).join(' '))
      }

      try {
        const { reference } = await s4.submit(JSON.parse(check.payload), ID, { target })
        await setStatus(ID, 'Submitted', { submittedRef: reference, submittedAt: new Date().toISOString(), errorText: null, ...validationRecord(check, target) })
      } catch (e) {
        log.error(`document ${ID}: submit failed`, e)
        const why = explain(e)   // SAP's own reason when it gave one (s4-client.js), else a plain sentence
        // req.error below rolls back this request's transaction, so the error text and the notification
        // are written separately (the same way the extraction runs: cds.spawn = its own transaction)
        cds.spawn({ user: cds.User.privileged }, async () => {
          await db.run(UPDATE(Docs, ID).with({ errorText: errorText(why) }))
          await notify(ID, 'SubmitFailed', why.message)
        })
        return req.error(502, 'Submit failed: ' + why.message)
      }
      return reload(ID)
    })

    this.on('config', () => ({ confidenceThreshold: CONFIDENCE_THRESHOLD, target: pickTarget() }))

    // Who is looking: the Home greeting uses the first name. From the login (XSUAA / IAS given name), else from the
    // user id ("siti.aminah@company.com" -> "Siti"). Empty when it cannot be told.
    this.on('me', req => {
      const u = req.user || {}
      const a = u.attr || {}
      const pick = (...keys) => keys.map(k => a[k]).map(v => Array.isArray(v) ? v[0] : v).find(v => v && String(v).trim())
      const given = pick('givenName', 'given_name', 'firstName', 'first_name')
      const family = pick('familyName', 'family_name', 'lastName', 'last_name')
      let name = given ? String(given).trim().split(/\s+/)[0] : ''
      if (!name && u.id && u.id !== 'anonymous' && u.id !== 'privileged') {
        const first = String(u.id).split('@')[0].split(/[._\-\s]+/)[0]
        name = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
      }
      return { id: u.id || null, name, fullName: [given, family].filter(Boolean).join(' ') || name }
    })

    this.on('ask', req => ask(this, req))

    this.on('checkSap', () => require('./lib/sap-check').run())

    // read-only copy of the DOX schema list into docx.Schemas (admin only, see review-service.cds)
    this.on('syncSchemas', () => syncSchemas(db, cds.entities('docx').Schemas, dox))
    // ---- notifications: mark as read ---------------------------------------------------------
    // The recipient is checked here too (not only in @restrict): defence in depth.
    this.on('markRead', Notifications, async req => {
      const ID = idOf(req)
      const n = await db.run(UPDATE(Notif).set({ isRead: true }).where({ ID, recipient: req.user.id }))
      if (!n) return req.error(404, 'Notification not found')
    })
    this.on('markAllRead', async req => {
      return db.run(UPDATE(Notif).set({ isRead: true }).where({ recipient: req.user.id, isRead: false }))
    })

    return super.init()
  }
}