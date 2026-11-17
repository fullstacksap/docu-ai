'use strict'
const cds = require('@sap/cds')

/**
 * ReviewService (srv/review-service.cds). The handlers live in srv/handlers/, one file per concern:
 *
 *   status.js         setStatus, notifications and history (the one place a status changes)
 *   notifications.js  the bell: mark read, clean-up
 *   documents.js      create, upload guards, delete, lists, field corrections, supplier/PO copied to the document
 *   extraction.js     the pipeline (duplicate -> classify -> schema -> DOX), extract, setType, recovery, schemas
 *   validation.js     validate (the check runs in srv/lib/validation.js)
 *   agent.js          the checking agent: checkDocument, getDocumentStatus (srv/lib/agent-state.js)
 *   submit.js         submit to SAP
 *   partners.js       SAP supplier / customer: search, match, pick
 *   sap-status.js     what became of a document in SAP, the SAP connection check
 *   info.js           config, me, uploadTypes
 *   ask.js            Ask AI
 *   fiori.js          value lists and stage colour for the Fiori elements app
 *
 * Each file exports (srv, ctx) => helpers. The helpers are merged into ctx, which every handler file reads when
 * a request comes in (ctx.runExtraction(...)), so the order below only matters for code that runs at start.
 */
const HANDLERS = ['status', 'notifications', 'documents', 'extraction', 'validation', 'agent', 'submit', 'partners', 'sap-status', 'info', 'ask', 'fiori']

module.exports = class ReviewService extends cds.ApplicationService {
  async init () {
    const ctx = { db: await cds.connect.to('db'), log: cds.log('docx') }
    ctx.reload = ID => ctx.db.run(SELECT.one.from(this.entities.Documents).where({ ID }))
    for (const name of HANDLERS) Object.assign(ctx, require(`./handlers/${name}`)(this, ctx))
    return super.init()
  }
}
