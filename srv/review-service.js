'use strict'
const cds = require('@sap/cds')
const crypto = require('crypto')
const dox = require('./lib/dox')
const s4 = require('./lib/s4')
const { ask } = require('./lib/ask')
const { purge: purgeNotifications } = require('./lib/notifications')

const REQUIRED_FOR_SUBMIT = ['documentNumber', 'documentDate', 'grossAmount', 'currencyCode', 'senderName']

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
    const short = (t, n = 120) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n)
    const MESSAGES = {
      ExtractionFinished: name => `${name}: extraction finished`,
      ExtractionFailed: (name, why) => `${name}: extraction failed${why ? ' - ' + short(why) : ''}`,
      DuplicateFound: name => `${name}: the same file was uploaded before`,
      SubmitSucceeded: name => `${name}: submitted to SAP`,
      SubmitFailed: (name, why) => `${name}: submit failed${why ? ' - ' + short(why) : ''}`,
      ValidationFailed: (name, why) => `${name}: validation failed${why ? ' - ' + short(why) : ''}`
    }
    const EVENT_FOR_STATUS = { Extracted: 'ExtractionFinished', Failed: 'ExtractionFailed', Duplicate: 'DuplicateFound', Submitted: 'SubmitSucceeded' }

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

    const setStatus = async (ID, status, extra = {}) => {
      const before = await db.run(SELECT.one.from(Docs).columns('status').where({ ID }))
      await db.run(UPDATE(Docs, ID).with({ status, ...extra }))
      if (before && before.status !== status && EVENT_FOR_STATUS[status]) await notify(ID, EVENT_FOR_STATUS[status], extra.errorText)
    }

    // Old notifications are removed (default 30 days, NOTIFICATION_RETENTION_DAYS). At start and every 6 hours.
    const purge = () => purgeNotifications(db).catch(e => log.warn('notification cleanup failed: ' + e.message))
    purge()
    setInterval(purge, 6 * 3600 * 1000).unref()
    const reload = ID => db.run(SELECT.one.from(Documents).where({ ID }))

    // ---- supplier and PO number on the document ------------------------------------------------
    // Copied from the header fields (never typed by hand) so the Documents search and Ask AI can filter on a
    // real column instead of reading every field row. Called after extraction and after a value is corrected.
    const COPIED = { senderName: 'supplierName', purchaseOrderNumber: 'purchaseOrderNumber' }
    const syncHeader = async ID => {
      const rows = await db.run(SELECT.from(Fields).columns('name', 'value').where({ document_ID: ID, lineNo: 0, name: { in: Object.keys(COPIED) } }))
      const set = { supplierName: null, purchaseOrderNumber: null }
      for (const r of rows) set[COPIED[r.name]] = r.value || null
      await db.run(UPDATE(Docs, ID).with(set))
    }
    // Documents that existed before these columns: fill them once at start (does nothing when all are filled).
    const backfillHeader = async () => {
      const todo = await db.run(SELECT.from(Docs).columns('ID').where({ supplierName: null, purchaseOrderNumber: null }))
      for (const { ID } of todo) await syncHeader(ID)
      if (todo.length) log.info(`filled supplier and PO number on ${todo.length} existing documents`)
    }
    backfillHeader().catch(e => log.warn('supplier/PO backfill failed: ' + e.message))

    /**
     * The extraction pipeline: read file -> hash -> duplicate check -> DOX -> store fields.
     * Called after a document is first saved, and by the "Extract" button.
     */
    const runExtraction = async ID => {
      try {
        await setStatus(ID, 'Extracting', { errorText: null })

        const row = await db.run(SELECT.one.from(Docs).columns('fileName', 'mimeType', 'docType', 'content').where({ ID }))
        const buffer = await asBuffer(row?.content)
        if (!buffer?.length) throw new Error('No file content found. Upload a PDF first.')

        const fileHash = crypto.createHash('sha256').update(buffer).digest('hex')
        await db.run(UPDATE(Docs, ID).with({ fileHash, fileSize: buffer.length }))

        const dup = await db.run(
          SELECT.one.from(Docs).columns('ID', 'fileName')
            .where({ fileHash, ID: { '!=': ID }, status: { 'not in': ['Failed', 'Duplicate'] } })
        )
        if (dup) {
          return setStatus(ID, 'Duplicate', { errorText: `Same file as "${dup.fileName}" (${dup.ID})` })
        }

        const job = await dox.extract(buffer, row)
        const rows = dox.toFieldRows(job).map(r => ({ ...r, document_ID: ID }))

        await db.run(DELETE.from(Fields).where({ document_ID: ID }))
        if (rows.length) await db.run(INSERT.into(Fields).entries(rows))
        await syncHeader(ID)
        await setStatus(ID, 'Extracted', {
          errorText: null,
          doxJobId: job.id,
          schemaName: job.schemaName,
          schemaVersion: job.schemaVersion,
          pageCount: job.pageCount
        })
        log.info(`document ${ID}: extracted ${rows.length} fields (${dox.mode()} mode)`)
      } catch (e) {
        log.error(`document ${ID}: extraction failed`, e)
        await setStatus(ID, 'Failed', { errorText: String(e.message).slice(0, 500) })
      }
    }
    this.runExtraction = runExtraction // reused later by the inbox entry point

    // Fields are created by the extraction only. The UI may change a value, never add or remove a field.
    // (A handler, because @restrict is not enforced with the dummy auth used in development.)
    this.before(['CREATE', 'DELETE'], ExtractedFields, req => req.reject(405, 'Fields can only be edited, not created or deleted'))

    // ---- events ------------------------------------------------------------------------------
    // The UI uploads in two calls: POST Documents (metadata), then PUT Documents(ID)/content (the file).
    // Extraction starts after the file is stored, never after the first call (there is no file yet).
    // For production use cds.queued(...) / the persistent outbox instead of spawn, to get retries.
    this.after('UPDATE', Documents, (_, req) => {
      if (!('content' in req.data)) return
      const ID = req.data.ID || idOf(req)
      cds.spawn({ user: cds.User.privileged }, () => runExtraction(ID))
    })

    // A person saved a corrected value on an extracted document -> count it as reviewed.
    this.after('UPDATE', ExtractedFields, async (_, req) => {
      const ID = req.data.ID || idOf(req)
      const f = await db.run(SELECT.one.from(Fields).columns('document_ID', 'name', 'lineNo').where({ ID }))
      if (!f) return
      if (!f.lineNo && COPIED[f.name]) await syncHeader(f.document_ID)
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

    this.on('submit', Documents, async req => {
      const ID = idOf(req)
      const doc = await db.run(SELECT.one.from(Docs).where({ ID }))
      if (!doc) return req.error(404, 'Document not found')
      if (doc.submittedRef) return reload(ID) // idempotent: already posted
      if (!['Extracted', 'Reviewed'].includes(doc.status)) {
        return req.error(409, `Cannot submit a document in status ${doc.status}`)
      }

      const fields = await db.run(SELECT.from(Fields).where({ document_ID: ID }))
      const header = {}
      const items = {}
      for (const f of fields) {
        if (f.lineNo === 0) header[f.name] = f.value
        else (items[f.lineNo] ||= {})[f.name] = f.value
      }

      const missing = REQUIRED_FOR_SUBMIT.filter(n => !header[n])
      if (missing.length) return req.error(422, `Fill in these fields before submitting: ${missing.join(', ')}`)

      try {
        const { reference } = await s4.submit({ header, items: Object.values(items) }, ID)
        await setStatus(ID, 'Submitted', { submittedRef: reference, submittedAt: new Date().toISOString(), errorText: null })
      } catch (e) {
        log.error(`document ${ID}: submit failed`, e)
        // req.error below rolls back this request's transaction, so the error text and the notification
        // are written separately (the same way the extraction runs: cds.spawn = its own transaction)
        cds.spawn({ user: cds.User.privileged }, async () => {
          await db.run(UPDATE(Docs, ID).with({ errorText: String(e.message).slice(0, 500) }))
          await notify(ID, 'SubmitFailed', e.message)
        })
        return req.error(502, 'Submit failed: ' + e.message)
      }
      return reload(ID)
    })

    this.on('ask', req => ask(this, req))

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
