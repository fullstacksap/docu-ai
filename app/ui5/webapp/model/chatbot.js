/**
 * Suggestions for the Ask AI page, and the demo answers used in mock mode (?mock=1).
 * The real answers come from the CAP action "ask" (see api.ask and srv/lib/ask.js).
 */
sap.ui.define([], function () {
  "use strict";

  // Questions the AI tools can answer (document list, one document, totals / counts by field).
  const SUGGESTIONS = [
    "Which documents are still waiting to be reviewed?",
    "List the documents that were submitted",
    "What is the total gross amount by currency?",
    "Which supplier has the most documents?"
  ];

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  /**
   * Mock mode only: answers a few questions from the document list the UI already has.
   * Not an AI model.
   */
  function demoAnswer(prompt, docs) {
    const q = String(prompt || "").toLowerCase();
    const review = docs.filter((d) => d.stageKey === "review").sort((a, b) => (b.flaggedCount || 0) - (a.flaggedCount || 0));
    const submitted = docs.filter((d) => d.stageKey === "submitted");
    const names = (list) => list.slice(0, 5).map((d) => d.fileName + (d.flaggedCount ? " (" + d.flaggedCount + " flagged)" : "")).join(", ");

    if (/attention|review|flag|wait/.test(q) && !/vendor|supplier/.test(q)) {
      return review.length
        ? plural(review.length, "document needs", "documents need") + " attention: " + names(review) + "."
        : "Nothing needs attention right now.";
    }
    if (/submit/.test(q)) {
      return submitted.length
        ? plural(submitted.length, "document has", "documents have") + " been submitted: " + names(submitted) + "."
        : "Nothing has been submitted yet.";
    }
    if (/vendor|supplier|total|above|amount/.test(q)) {
      return "That needs the extracted field values, which the mock document list does not include. Run the app against the CAP service to get real answers.";
    }
    return "I have " + plural(docs.length, "document", "documents") + ": " + review.length + " need review, " +
      docs.filter((d) => d.stageKey === "ready").length + " are ready and " + submitted.length + " are submitted.";
  }

  /** Mock mode only: documents to show as cards for the same two list questions demoAnswer understands. */
  function demoCards(prompt, docs) {
    const q = String(prompt || "").toLowerCase();
    let list = [];
    if (/attention|review|flag|wait/.test(q) && !/vendor|supplier/.test(q)) { list = docs.filter((d) => d.stageKey === "review"); }
    else if (/submit/.test(q)) { list = docs.filter((d) => d.stageKey === "submitted"); }
    return list.slice(0, 5).map((d) => ({ documentId: d.ID, fileName: d.fileName, status: d.stageKey === "submitted" ? "Submitted" : "Extracted", uploaded: d.createdAt || null, supplier: null, amount: null }));
  }

  return {
    suggestions: SUGGESTIONS,
    demoAnswer: demoAnswer,
    demoCards: demoCards
  };
});
