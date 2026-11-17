'use strict'
/**
 * The checking agent's two service operations (docs/agent-plan.md, section 6a), shaped for an assistant as well as for
 * our own screens: descriptive names, one fixed output shape, read-only toward SAP, never posting.
 *
 *   checkDocument      the same guards and check as validate (validation.js checkAndRecord), starts the AI check
 *                      as a person's request (srv/lib/agent.js: also with AGENT_AUTO=false, and again after a
 *                      failed one), then the status.
 *
 * Every minute, AI checks lost in a restart are run again (agent.recoverLost, the pattern of srv/lib/recovery.js).
 *   getDocumentStatus  the status only: runs nothing, writes nothing, asks SAP nothing.
 *
 * The shape is built in srv/lib/agent-state.js.
 */
const cds = require('@sap/cds')
const { documentStatus } = require('../lib/agent-state')
const agent = require('../lib/agent')
const { pickTarget, idOf } = require('./shared')

const COLUMNS = ['ID', 'fileName', 'docType', 'status', 'stage', 'flaggedCount', 'validationStatus', 'validationTarget', 'validationIssues',
  'validatedAt', 'submittedRef', 'sapSupplier', 'agentStatus', 'agentResult', 'agentAt']

module.exports = (srv, ctx) => {
  const { db } = ctx
  const { Documents } = srv.entities
  const { ExtractedFields: Fields } = cds.entities('docx')

  /** The DocumentStatus of one document, or null when there is no such document. */
  const documentStatusOf = async ID => {
    const doc = await db.run(SELECT.one.from(Documents).columns(...COLUMNS).where({ ID }))
    if (!doc) return null
    const fields = await db.run(SELECT.from(Fields).columns('lineNo', 'name', 'label', 'value').where({ document_ID: ID }))
    return documentStatus(doc, fields, { target: pickTarget() })
  }

  srv.on('getDocumentStatus', Documents, async req => {
    const status = await documentStatusOf(idOf(req))
    return status || req.error(404, 'Document not found')
  })

  srv.on('checkDocument', Documents, async req => {
    const ID = idOf(req)
    const done = await ctx.checkAndRecord(req, ID)
    if (!done) return
    await agent.start(ID, { result: done.result, target: done.target, force: true })
    return documentStatusOf(ID)
  })

  const recover = () => agent.recoverLost().catch(e => ctx.log.warn('AI check recovery failed: ' + e.message))
  recover()
  setInterval(recover, 60 * 1000).unref()

  return { documentStatusOf }
}
