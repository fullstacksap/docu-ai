'use strict'
/**
 * What the checking agent has to say about one document, as the outside sees it (docs/agent-plan.md, section 6a):
 *
 *   fingerprint(fields, { sapSupplier })   a hash of the document's values: every extracted field's final value, and the
 *                                          SAP supplier / customer picked. Stored with the AI result (agentResult);
 *                                          when it no longer matches, the result is about other values: "Outdated",
 *                                          and its proposal is not shown.
 *   availability(env)                      is the AI check switched on here, and if not, why
 *   documentStatus(doc, fields, env)       the DocumentStatus shape of getDocumentStatus / checkDocument
 *
 * Pure: no database, no network. The handler (srv/handlers/agent.js) reads the rows and hands them in.
 */
const crypto = require('crypto')
const llm = require('./llm-client')

const POSTABLE = ['invoice', 'purchaseOrder', 'paymentAdvice']
const ACTIVE = ['Extracted', 'Reviewed']

/**
 * The values only: confidence, "reviewed" and positions are not values and do not change it.
 * The SAP supplier picked counts, because a proposal is about which partner the document goes to.
 */
function fingerprint (fields, { sapSupplier } = {}) {
  const values = (fields || [])
    .map(f => [Number(f.lineNo) || 0, String(f.name || ''), f.value == null ? null : String(f.value)])
    .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  return crypto.createHash('sha256').update(JSON.stringify({ values, sapSupplier: sapSupplier || null })).digest('hex')
}

/**
 * { on: true } or { on: false, note }. On means: not switched off for this system, and our own model on SAP AI Core
 * is configured (decision D25: the agent never sends document data to an external service). The scripted model of
 * the tests counts as our own. Whether the model is reachable right now is another question (paused()).
 */
function availability (env = process.env) {
  if (String(env.AGENT_ENABLED || '').toLowerCase() === 'false') return { on: false, note: 'The AI check is switched off on this system (AGENT_ENABLED=false). The SAP check still runs.' }
  const provider = llm.provider(env)
  if (provider === 'aicore' || provider === 'scripted') return { on: true }
  if (provider === 'openai') return { on: false, note: 'The AI check only uses our own AI model on SAP AI Core, and none is configured here. The SAP check still runs.' }
  return { on: false, note: 'No AI model is configured on this system, so there is no AI check. The SAP check still runs.' }
}

const parse = text => { if (!text) return null; try { return JSON.parse(text) } catch { return null } }

function aiCheckOf (doc, fields, env) {
  const off = availability(env)
  const none = { status: null, note: null, checkedAt: null, explanations: [], suggestion: null }
  if (!off.on) return { ...none, status: 'Off', note: off.note }
  const pausedNote = llm.paused() ? 'The AI model is not available right now. The AI check runs again when it is.' : null
  if (!doc.agentStatus) return { ...none, note: pausedNote }
  if (doc.agentStatus === 'Running') return { ...none, status: 'Running', note: pausedNote }

  const result = parse(doc.agentResult) || {}
  const explanations = (result.explanations || []).map(e => ({ issueCode: e.issueCode || null, text: String(e.text || '') }))
  const base = { status: doc.agentStatus, note: pausedNote, checkedAt: doc.agentAt || null, explanations, suggestion: null }
  if (doc.agentStatus === 'Failed') return { ...base, note: result.error || 'The AI check did not finish.' }

  // about other values than the document has now: kept for the record, its proposal not shown
  if (result.fingerprint && result.fingerprint !== fingerprint(fields, { sapSupplier: doc.sapSupplier })) {
    return { ...base, status: 'Outdated', note: 'The fields changed after this AI check. It runs again with the next SAP check.' }
  }
  if (doc.agentStatus === 'Proposed' && result.proposal) {
    return { ...base, suggestion: { summary: String(result.proposal.summary || ''), wouldPass: result.proposal.after?.valid === true } }
  }
  return base
}

/**
 * The DocumentStatus shape. Every field is always there: null or an empty list rather than a missing field.
 * doc: a row of ReviewService.Documents (with stage and flaggedCount); fields: its ExtractedFields rows.
 */
function documentStatus (doc, fields, { env = process.env, target } = {}) {
  const issues = parse(doc.validationIssues) || []
  const postable = POSTABLE.includes(doc.docType || 'invoice')
  const result = postable && doc.validationStatus ? doc.validationStatus : 'NotChecked'
  return {
    documentId: doc.ID,
    fileName: doc.fileName || null,
    docType: doc.docType || null,
    status: doc.status || null,
    stage: doc.stage || null,
    target: doc.validationTarget || target || null,
    check: {
      result,
      checkedAt: result === 'NotChecked' ? null : doc.validatedAt || null,
      problems: result === 'NotChecked' ? [] : issues.map(i => ({ field: i.field || null, severity: i.severity, code: i.code, message: i.message, source: i.source || null }))
    },
    aiCheck: aiCheckOf(doc, fields, env),
    // what Submit would say now: a postable document, checked and valid, nothing flagged, not sent yet
    readyToSubmit: postable && ACTIVE.includes(doc.status) && doc.validationStatus === 'Valid' && !doc.submittedRef && !(doc.flaggedCount > 0),
    sapReference: doc.submittedRef || null
  }
}

module.exports = { fingerprint, availability, documentStatus }
