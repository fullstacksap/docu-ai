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
 * And a person's answer to a proposal (build step 6, docs/agent-plan.md section 6). Neither is offered to an assistant:
 *   applyAgentProposal(fingerprint)  applies the proposal STORED on the document. The browser sends only the
 *                      fingerprint of the values it showed, never the changes (D18). The same code as a person's own
 *                      pick of the supplier (partners.js checkParty, storeParty) and field save (documents.js fieldSaved),
 *                      one History line with the user and each value before -> after, then the SAP check again.
 *                      Never posts: Submit is the existing, separate action (D16).
 *   dismissAgentProposal()           status Dismissed and a History line with the user; nothing else changes.
 *
 * The shape is built in srv/lib/agent-state.js.
 */
const cds = require('@sap/cds')
const { documentStatus, fingerprint, availability, proposalOf: storedProposal } = require('../lib/agent-state')
const agent = require('../lib/agent')
const { pickTarget, idOf, isPostable, partyKind, whoIs } = require('./shared')

const OPEN = ['Extracted', 'Reviewed']   // a document that can still be changed and checked
const parse = text => { if (!text) return null; try { return JSON.parse(text) } catch { return null } }
// what the History calls it: the AI's suggestion, or one of the exact check (no model, srv/lib/agent-rules.js)
const nameOf = found => (found.byAi ? 'AI suggestion' : 'exact-check suggestion')

const COLUMNS = ['ID', 'fileName', 'docType', 'status', 'stage', 'flaggedCount', 'validationStatus', 'validationTarget', 'validationIssues',
  'validatedAt', 'submittedRef', 'sapSupplier', 'agentStatus', 'agentResult', 'agentAt']

