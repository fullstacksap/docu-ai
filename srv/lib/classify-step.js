'use strict'
/**
 * The classification step of runExtraction. Wraps srv/lib/classify.js (AI 3's file) so the pipeline never
 * can be switched off.
 *   CLASSIFY_ENABLED  ON by default: every document is extracted with the schema of its own type.
 *                     0 | false | off | no switches it off (then every document is treated as an invoice).
 *   CLASSIFY_MODULE   tests only: path (from the repo root) of a fake classifier module
 * Accept at confidence >= 0.8 (inclusive) and a supported type; anything else, a classifier error or a
 * missing text layer (method 'none') means Needs type.
 */
const path = require('path')

const THRESHOLD = 0.8
const TYPES = ['invoice', 'purchaseOrder', 'paymentAdvice']
const enabled = () => !/^(0|false|off|no)$/i.test(String(process.env.CLASSIFY_ENABLED || '').trim())
const loadClassify = () => require(process.env.CLASSIFY_MODULE ? path.resolve(process.cwd(), process.env.CLASSIFY_MODULE) : './classify').classify

/** @returns {Promise<{ran:boolean, needsType:boolean, docType?:string|null, suggestedType?:string|null, classifyConfidence?:number, classifyMethod?:string, reason?:string}>} */
async function classifyDocument (buffer, deps = {}) {
  if (!enabled()) return { ran: false, needsType: false, docType: 'invoice' }
  let r
  try {
    r = await (deps.classify || loadClassify())(buffer)
  } catch (e) {
    r = { docType: null, confidence: 0, method: 'none', reason: `classifier error: ${e.message}` }
  }
  r = r || {}
  const n = Number(r.confidence)
  const classifyConfidence = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0
  const acceptedType = TYPES.includes(r.docType) ? r.docType : null
  const suggestedType = acceptedType || (TYPES.includes(r.suggestion) ? r.suggestion : null)
  const classifyMethod = ['rules', 'llm', 'none'].includes(r.method) ? r.method : 'none'
  const accepted = !!acceptedType && classifyConfidence >= THRESHOLD
  return { ran: true, needsType: !accepted, docType: accepted ? acceptedType : null, suggestedType, classifyConfidence, classifyMethod, reason: r.reason }
}

module.exports = { classifyDocument, THRESHOLD, TYPES, enabled }
