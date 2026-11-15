'use strict'
/**
 * The one place a document's status changes (setStatus), and the two records it leaves: the owner's notification
 * (the bell) and the history on the review screen. Both are written here only, and neither ever breaks the work
 * it reports on: a failed write is only logged.
 */
const cds = require('@sap/cds')
const { clip } = require('../lib/errors')
const { whoIs } = require('./shared')

module.exports = (srv, ctx) => {
  const { db, log } = ctx
  const { Documents: Docs, Notification: Notif, DocumentHistory: Hist } = cds.entities('docx')

  // ---- notifications ---------------------------------------------------------------------
  // Written in ONE place: setStatus() below, whenever a document really changes status (same status
  // twice = no second notification). Submit failures do not change the status, so they call notify() directly.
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

  // ---- history (review screen) ------------------------------------------------------------------
  // user = req.user of the person who did it, or nothing for background work ("System").
  const logHistory = async (ID, text, user) => {
    try {
      const who = user && user.id && user.id !== 'privileged' ? whoIs(user) : null
      await db.run(INSERT.into(Hist).entries({
        documentID: ID,
        userId: who ? who.id : 'system',
        userName: who ? (who.name || who.id) : 'System',
        text: String(text).slice(0, 500)
      }))
    } catch (e) {
      log.warn(`history for ${ID} not written: ${e.message}`)
    }
  }

  // reason: what the notification says (plain words). Without it, the stored errorText is used.
  const setStatus = async (ID, status, extra = {}, reason) => {
    const before = await db.run(SELECT.one.from(Docs).columns('status').where({ ID }))
    await db.run(UPDATE(Docs, ID).with({ status, ...extra }))
    if (before && before.status !== status && EVENT_FOR_STATUS[status]) await notify(ID, EVENT_FOR_STATUS[status], reason ?? extra.errorText)
    if (before && before.status !== status) {
      if (status === 'Extracted') await logHistory(ID, 'Extraction finished')
      else if (status === 'Failed') await logHistory(ID, 'Extraction failed: ' + clip(reason ?? extra.errorText ?? '', 300))
      else if (status === 'Needs type') await logHistory(ID, 'Waiting for the document type to be chosen')
    }
  }

  // reused by the validation service and the inbox entry point later
  srv.notify = notify
  srv.logHistory = logHistory

  return { notify, logHistory, setStatus }
}
