'use strict'
// Fake classifier for tests (CLASSIFY_ENABLED=1 CLASSIFY_MODULE=test/fake-classify.js). Decides by a marker in the file bytes.
exports.classify = async buf => {
  const t = buf.toString('latin1')
  if (t.includes('MARK_PO')) return { docType: 'purchaseOrder', confidence: 0.95, method: 'rules' }
  if (t.includes('MARK_ADVICE')) return { docType: 'paymentAdvice', confidence: 0.8, method: 'rules' }
  if (t.includes('MARK_UNSURE')) return { docType: null, suggestion: 'invoice', confidence: 0.79, method: 'llm', reason: 'unsure' }
  if (t.includes('MARK_SCAN')) return { docType: null, confidence: 0, method: 'none', reason: 'no text layer' }
  return { docType: 'invoice', confidence: 0.9, method: 'rules' }
}