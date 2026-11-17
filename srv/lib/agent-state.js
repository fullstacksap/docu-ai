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
 *   stepText(entry, kind)                  one lookup of the trace as a sentence, for the "AI check" panel
 *   submitNote(doc, { env, target })       what Submit will do, from the deployment's submit mode (park | post)
 *
 * Pure: no database, no network. The handler (srv/handlers/agent.js) reads the rows and hands them in.
 */
const crypto = require('crypto')
const llm = require('./llm-client')
const s4config = require('./s4-config')
const strict = require('./strict')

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
const clip = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n)
const partyKind = docType => (docType === 'purchaseOrder' || docType === 'paymentAdvice' ? 'customer' : 'supplier')

// ---- the lookups as readable steps ---------------------------------------------------------------
// One sentence per lookup, written here from the tool, its arguments and the one-line summary the tool wrote
// (agent-tools.js traceEntry). Never from the model's text. A step of the rules-based check brings its own text.
const arg = v => (v == null || v === '' ? '?' : clip(v, 100))
const DOES = {
  searchParties: (a, k) => `Searched the SAP ${k}s for "${arg(a.text)}"`,
  findParties: (a, k) => `Looked for the SAP ${k} matched to "${arg(a.name)}"`,
  getParty: (a, k) => `Read SAP ${k} ${arg(a.number)}`,
  getPurchaseOrder: a => `Read purchase order ${arg(a.number)}`,
  findOpenPurchaseOrders: a => `Listed the open purchase orders of supplier ${arg(a.supplier)}`,
  findInvoice: a => `Looked in SAP for invoice ${arg(a.reference)} of supplier ${arg(a.supplier)}`,
  findSalesOrder: a => `Looked in SAP for the sales order ${arg(a.reference)} of customer ${arg(a.customer)}`,
  customerMaterials: a => `Read the materials customer ${arg(a.customer)} ordered before`,
  preparePayment: a => a.customer ? `Matched the payment to the open SAP items of customer ${arg(a.customer)}` : 'Matched the payment to the open SAP items'
}
/** One trace entry as a sentence: "Read SAP supplier 100010: Domestic MY Supplier 1, not blocked". */
function stepText (entry, kind = 'supplier') {
  if (entry.text) return clip(entry.text, 300)
  const does = DOES[entry.tool] ? DOES[entry.tool](entry.args || {}, kind) : `Asked for "${arg(entry.tool)}"`
  // the tools' summaries start with the number the sentence already names ("100010: ...", "PO 4500000174: ...")
  const key = entry.args && (entry.args.number || entry.args.supplier)
  let said = clip(entry.summary, 200)
  if (key && (said.startsWith(`${key}: `) || said.startsWith(`PO ${key}: `))) said = said.slice(said.indexOf(': ') + 2)
  if (entry.ok === false) return `${does}: failed${said ? ': ' + said : ''}`
  return said ? `${does}: ${said}` : does
}

// ---- a proposal, as the panel shows it -------------------------------------------------------------
function labelOf (fields, name, lineNo) {
  const f = (fields || []).find(x => (Number(x.lineNo) || 0) === lineNo && x.name === name)
  const label = (f && f.label) || name
  return lineNo ? `${label} (line ${lineNo})` : label
}
/** The changes of a proposal: what, its label, the value before and after. A supplier change has no field. */
function changesOf (changes, fields, kind) {
  return (changes || []).map(c => {
    const lineNo = Number(c.lineNo) || 0
    return c.kind === 'setSupplier'
      ? { kind: 'setSupplier', field: null, label: `SAP ${kind}`, lineNo: 0, from: c.from ?? null, to: c.supplier ?? c.to ?? null, toName: c.toName ?? null }
      : { kind: 'setField', field: c.field || null, label: labelOf(fields, c.field, lineNo), lineNo, from: c.from ?? null, to: c.to ?? null, toName: null }
  })
}
function suggestionOf (proposal, fields, kind) {
  const after = proposal.after || {}
  // results stored before the dry run kept its messages have the codes only
  const remaining = Array.isArray(after.remaining)
    ? after.remaining.map(r => ({ code: r.code || null, severity: r.severity || null, message: r.message || null }))
    : (after.remainingCodes || []).map(code => ({ code, severity: null, message: null }))
  return {
    summary: String(proposal.summary || ''),
    wouldPass: after.valid === true,
    reason: proposal.reason ? String(proposal.reason) : null,
    changes: changesOf(proposal.changes, fields, kind),
    remaining
  }
}
/** Who applied or dismissed it, and what was applied. The name only: the user id stays in agentResult and History. */
const decisionOf = (d, fields, kind) => d && d.action
  ? { action: d.action, byName: d.byName || null, at: d.at || null, changes: changesOf(d.changes, fields, kind) }
  : null

const NONE = {
  status: null, note: null, checkedAt: null, source: null, fingerprint: null, explanations: [], suggestion: null,
  steps: [], decision: null, canApply: false, canDismiss: false, canCheckAgain: false, ai: null
}
// "Check again" (checkDocument): offered when a person asking again can change something
const AGAIN = ['Failed', 'Outdated', 'Dismissed']

const explanationsOf = list => (list || []).map(e => ({ issueCode: e.issueCode || null, text: String(e.text || '') }))
const stepsOf = (trace, kind) => (trace || []).map((e, i) => ({ step: Number(e.step) || i + 1, text: stepText(e, kind), ok: e.ok !== false, ms: e.ms ?? null }))

