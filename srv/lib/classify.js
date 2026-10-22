'use strict';

/**
 * Document type classifier (AI 3). Contract: CONTRACT.md section 2.
 *
 * classify(pdfBuffer) -> Promise<{
 *   docType: 'invoice' | 'purchaseOrder' | 'paymentAdvice' | null,
 *   confidence: number,            // 0..1
 *   method: 'rules' | 'llm' | 'none',
 *   reason?: string
 * }>
 *
 * Never throws: an unreadable PDF resolves to { docType: null, method: 'none',
 * reason: 'parse_error' } so the pipeline can route it to `Needs type`.
 *
 * Only page 1 is read. No network, no database.
 */

const ACCEPT_THRESHOLD = 0.8; // inclusive, see contract
const MIN_TEXT_CHARS = 30;    // fewer letters/digits than this on page 1 = no text layer (scan or blank)
const LINE_Y_TOLERANCE = 3;   // PDF units; text items closer than this share a line

// ---------------------------------------------------------------------------
// Text extraction (page 1 only)
// ---------------------------------------------------------------------------

let pdfjsPromise;
function loadPdfjs() {
  // pdfjs-dist is ESM-only; this project is CommonJS, so load it dynamically.
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

function cleanLine(s) {
  return s.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/**
 * Returns page 1 as an array of non-empty lines, top to bottom.
 * Items are sorted by position instead of trusting content-stream order, because
 * generators often write text in arbitrary order and the title position matters.
 */
async function extractPage1Lines(pdfBuffer) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    isEvalSupported: false, // untrusted input: never allow eval-based font code
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  try {
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    const items = [];
    for (const it of content.items) {
      if (typeof it.str !== 'string' || !it.str.trim()) continue;
      items.push({ str: it.str, x: it.transform[4], y: it.transform[5] });
    }
    items.sort((a, b) => b.y - a.y || a.x - b.x); // top first (PDF origin is bottom-left)

    const rows = [];
    for (const it of items) {
      const row = rows[rows.length - 1];
      if (row && Math.abs(row.y - it.y) <= LINE_Y_TOLERANCE) row.items.push(it);
      else rows.push({ y: it.y, items: [it] });
    }
    return rows
      .map((r) => cleanLine(r.items.sort((a, b) => a.x - b.x).map((i) => i.str).join(' ')))
      .filter(Boolean);
  } finally {
    await doc.destroy();
  }
}

function hasTextLayer(lines) {
  const chars = lines.join('').replace(/[^\p{L}\p{N}]/gu, '').length;
  return chars >= MIN_TEXT_CHARS;
}

// ---------------------------------------------------------------------------
// Scoring (filled in by the next commit)
// ---------------------------------------------------------------------------

function classifyLines(/* lines */) {
  return { docType: null, confidence: 0, method: 'rules', reason: 'not_scored' };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function classify(pdfBuffer) {
  let lines;
  try {
    lines = await extractPage1Lines(pdfBuffer);
  } catch (e) {
    return { docType: null, confidence: 0, method: 'none', reason: 'parse_error' };
  }
  if (!hasTextLayer(lines)) {
    return { docType: null, confidence: 0, method: 'none', reason: 'no_text_layer' };
  }
  return classifyLines(lines);
}

module.exports = { classify, ACCEPT_THRESHOLD, _internal: { extractPage1Lines, hasTextLayer, classifyLines } };
