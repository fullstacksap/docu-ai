'use strict'
const cds = require('@sap/cds')
const crypto = require('crypto')
const dox = require('./lib/dox')
const s4 = require('./lib/s4')
const { ask } = require('./lib/ask')

const REQUIRED_FOR_SUBMIT = ['documentNumber', 'documentDate', 'grossAmount', 'currencyCode', 'senderName']

module.exports = class ReviewService extends cds.ApplicationService {
  async init () {
    const { Documents, ExtractedFields } = this.entities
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
    const setStatus = (ID, status, extra = {}) =>
      db.run(UPDATE(Docs, ID).with({ status, ...extra }))
    const reload = ID => db.run(SELECT.one.from(Documents).where({ ID }))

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
      const f = await db.run(SELECT.one.from(Fields).columns('document_ID').where({ ID }))
      if (!f) return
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
        await db.run(UPDATE(Docs, ID).with({ errorText: String(e.message).slice(0, 500) }))
        return req.error(502, 'Submit failed: ' + e.message)
      }
      return reload(ID)
    })

    this.on('ask', req => ask(this, req))

    return super.init()
  }
}
