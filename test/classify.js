'use strict';

/**
 * Plain-node test for srv/lib/classify.js (run: node test/classify.js).
 *
 * Walks test-data/pdfs/<folder>/*.pdf. Folder name = expected result:
 *   invoice | purchaseOrder | paymentAdvice -> classify() must return that docType
 *                                              with confidence >= ACCEPT_THRESHOLD
 *   negative                                -> docType must be null (goes to `Needs type`)
 * Any PDF you drop into these folders is picked up automatically.
 *
 * No network, no database, no DOX.
 */

const fs = require('fs');
const path = require('path');
const { classify, ACCEPT_THRESHOLD } = require('../srv/lib/classify');

const ROOT = path.join(__dirname, '..', 'test-data', 'pdfs');
const TYPE_FOLDERS = ['invoice', 'purchaseOrder', 'paymentAdvice'];

// Extra expectations for specific negatives (by file name).
const NEGATIVE_REASON = {
  'invoice-C.pdf': 'no_text_layer',                              // blank page
  'synthetic_scan_invoice_image_only.pdf': 'no_text_layer',      // image-only scan
  'synthetic_delivery_note_ambiguous.pdf': 'other_document_type',
  'synthetic_statement_of_account.pdf': 'other_document_type',
};
// Negatives where the best guess should still be offered to the UI as a suggestion.
const NEGATIVE_SUGGESTION = {
  // A real invoice with no "invoice" wording anywhere: unclear, but the guess is useful.
  'synthetic_invoice_without_invoice_word.pdf': 'invoice',
  // A real PO without a title line. Scores 0.792, just under the 0.8 cut-off. Kept as a
  // documented edge case: it is NOT tuned to pass, because that would only fit the fixture.
  'synthetic_po_without_title_word.pdf': 'purchaseOrder',
};

let checks = 0;
const failures = [];
function check(label, cond, detail) {
  checks++;
  if (!cond) failures.push(`${label}${detail ? '  -> ' + detail : ''}`);
}

function pdfsIn(folder) {
  const dir = path.join(ROOT, folder);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.pdf')).sort();
}

(async () => {
  const rows = [];

  // 1. One assertion set per sample PDF.
  for (const folder of [...TYPE_FOLDERS, 'negative']) {
    const files = pdfsIn(folder);
    check(`folder ${folder} has at least one PDF`, files.length > 0);
    for (const file of files) {
      const label = `${folder}/${file}`;
      const res = await classify(fs.readFileSync(path.join(ROOT, folder, file)));
      rows.push([label, res.docType, res.confidence, res.reason || '', res.suggestion || '']);

      // Contract shape.
      check(`${label}: has contract fields`,
        'docType' in res && typeof res.confidence === 'number' && ['rules', 'llm', 'none'].includes(res.method),
        JSON.stringify(res));
      check(`${label}: confidence within 0..1`, res.confidence >= 0 && res.confidence <= 1, String(res.confidence));

      if (TYPE_FOLDERS.includes(folder)) {
        check(`${label}: docType is ${folder}`, res.docType === folder, `got ${res.docType} (${res.reason || 'no reason'}, conf ${res.confidence})`);
        check(`${label}: confidence >= ${ACCEPT_THRESHOLD}`, res.confidence >= ACCEPT_THRESHOLD, String(res.confidence));
      } else {
        check(`${label}: docType is null`, res.docType === null, `got ${res.docType} (conf ${res.confidence})`);
        check(`${label}: below threshold`, res.confidence < ACCEPT_THRESHOLD, String(res.confidence));
        if (NEGATIVE_REASON[file]) {
          check(`${label}: reason is ${NEGATIVE_REASON[file]}`, res.reason === NEGATIVE_REASON[file], `got ${res.reason}`);
        }
        if (NEGATIVE_SUGGESTION[file]) {
          check(`${label}: suggestion is ${NEGATIVE_SUGGESTION[file]}`, res.suggestion === NEGATIVE_SUGGESTION[file], `got ${res.suggestion}`);
        }
      }
    }
  }

  // 2. Robustness: classify() never throws and reports why.
  for (const [name, buf] of [['empty buffer', Buffer.alloc(0)], ['not a pdf', Buffer.from('hello, this is not a pdf')]]) {
    let res, threw = false;
    try { res = await classify(buf); } catch (e) { threw = true; }
    check(`${name}: does not throw`, !threw);
    check(`${name}: docType null, method none, reason parse_error`,
      res && res.docType === null && res.method === 'none' && res.reason === 'parse_error', JSON.stringify(res));
  }

  // 3. Text extraction reads page 1 and returns lines top to bottom (title first).
  const internal = require('../srv/lib/classify')._internal;
  check('classify.js exports _internal.extractPage1Lines', !!(internal && internal.extractPage1Lines));
  if (internal && internal.extractPage1Lines) {
    const first = pdfsIn('invoice')[0];
    const lines = first ? await internal.extractPage1Lines(fs.readFileSync(path.join(ROOT, 'invoice', first))) : [];
    check('extractPage1Lines returns several non-empty lines', lines.length > 3 && lines[0].length > 0, JSON.stringify(lines.slice(0, 2)));
  }

  // ---- report ----
  const w = Math.max(...rows.map((r) => r[0].length));
  for (const [label, type, conf, reason, sugg] of rows) {
    console.log(`${label.padEnd(w)}  ${String(type).padEnd(14)} ${String(conf).padEnd(6)} ${reason}${sugg ? ' (suggest ' + sugg + ')' : ''}`);
  }
  console.log(`\n${checks - failures.length}/${checks} checks passed`);
  if (failures.length) {
    console.log('\nFAILED:');
    for (const f of failures) console.log(' - ' + f);
    process.exit(1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
