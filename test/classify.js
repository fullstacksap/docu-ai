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

  // 4. LLM fallback. All with a fake fetch: no network, no real key.
  const ENV = { LLM_API_KEY: 'test-key', LLM_BASE_URL: 'https://llm.example/v1/', LLM_MODEL: 'test-model' };
  const read = (folder, file) => fs.readFileSync(path.join(ROOT, folder, file));
  const UNSURE_PO = read('negative', 'synthetic_po_without_title_word.pdf');   // rules: 0.792, suggests purchaseOrder
  const UNSURE_INV = read('negative', 'synthetic_invoice_without_invoice_word.pdf'); // rules: 0.128, suggests invoice

  function fakeLlm(reply, { status = 200 } = {}) {
    const calls = [];
    const fn = async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      if (reply instanceof Error) throw reply;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => (typeof reply === 'function' ? reply() : { choices: [{ message: { content: reply } }] }),
      };
    };
    fn.calls = calls;
    return fn;
  }
  const json = (docType, confidence) => JSON.stringify({ docType, confidence });

  // 4a. Off unless configured: never calls fetch, rules result stands.
  for (const [name, env] of [['no env', {}], ['key only', { LLM_API_KEY: 'k' }], ['no key', { LLM_BASE_URL: 'u', LLM_MODEL: 'm' }]]) {
    const f = fakeLlm(json('invoice', 0.99));
    const r = await classify(UNSURE_INV, { env, fetchImpl: f });
    check(`LLM off (${name}): fetch not called`, f.calls.length === 0);
    check(`LLM off (${name}): rules result unchanged`, r.docType === null && r.method === 'rules' && r.reason === 'low_confidence', JSON.stringify(r));
  }

  // 4b. Not called when it should not be.
  for (const [name, buf] of [
    ['rules already confident', read('invoice', 'synthetic_invoice_tax_invoice.pdf')],
    ['no text layer (blank)', read('negative', 'invoice-C.pdf')],
    ['no text layer (scan)', read('negative', 'synthetic_scan_invoice_image_only.pdf')],
    ['other document type (delivery note)', read('negative', 'synthetic_delivery_note_ambiguous.pdf')],
    ['unreadable pdf', Buffer.from('nope')],
  ]) {
    const f = fakeLlm(json('invoice', 0.99));
    await classify(buf, { env: ENV, fetchImpl: f });
    check(`LLM not called: ${name}`, f.calls.length === 0);
  }

  // 4c. Valid answer is used; request shape and privacy.
  {
    const f = fakeLlm(json('invoice', 0.93));
    const r = await classify(UNSURE_INV, { env: ENV, fetchImpl: f });
    check('LLM valid answer accepted', r.docType === 'invoice' && r.method === 'llm' && r.confidence === 0.93, JSON.stringify(r));
    const c = f.calls[0];
    check('LLM request: URL is base + /chat/completions (no double slash)', c && c.url === 'https://llm.example/v1/chat/completions', c && c.url);
    check('LLM request: bearer key and model', c && c.init.headers.Authorization === 'Bearer test-key' && c.body.model === 'test-model');
    const sent = c.body.messages.map((m) => m.content).join('\n');
    check('LLM request: digits are masked (no real numbers leave)', !/[0-8]/.test(c.body.messages[1].content.replace(/page 1, digits masked/, '')), c.body.messages[1].content.slice(0, 120));
    check('LLM request: page text is present (words kept)', /northwind/i.test(sent));
    check('LLM request: closed label set in prompt', /unknown/.test(c.body.messages[0].content) && /paymentAdvice/.test(c.body.messages[0].content));
  }

  // 4d. Threshold is inclusive at exactly 0.8.
  {
    const at = await classify(UNSURE_INV, { env: ENV, fetchImpl: fakeLlm(json('invoice', 0.8)) });
    check('LLM confidence 0.8 is accepted (inclusive)', at.docType === 'invoice' && at.method === 'llm', JSON.stringify(at));
    const below = await classify(UNSURE_INV, { env: ENV, fetchImpl: fakeLlm(json('invoice', 0.79)) });
    check('LLM confidence 0.79 is not accepted, guess kept as suggestion',
      below.docType === null && below.suggestion === 'invoice' && below.reason === 'low_confidence', JSON.stringify(below));
    const clamp = await classify(UNSURE_INV, { env: ENV, fetchImpl: fakeLlm(json('invoice', 7)) });
    check('LLM confidence above 1 is clamped to 1', clamp.confidence === 1, JSON.stringify(clamp));
  }

  // 4e. Fenced JSON tolerated; everything else strict.
  {
    const fenced = await classify(UNSURE_INV, { env: ENV, fetchImpl: fakeLlm('```json\n' + json('invoice', 0.9) + '\n```') });
    check('LLM reply wrapped in one code fence is accepted', fenced.docType === 'invoice' && fenced.method === 'llm', JSON.stringify(fenced));
    const bad = {
      'prose around JSON': 'Sure! ' + json('invoice', 0.9),
      'label outside the closed set': json('quotation', 0.95),
      'confidence as string': '{"docType":"invoice","confidence":"0.9"}',
      'confidence missing': '{"docType":"invoice"}',
      'confidence NaN-like (null)': '{"docType":"invoice","confidence":null}',
      'array instead of object': '[{"docType":"invoice","confidence":0.9}]',
      'empty string': '',
      'not JSON': 'invoice',
    };
    for (const [name, reply] of Object.entries(bad)) {
      const r = await classify(UNSURE_INV, { env: ENV, fetchImpl: fakeLlm(reply) });
      check(`LLM bad reply rejected (${name})`, r.docType === null && r.method === 'rules' && r.reason === 'llm_failed' && r.suggestion === 'invoice', JSON.stringify(r));
    }
    for (const [name, f] of [
      ['HTTP 500', fakeLlm('x', { status: 500 })],
      ['network error / timeout', fakeLlm(new Error('boom'))],
      ['no choices', fakeLlm(() => ({ choices: [] }))],
      ['body is not an object', fakeLlm(() => null)],
    ]) {
      const r = await classify(UNSURE_INV, { env: ENV, fetchImpl: f });
      check(`LLM failure does not throw, rules result stands (${name})`, r.docType === null && r.method === 'rules' && r.reason === 'llm_failed', JSON.stringify(r));
    }
  }

  // 4f. "unknown" from the LLM means Needs type; rules guess is kept for the picker.
  {
    const r = await classify(UNSURE_INV, { env: ENV, fetchImpl: fakeLlm(json('unknown', 0.9)) });
    check('LLM says unknown -> docType null, rules suggestion kept', r.docType === null && r.suggestion === 'invoice', JSON.stringify(r));
  }

  // 4g. Rules and LLM disagree while the rules were fairly sure: do not pick silently.
  {
    const dis = await classify(UNSURE_PO, { env: ENV, fetchImpl: fakeLlm(json('invoice', 0.95)) });
    check('rules (purchaseOrder 0.79) vs LLM (invoice 0.95) -> Needs type',
      dis.docType === null && dis.reason === 'rules_llm_disagree' && dis.suggestion === 'purchaseOrder', JSON.stringify(dis));
    const agree = await classify(UNSURE_PO, { env: ENV, fetchImpl: fakeLlm(json('purchaseOrder', 0.9)) });
    check('rules and LLM agree -> accepted, method llm', agree.docType === 'purchaseOrder' && agree.method === 'llm' && agree.confidence === 0.9, JSON.stringify(agree));
    // Rules were clueless (0.128): LLM may overrule.
    const over = await classify(UNSURE_INV, { env: ENV, fetchImpl: fakeLlm(json('paymentAdvice', 0.9)) });
    check('rules clueless (0.128) -> LLM answer may differ and is accepted', over.docType === 'paymentAdvice' && over.method === 'llm', JSON.stringify(over));
  }

  // 4h. Helpers.
  {
    const { redactForLlm, parseLlmReply } = require('../srv/lib/classify')._internal;
    const red = redactForLlm(['Invoice No 4500012345', 'mail me: a.b@corp.example', 'Total 4,900.00']);
    check('redactForLlm masks digits and e-mail, keeps words', !/[0-8]/.test(red) && !/@/.test(red) && /invoice no/i.test(red) && /total/i.test(red), red);
    check('redactForLlm caps length', redactForLlm(['x'.repeat(10000)]).length <= 3000);
    check('parseLlmReply rejects non-string', parseLlmReply(undefined) === null && parseLlmReply(42) === null);
  }

  // 4i. The second opinion goes through srv/lib/llm-client.js, so it follows the same provider and the same rules as Ask AI.
  {
    const off = async (name, env) => {
      const f = fakeLlm(json('invoice', 0.99));
      const r = await classify(UNSURE_INV, { env, fetchImpl: f });
      check(`LLM off (${name}): fetch not called`, f.calls.length === 0, `${f.calls.length} call(s)`);
      check(`LLM off (${name}): rules result unchanged`, r.docType === null && r.method === 'rules' && r.reason === 'low_confidence' && r.suggestion === 'invoice', JSON.stringify(r));
    };
    // LLM_MOCK=true means "no call leaves the machine": that has to hold for the classifier too
    await off('LLM_MOCK=true with a key', { ...ENV, LLM_MOCK: 'true' });
    // decision D27: on a real company system an external key is ignored
    await off('STRICT_MODE with an external key', { ...ENV, STRICT_MODE: 'true' });

    // our own model on SAP AI Core: a token first, then the deployment. No external key is needed or sent.
    const llmClient = require('../srv/lib/llm-client');
    if (llmClient._resetTokens) llmClient._resetTokens();
    const AICORE = { AICORE_API_URL: 'https://aicore.example', AICORE_AUTH_URL: 'https://auth.example', AICORE_CLIENT_ID: 'cid', AICORE_CLIENT_SECRET: 'sec', AICORE_DEPLOYMENT_ID: 'd1', LLM_MODEL: 'own-model' };
    const calls = [];
    const aicore = async (url, init) => {
      calls.push({ url, init });
      if (/\/oauth\/token$/.test(url)) return { ok: true, status: 200, json: async () => ({ access_token: 'tok-1', expires_in: 3600 }) };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: json('invoice', 0.91) } }] }) };
    };
    for (const [name, env] of [['AI Core', AICORE], ['AI Core in STRICT_MODE, external key set too', { ...AICORE, ...ENV, LLM_MODEL: 'own-model', STRICT_MODE: 'true' }]]) {
      calls.length = 0;
      if (llmClient._resetTokens) llmClient._resetTokens();
      const r = await classify(UNSURE_INV, { env, fetchImpl: aicore });
      check(`${name}: the answer is used`, r.docType === 'invoice' && r.method === 'llm' && r.confidence === 0.91, JSON.stringify(r));
      const chat = calls.find((c) => /deployments/.test(c.url));
      check(`${name}: asks the deployment, with the token and the resource group`, !!chat && chat.url === 'https://aicore.example/v2/inference/deployments/d1/v1/chat/completions' && chat.init.headers.Authorization === 'Bearer tok-1' && chat.init.headers['AI-Resource-Group'] === 'default', chat && chat.url);
      const body = chat ? JSON.parse(chat.init.body) : { messages: [{}, { content: '1' }] };
      check(`${name}: same request as before (model, short answer, digits masked)`, body.model === 'own-model' && body.max_tokens === 60 && body.temperature === 0 && !/[0-8]/.test(body.messages[1].content.replace(/page 1, digits masked/, '')), JSON.stringify(body).slice(0, 160));
      check(`${name}: the external key goes nowhere`, !calls.some((c) => JSON.stringify(c.init).includes('test-key') || /llm\.example/.test(c.url)));
    }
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
