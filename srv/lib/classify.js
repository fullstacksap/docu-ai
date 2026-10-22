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
// Rule scoring
// ---------------------------------------------------------------------------
//
// Each type gets a score from three kinds of evidence:
//   1. Title: a short line in the first TITLE_ZONE_LINES lines that is (or ends with)
//      the document's name, e.g. "TAX INVOICE" or "Acme Ltd  Purchase Order No. 4500...".
//      Worth TITLE_BONUS, scaled down a little when it is not in the first few lines.
//   2. Body phrases: weighted, each counted ONCE however often it appears, so a payment
//      advice listing 20 invoices does not become "very invoice-like".
//   3. Negative signals: phrases that argue against a type (e.g. "remittance advice"
//      subtracts from invoice), plus rival titles (a clear "Purchase Order" title
//      subtracts from the other two types).
//
// Confidence = evidence * separation:
//   evidence   = min(1, topScore / EVIDENCE_FULL)           how much we saw
//   separation = min(1, (top - second) / SEPARATION_FULL)   how clearly it beats the runner-up
// Both must be high for a confident call, so a weak but unopposed match and a strong
// but tied match each end up below ACCEPT_THRESHOLD and go to `Needs type`.

const TYPES = ['invoice', 'purchaseOrder', 'paymentAdvice'];

const TITLE_ZONE_LINES = 10;
const TITLE_MAX_CHARS = 70;
const TITLE_BONUS = 8;
const TITLE_BONUS_LOWER_ZONE = 0.75; // multiplier for lines 5..10
const RIVAL_TITLE_PENALTY = 4;       // another of our types has a clear title
const OTHER_DOC_TITLE_PENALTY = 6;   // title names a document type we do not handle
const EVIDENCE_FULL = 12;
const SEPARATION_FULL = 8;

// A trailing reference like "no. 4500088210" or "# INV-12" is allowed after a title.
const REF = '(?:\\s*(?:no\\.?|number|#)\\s*[:.]?\\s*[a-z0-9\\-\\/]+)?';
// Up to ~40 chars of company name may precede the title on the same line.
const LEAD = '(?:.{0,40}\\s)?';

const TITLE_RE = {
  invoice: new RegExp(`^${LEAD}(?:(?:tax|commercial|supplier|vendor|proforma)\\s+)?invoice${REF}$`),
  purchaseOrder: new RegExp(`^${LEAD}purchase order(?:\\s+(?:request|confirmation))?${REF}$`),
  paymentAdvice: new RegExp(`^${LEAD}(?:payment|remittance) advice(?:\\s+note)?$`),
};

// Titles of documents that look similar but are none of our three types.
const OTHER_DOC_TITLE_RE = new RegExp(
  `^${LEAD}(?:delivery note|delivery order|packing list|packing slip|quotation|quote|` +
    `statement of account|account statement|receipt|goods receipt|sales order|order confirmation)${REF}$`,
);

