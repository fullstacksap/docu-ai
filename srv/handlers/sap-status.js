'use strict'
/**
 * What became of a document in SAP (read live, srv/lib/s4-status.js), and the SAP connection check of the
 * Settings screen (srv/lib/sap-check.js).
 */
const cds = require('@sap/cds')
const { sapStatus } = require('../lib/s4-status')
const { explain } = require('../lib/errors')
const { pickTarget, idOf } = require('./shared')

module.exports = (srv, ctx) => {
  const { db } = ctx
  const { Documents } = srv.entities
  const { Documents: Docs } = cds.entities('docx')

  // "In SAP" on the review screen and the details panel: read live from SAP, nothing stored
  srv.on('sapStatus', Documents, async req => {
    const ID = idOf(req)
    const doc = await db.run(SELECT.one.from(Docs).columns('docType', 'submittedRef', 'sapPaymentRef', 'status').where({ ID }))
    if (!doc) return req.error(404, 'Document not found')
    try {
      return await sapStatus(doc, { target: pickTarget() })
    } catch (e) {
      return { status: 'Unknown', state: 'None', note: 'Could not ask SAP right now: ' + explain(e).message, rows: [], links: [] }
    }
  })

  srv.on('checkSap', () => require('../lib/sap-check').run())
}
