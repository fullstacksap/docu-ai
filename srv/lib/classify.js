'use strict';

/**
 * STUB (AI 3, step 1). Matches the contract in CONTRACT.md section 2.
 *
 * classify(pdfBuffer) -> Promise<{
 *   docType: 'invoice' | 'purchaseOrder' | 'paymentAdvice' | null,
 *   confidence: number,            // 0..1
 *   method: 'rules' | 'llm' | 'none',
 *   reason?: string
 * }>
 *
 * Always async, so callers can `await` it now and the real version
 * (PDF parsing, optional LLM call) needs no call-site change.
 */
async function classify(/* pdfBuffer */) {
  return { docType: null, confidence: 0, method: 'none' };
}

module.exports = { classify };