// [regex, weight]. Matched against the lowercased page text (lines joined by \n).
const POSITIVE = {
  invoice: [
    [/\binvoice\s*(?:no\b|number\b|#|date\b|id\b)|\bdate of invoice\b/, 3],
    [/\btax invoice\b/, 2],
    [/\b(?:due date|payment due|amount due|balance due|total due|amount payable|total payable|payable amount)\b/, 2],
    [/\b(?:sub ?total|net amount|total excl\w*)\b/, 1],
    [/\b(?:gst|vat|sst|sales tax|tax amount)\b|\btax \(?\d/, 1],
    [/\b(?:bill(?:ed)? to|invoiced to|sold to)\b/, 1.5],
    [/\bpayment terms?\b/, 1],
    [/\b(?:bank details|bank account|account (?:name|no))\b/, 1],
  ],
  purchaseOrder: [
    [/\bpurchase order\b|\bp\.?o\.? (?:no|number|#)/, 1.5],
    [/\b(?:order date|date of order|order no\b|order number|order #)/, 2],
    [/\b(?:ship(?:ping)?[- ]to|deliver to|delivery address)\b/, 1.5],
    [/\b(?:requested delivery|expected delivery|delivery date|delivery terms|incoterms)\b/, 2.5],
    [/\b(?:buyer|purchaser|ordered by|procurement)\b/, 2],
    [/\b(?:we hereby order|hereby order|please (?:deliver|supply|ship)|kindly (?:deliver|supply))\b/, 3],
    [/\b(?:authori[sz]ed by|approved by)\b/, 1],
    [/\b(?:acknowledge|confirm) (?:receipt|this order)\b/, 1.5],
    [/\bvendor (?:no|number|id)\b/, 1],
  ],
  paymentAdvice: [
    [/\b(?:payment|remittance) advice\b/, 3],
    [/\b(?:payment date|date of payment|value date|paid on|date paid)\b/, 3],
    [/\b(?:amount paid|payment amount|total payment|net payment|paid amount|amount remitted)\b/, 3],
    [/\b(?:remittance|remitted|remitter)\b/, 1.5],
    [/\b(?:bank transfer|eft|ibg|telegraphic|giro|swift|payment ref(?:erence)?|transaction ref(?:erence)?|transfer ref(?:erence)?)\b/, 1.5],
    [/\b(?:paid to|payee|beneficiary|payer)\b/, 2.5],
    [/\b(?:we have paid|has been paid|have been paid|has been settled|have been settled|been made to your account|settled documents?|following invoices|paid the following|invoices? paid)\b/, 3],
    [/\b(?:withholding tax|wht|discount taken)\b/, 1],
  ],
};

const NEGATIVE = {
  invoice: [
    [/\b(?:payment|remittance) advice\b/, -4],
    [/\bremittance\b/, -2],
    [/\b(?:amount paid|payment amount|payee|beneficiary|remitter|paid to|paid on|payment date|value date)\b/, -2],
    [/\b(?:we hereby order|please deliver|please supply|requested delivery|expected delivery|incoterms|buyer|purchaser|ordered by)\b/, -3],
  ],
  purchaseOrder: [
    [/\binvoice\s*(?:no\b|number\b|#|date\b)|\btax invoice\b/, -3],
    [/\b(?:due date|amount due|balance due|amount payable|total due)\b/, -2],
    [/\b(?:payment|remittance) advice\b/, -4],
  ],
  paymentAdvice: [
    [/\b(?:we hereby order|please deliver|please supply|requested delivery|incoterms|ship[- ]to)\b/, -2],
    [/\b(?:due date|amount due|balance due)\b/, -1],
  ],
};

// A remittance-style table: 2+ lines like "Invoice GL-77120   2,734.80".
const PAID_DOC_LINE_RE = /^(?:invoice|inv|doc(?:ument)?)\b[\s\w\-\/.#]*\s[\d,]+\.\d{2}$/;

function titleBonusFor(type, lines) {
  const zone = lines.slice(0, TITLE_ZONE_LINES);
  for (let i = 0; i < zone.length; i++) {
    const line = zone[i].toLowerCase();
    if (line.length <= TITLE_MAX_CHARS && TITLE_RE[type].test(line)) {
      return i < 4 ? TITLE_BONUS : TITLE_BONUS * TITLE_BONUS_LOWER_ZONE;
    }
  }
  return 0;
}

function hasOtherDocTitle(lines) {
  return lines
    .slice(0, TITLE_ZONE_LINES)
    .some((l) => l.length <= TITLE_MAX_CHARS && OTHER_DOC_TITLE_RE.test(l.toLowerCase()));
}

/** Pure function: lines -> per-type scores plus the pieces that explain them. */
function scoreLines(lines) {
  const text = lines.join('\n').toLowerCase();
  const titles = {};
  const scores = {};
  for (const t of TYPES) titles[t] = titleBonusFor(t, lines);
  const otherTitle = hasOtherDocTitle(lines);
  const paidDocLines = lines.filter((l) => PAID_DOC_LINE_RE.test(l.toLowerCase())).length;

  for (const t of TYPES) {
    let s = titles[t];
    for (const [re, w] of POSITIVE[t]) if (re.test(text)) s += w;
    for (const [re, w] of NEGATIVE[t]) if (re.test(text)) s += w;
    if (t === 'paymentAdvice' && paidDocLines >= 2) s += 2.5;
    const rivalTitle = TYPES.some((o) => o !== t && titles[o] > 0);
    if (rivalTitle && titles[t] === 0) s -= RIVAL_TITLE_PENALTY;
    if (otherTitle) s -= OTHER_DOC_TITLE_PENALTY;
    scores[t] = Math.max(0, s);
  }
  return { scores, titles, otherTitle };
}

function classifyLines(lines) {
  const { scores, otherTitle } = scoreLines(lines);
  const ranked = TYPES.slice().sort((a, b) => scores[b] - scores[a]);
  const top = scores[ranked[0]];
  const second = scores[ranked[1]];

  // The page announces itself as a document type we do not handle (delivery note,
  // statement of account, ...). Never auto-accept and do not suggest one of ours:
  // a person decides, via `Needs type`.
  if (otherTitle) {
    return { docType: null, confidence: 0, method: 'rules', reason: 'other_document_type' };
  }
  if (top <= 0) {
    return { docType: null, confidence: 0, method: 'rules', reason: 'no_match' };
  }

  const evidence = Math.min(1, top / EVIDENCE_FULL);
  const separation = Math.min(1, (top - second) / SEPARATION_FULL);
  const confidence = Math.round(evidence * separation * 1000) / 1000;

  if (confidence >= ACCEPT_THRESHOLD) {
    return { docType: ranked[0], confidence, method: 'rules' };
  }
  // Below the threshold: no docType (contract), but keep the best guess so the UI
  // can preselect it in the Needs type picker.
  return { docType: null, confidence, method: 'rules', reason: 'low_confidence', suggestion: ranked[0] };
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

module.exports = {
  classify,
  ACCEPT_THRESHOLD,
  _internal: { extractPage1Lines, hasTextLayer, scoreLines, classifyLines },
};