module.exports = (srv, ctx) => {
  const { db } = ctx
  const { Documents } = srv.entities
  const { Documents: Docs, ExtractedFields: Fields } = cds.entities('docx')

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

  /** The guards both answers share. { doc, result } or nothing after req.error. */
  const proposalOf = async (req, ID, verb) => {
    const doc = await db.run(SELECT.one.from(Docs).columns('ID', 'status', 'docType', 'submittedRef', 'supplierName', 'sapSupplier', 'sapSupplierName', 'agentStatus', 'agentResult').where({ ID }))
    if (!doc) return void req.error(404, 'Document not found')
    if (doc.status === 'Submitted' || doc.submittedRef) return void req.error(409, `Already submitted, a suggestion cannot be ${verb} any more.`)
    const result = parse(doc.agentResult) || {}
    // the exact check's proposal, or else the one the AI added (agent-state.js proposalOf)
    const found = storedProposal(result)
    if (doc.agentStatus !== 'Proposed' || !found?.proposal?.changes?.length) return void req.error(409, `There is no suggestion to ${verb === 'applied' ? 'apply' : 'dismiss'}.`)
    return { doc, result, proposal: found.proposal, byAi: found.byAi }
  }
  const decisionBy = (user, action, changes = []) => {
    const who = whoIs(user)
    return { action, byId: who.id, byName: who.name || who.id, at: new Date().toISOString(), changes }
  }

  srv.on('applyAgentProposal', Documents, async req => {
    const ID = idOf(req)
    const fp = String(req.data.fingerprint || '').trim()
    if (!fp) return req.error(400, 'Send the fingerprint of the values the suggestion was shown for.')
    const found = await proposalOf(req, ID, 'applied')
    if (!found) return
    const { doc, result, proposal } = found
    if (!isPostable(doc.docType) || !OPEN.includes(doc.status)) return req.error(409, `A suggestion cannot be applied in status ${doc.status}.`)
    if (found.byAi && !availability().on) return req.error(409, 'The AI check is switched off on this system, so its suggestion cannot be applied.')

    // only for exactly the values it was made and verified for, and the ones the person saw
    const fields = await db.run(SELECT.from(Fields).where({ document_ID: ID }))
    if (fp !== result.fingerprint || fingerprint(fields, { sapSupplier: doc.sapSupplier }) !== result.fingerprint) {
      return req.error(409, 'The suggestion was made for other values than the document has now. Check the document again.')
    }

    // everything is checked before anything is written: SAP is asked again about a supplier (blocked since?)
    const kind = partyKind(doc.docType)
    const plan = []
    for (const c of proposal.changes) {
      if (c.kind === 'setSupplier') {
        const ok = await ctx.checkParty(kind, c.supplier, c.toName)
        if (ok.code) return req.error(ok.code, ok.message)
        plan.push({ c, name: ok.name })
      } else {
        const lineNo = Number(c.lineNo) || 0
        const f = fields.find(x => (Number(x.lineNo) || 0) === lineNo && x.name === c.field)
        if (!f) return req.error(409, `The document has no ${c.field} any more. Check the document again.`)
        plan.push({ c, f, lineNo })
      }
    }

    // one person, one click: a second click (or another person) at the same moment finds it no longer Proposed
    const claimed = await db.run(UPDATE(Docs).where({ ID, agentStatus: 'Proposed' }).with({ agentStatus: 'Applied', agentAt: new Date().toISOString() }))
    if (!claimed) return req.error(409, 'This suggestion was just applied or dismissed.')

    const lines = []
    const applied = []
    let sapSupplier = doc.sapSupplier
    for (const p of plan) {
      if (p.c.kind === 'setSupplier') {
        await ctx.storeParty(ID, doc, kind, p.c.supplier, p.name, req.user)
        lines.push(`SAP ${kind} ${doc.sapSupplier ? `${doc.sapSupplierName || ''} (${doc.sapSupplier})`.trim() : '(none)'} → ${p.name} (${p.c.supplier})`)
        applied.push({ kind: 'setSupplier', from: doc.sapSupplier || null, supplier: p.c.supplier, toName: p.name })
        sapSupplier = p.c.supplier
      } else {
        const { f, c, lineNo } = p
        await db.run(UPDATE(Fields, f.ID).with({ value: c.to, reviewed: true }))
        await ctx.fieldSaved(f, { ...f, value: c.to, reviewed: true }, req.user, { history: false })
        const label = (f.label || f.name) + (lineNo ? ` (line ${lineNo})` : '')
        lines.push(`${label} ${f.value || '(empty)'} → ${c.to}`)
        applied.push({ kind: 'setField', field: c.field, lineNo, from: f.value ?? null, to: c.to })
      }
    }
    await ctx.logHistory(ID, `Applied the ${nameOf(found)}: ${lines.join('; ')}`, req.user)

    // the result now belongs to the values it produced: a later edit makes it Outdated
    const after = await db.run(SELECT.from(Fields).columns('lineNo', 'name', 'value').where({ document_ID: ID }))
    await db.run(UPDATE(Docs, ID).with({
      agentResult: JSON.stringify({ ...result, fingerprint: fingerprint(after, { sapSupplier }), decision: decisionBy(req.user, 'Applied', applied) })
    }))
    ctx.log.info(`document ${ID}: ${nameOf(found)} applied by ${req.user.id}`)

    // the SAP check again; Submit stays the person's own next step
    try { await ctx.runValidation(ID, pickTarget()) } catch (e) { ctx.log.warn(`document ${ID}: validation after applying a suggestion failed: ${e.message}`) }
    return documentStatusOf(ID)
  })

  srv.on('dismissAgentProposal', Documents, async req => {
    const ID = idOf(req)
    const found = await proposalOf(req, ID, 'dismissed')
    if (!found) return
    const { result, proposal } = found
    const done = await db.run(UPDATE(Docs).where({ ID, agentStatus: 'Proposed' }).with({
      agentStatus: 'Dismissed',
      agentResult: JSON.stringify({ ...result, decision: decisionBy(req.user, 'Dismissed') }),
      agentAt: new Date().toISOString()
    }))
    if (!done) return req.error(409, 'This suggestion was just applied or dismissed.')
    await ctx.logHistory(ID, `Dismissed the ${nameOf(found)}: ${proposal.summary || ''}`.trim(), req.user)
    return documentStatusOf(ID)
  })

  const recover = () => agent.recoverLost().catch(e => ctx.log.warn('AI check recovery failed: ' + e.message))
  recover()
  setInterval(recover, 60 * 1000).unref()

  return { documentStatusOf }
}