/**
 * Which proposal of a stored result a person may apply: the exact check's (agentResult.proposal), or else the model's
 * part (agentResult.ai.proposal). { proposal, byAi } or null. A result of the model alone keeps its proposal at the top.
 */
function proposalOf (result) {
  if (!result) return null
  if (result.proposal) return { proposal: result.proposal, byAi: result.source !== 'rules' }
  if (result.source === 'rules' && result.ai?.proposal) return { proposal: result.ai.proposal, byAi: true }
  return null
}

/**
 * The aiCheck part of DocumentStatus. source: 'ai' (the model alone) or 'rules' (the exact check, agent-rules.js: it
 * needs no model, so its result is shown also when the AI is off). What the model added to an exact check is the
 * separate part `ai` ({ status, note, checkedAt, explanations, suggestion, steps }), null while the AI is off.
 * Every field is always there.
 */
function aiCheckOf (doc, fields, env) {
  const off = availability(env)
  const result = parse(doc.agentResult) || {}
  const source = result.source === 'rules' ? 'rules' : 'ai'
  if (!off.on && !(doc.agentStatus && source === 'rules')) return { ...NONE, status: 'Off', note: off.note }

  const kind = partyKind(doc.docType)
  const pausedNote = off.on && llm.paused() ? 'The AI model is not available right now. The AI check runs again when it is.' : null
  const note = off.on ? pausedNote : off.note
  // the document can still be changed and checked: postable, extracted, not sent
  const open = POSTABLE.includes(doc.docType || 'invoice') && ACTIVE.includes(doc.status) && !doc.submittedRef
  if (!doc.agentStatus) return { ...NONE, note }
  if (doc.agentStatus === 'Running') return { ...NONE, status: 'Running', source, note }

  // what the model added to the exact check: shown only while the AI check is on
  const part = source === 'rules' && result.ai && off.on ? result.ai : null
  const ai = part
    ? { status: part.status || null, note: part.status === 'Failed' ? (part.error || 'The AI check did not finish.') : pausedNote, checkedAt: part.at || doc.agentAt || null, explanations: explanationsOf(part.explanations), suggestion: null, steps: stepsOf(part.trace, kind) }
    : null
  const base = {
    ...NONE,
    status: doc.agentStatus,
    note,
    checkedAt: doc.agentAt || null,
    source,
    fingerprint: result.fingerprint || null,
    explanations: explanationsOf(result.explanations),
    steps: stepsOf(result.trace, kind),
    decision: decisionOf(result.decision, fields, kind),
    ai
  }
  // Check again: when a person asking can change something. The exact check runs without a model, so its result can
  // be checked again also while the AI is off; the model's part only while it is on
  const again = status => ({ canCheckAgain: open && ((AGAIN.includes(status) && (off.on || source === 'rules')) || part?.status === 'Failed') })
  if (doc.agentStatus === 'Failed') return { ...base, note: result.error || (source === 'rules' ? 'The exact check did not finish.' : 'The AI check did not finish.'), ...again('Failed') }

  // about other values than the document has now: kept for the record, its proposal not shown
  if (result.fingerprint && result.fingerprint !== fingerprint(fields, { sapSupplier: doc.sapSupplier })) {
    const what = source === 'rules' ? 'check' : 'AI check'
    return { ...base, status: 'Outdated', note: `The fields changed after this ${what}. It runs again with the next SAP check.`, ai: ai && { ...ai, suggestion: null }, ...again('Outdated') }
  }
  const p = doc.agentStatus === 'Proposed' ? proposalOf(result) : null
  if (p && !p.byAi) return { ...base, suggestion: suggestionOf(p.proposal, fields, kind), canApply: open, canDismiss: open }
  if (p && p.byAi && source === 'rules') {
    // the model's proposal on top of an exact check: in its own part, and only while the AI check is on
    if (!ai) return { ...base, status: 'Explained', ...again('Explained') }
    return { ...base, ai: { ...ai, suggestion: suggestionOf(p.proposal, fields, kind) }, canApply: open, canDismiss: open }
  }
  if (p) return { ...base, suggestion: suggestionOf(p.proposal, fields, kind), canApply: open, canDismiss: open }
  return { ...base, ...again(doc.agentStatus) }
}

// ---- what Submit will do ---------------------------------------------------------------------------
// Read from the deployment's settings (S4_<TARGET>_SUBMIT_MODE / S4_SUBMIT_MODE, srv/lib/s4-config.js), never fixed text.
function submitNote (doc, { env = process.env, target } = {}) {
  const docType = doc.docType || 'invoice'
  if (!POSTABLE.includes(docType) || doc.submittedRef || doc.status === 'Submitted') return null
  if (s4config.mode(env) === 'mock') {
    return strict.on(env) ? 'Submit is not possible here: no SAP system is connected.' : 'Submit sends this to the demo SAP: no SAP system is connected.'
  }
  if (docType === 'purchaseOrder') return 'Submit will create a sales order in SAP.'
  if (docType === 'paymentAdvice') return 'Submit will post the incoming payment in SAP.'
  const mode = s4config.settings(target || doc.validationTarget || 'Grow', env).mode
  return `Submit will ${mode === 'post' ? 'post' : 'park'} this invoice in SAP.`
}

/**
 * The DocumentStatus shape. Every field is always there: null or an empty list rather than a missing field.
 * doc: a row of ReviewService.Documents (with stage and flaggedCount); fields: its ExtractedFields rows (with label).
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
    sapReference: doc.submittedRef || null,
    submitNote: submitNote(doc, { env, target })
  }
}

module.exports = { fingerprint, availability, documentStatus, stepText, changesOf, submitNote, proposalOf }
