/**
 * The suggested questions of Ask AI, chosen by code (no AI call). One place for all three spots that show them:
 *   - forEmpty:    the empty Ask AI page (four, two rows of two)
 *   - forHome:     the Ask AI box on Home, from the documents (waiting, failed, ready)
 *   - afterAnswer: two or three chips under each answer, from what the rules understood (the answer's intent and
 *                  facts, srv/lib/ask-rules.js): after a ranking by supplier, the top supplier's documents, and so on
 *
 * Rules for every suggestion:
 *   - a FULL question, never a follow-up ("and last month?", "show me those"): a chip is asked on its own, and the
 *     rules have no memory of the chat
 *   - with no AI model (config().askModel false) only questions the rules answer. Proved by
 *     test/integration/ask-suggest.test.js, which asks every one of them. A question about ONE document ("why did X
 *     fail", "which fields are flagged on X", "is X ready to submit") needs the model until build step 7
 *     (docs/agent-plan.md, section 11), and so does "which documents have no supplier".
 *   - never the question just asked
 * Plain JavaScript, no UI5 dependency: the Node tests load it with a stub sap.ui.define (test/ask-suggest.js).
 */
sap.ui.define([], function () {
  "use strict";

  // Fixed questions. Every one without a model is understood by the rules (see the test above).
  const Q = {
    WAITING: "Which documents are still waiting to be reviewed?",
    SUBMITTED: "List the documents that were submitted",
    FAILED: "List the failed documents",
    COUNT: "How many documents are there?",
    BY_STATUS: "How many documents are there by status?",
    TOP_SUPPLIER: "Which supplier has the most documents?",
    TOTAL_BY_CURRENCY: "What is the total gross amount by currency?",
    TOTAL_BY_SUPPLIER: "What is the total gross amount by supplier?",
    AVERAGE_BY_CURRENCY: "What is the average gross amount by currency?",
    LARGEST_BY_CURRENCY: "What is the largest gross amount by currency?",
    LATEST: "Show the latest documents",
    // the model only
    NO_SUPPLIER: "Which documents have no supplier detected?",
    CHANGED_TODAY: "What changed today, and who did it?"
  };

  // one status as a list question; the rules' status names (srv/lib/ask-rules.js STATUSES)
  const STATUS_LIST = {
    Extracted: Q.WAITING,
    Reviewed: "List the reviewed documents",
    Submitted: Q.SUBMITTED,
    Failed: Q.FAILED,
    Duplicate: "List the duplicate documents",
    Extracting: "List the documents in progress"
  };
  // "How many documents were submitted ...?"
  const STATUS_COUNT = {
    Extracted: "How many documents are waiting to be reviewed?",
    Reviewed: "How many documents were reviewed?",
    Submitted: "How many documents were submitted?",
    Failed: "How many documents failed?",
    Duplicate: "How many duplicate documents are there?"
  };

  // period: the phrase the rules answered with ("today", "this week", "in the last 7 days")
  const listFrom = (name) => "List the documents from " + name;     // srv/lib/ask-rules.js canName reads exactly this
  const totalFrom = (name) => "What is the total gross amount from " + name + "?";
  const countFrom = (name) => "How many documents from " + name + " are there?";
  const listPeriod = (p) => "List the documents uploaded " + p;
  const countPeriod = (p) => "How many documents were uploaded " + p + "?";
  const totalPeriod = (p) => "What is the total gross amount by currency " + p + "?";

  const short = (name) => (name.length > 28 ? name.slice(0, 26) + "…" : name);
  const same = (a, b) => String(a || "").toLowerCase().replace(/[?.!\s]+/g, " ").trim() === String(b || "").toLowerCase().replace(/[?.!\s]+/g, " ").trim();

  /** at most `max`, no repeats, never `asked`; filled from `fill` up to `min` */
  function pick(list, asked, fill, min, max) {
    const out = [];
    const add = (q) => { if (q && out.length < max && !same(q, asked) && !out.some((x) => same(x, q))) { out.push(q); } };
    list.forEach(add);
    fill.forEach((q) => { if (out.length < min) { add(q); } });
    return out;
  }

  const GENERAL = [Q.WAITING, Q.TOTAL_BY_CURRENCY, Q.TOP_SUPPLIER, Q.SUBMITTED, Q.COUNT];

  /** The empty Ask AI page: four general questions, the same with and without a model (all four are rule questions). */
  function forEmpty() {
    return pick([Q.WAITING, Q.SUBMITTED, Q.TOTAL_BY_CURRENCY, Q.TOP_SUPPLIER], null, GENERAL, 4, 4);
  }

  /**
   * The Ask AI box on Home, from the documents: [{ fileName, stageKey, failed, flaggedCount }].
   * With a model, the first suggestions may be about one document (the one failed, the most flagged, one ready).
   */
  function forHome(o) {
    const docs = (o && o.docs) || [];
    const review = docs.filter((d) => d.stageKey === "review").sort((a, b) => (b.flaggedCount || 0) - (a.flaggedCount || 0));
    const failed = docs.filter((d) => d.failed);
    const ready = docs.filter((d) => d.stageKey === "ready");
    const submitted = docs.filter((d) => d.stageKey === "submitted");
    const list = [];
    if (o && o.hasModel) {
      if (failed.length) { list.push("Why did " + short(failed[0].fileName) + " fail?"); }
      if (review.length) { list.push("Which fields are flagged on " + short(review[0].fileName) + "?"); }
      if (ready.length) { list.push("Is " + short(ready[0].fileName) + " ready to submit to SAP?"); }
      if (docs.length) { list.push(Q.CHANGED_TODAY); }
    } else {
      if (review.length) { list.push(Q.WAITING); }
      if (failed.length) { list.push(Q.FAILED); }
      if (submitted.length) { list.push(Q.SUBMITTED); }
      if (docs.length) { list.push(Q.TOP_SUPPLIER); }
    }
    return pick(list, null, GENERAL, 3, 3);
  }

  /**
   * Under an answer: { hasModel, source: 'rules' | 'ai', intent, facts, question }.
   * intent and facts come with a rule answer only; after a model answer or the help text, general questions.
   */
  function afterAnswer(o) {
    const f = (o && o.facts) || {};
    const intent = o && o.source === "rules" ? o.intent : null;
    const model = !!(o && o.hasModel);
    const list = [];
    const supplier = f.supplier || null;

    if (intent === "groups" && f.group === "senderName") {
      // the example from the brief: the top supplier's documents, documents with no supplier, totals by supplier
      if (f.topSupplier) { list.push(listFrom(f.topSupplier)); }
      if (model) { list.push(Q.NO_SUPPLIER); }
      list.push(Q.TOTAL_BY_SUPPLIER);
    } else if (intent === "groups" && f.group === "status") {
      list.push(Q.WAITING, Q.FAILED, Q.TOP_SUPPLIER);
    } else if (intent === "groups") {
      list.push(Q.TOTAL_BY_CURRENCY, Q.TOP_SUPPLIER);
    } else if (intent === "amount") {
      if (supplier) { list.push(listFrom(supplier), countFrom(supplier)); }
      if (f.group === "senderName") {
        list.push(Q.TOP_SUPPLIER, Q.TOTAL_BY_CURRENCY);
      } else {
        list.push(Q.TOTAL_BY_SUPPLIER);
        list.push(f.op === "avg" ? Q.LARGEST_BY_CURRENCY : Q.AVERAGE_BY_CURRENCY);
      }
    } else if (intent === "count" || intent === "list") {
      if (supplier) {
        list.push(intent === "list" ? countFrom(supplier) : listFrom(supplier), totalFrom(supplier));
      }
      if (f.status && STATUS_LIST[f.status]) {
        list.push(intent === "list" ? STATUS_COUNT[f.status] : STATUS_LIST[f.status]);
      }
      if (f.period) {
        list.push(intent === "list" ? countPeriod(f.period) : listPeriod(f.period), totalPeriod(f.period));
      }
      if (!supplier && !f.status && !f.period) {
        list.push(intent === "count" ? Q.BY_STATUS : Q.COUNT, Q.WAITING, Q.TOP_SUPPLIER);
      }
    }
    return pick(list, o && o.question, GENERAL, 2, 3);
  }

  return { Q: Q, forEmpty: forEmpty, forHome: forHome, afterAnswer: afterAnswer };
});
