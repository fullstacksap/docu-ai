/**
 * Hook for the future chatbot app (it will read the same OData service).
 * Until CHATBOT_URL is set, the AI strip shows a "not connected yet" notice.
 *
 * Expected contract (change freely when the chatbot exists):
 *   POST CHATBOT_URL  { prompt, context }  ->  { answer }
 */
sap.ui.define([], function () {
  "use strict";

  const CHATBOT_URL = null;   // e.g. "/chatbot/api/ask"

  const SUGGESTIONS = [
    "Which documents need attention?",
    "What was submitted this week?",
    "Show invoices with a total above 10,000",
    "Which vendor has the most flagged fields?"
  ];

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  /**
   * Demo only: answers a few of the suggested questions from the document list the UI already has,
   * so the Ask AI page does something before the chatbot app exists. Not an AI model.
   */
  function demoAnswer(prompt, docs) {
    const q = String(prompt || "").toLowerCase();
    const review = docs.filter((d) => d.stageKey === "review").sort((a, b) => (b.flaggedCount || 0) - (a.flaggedCount || 0));
    const submitted = docs.filter((d) => d.stageKey === "submitted");
    const names = (list) => list.slice(0, 5).map((d) => d.fileName + (d.flaggedCount ? " (" + d.flaggedCount + " flagged)" : "")).join(", ");

    if (/attention|review|flag|wait/.test(q) && !/vendor/.test(q)) {
      return review.length
        ? plural(review.length, "document needs", "documents need") + " attention: " + names(review) + "."
        : "Nothing needs attention right now.";
    }
    if (/submit/.test(q)) {
      return submitted.length
        ? plural(submitted.length, "document has", "documents have") + " been submitted: " + names(submitted) + "."
        : "Nothing has been submitted yet.";
    }
    if (/vendor|total|above|amount/.test(q)) {
      return "That needs the extracted field values, which the demo list does not include. It will work once the chatbot app is connected.";
    }
    return "I have " + plural(docs.length, "document", "documents") + ": " + review.length + " need review, " +
      docs.filter((d) => d.stageKey === "ready").length + " are ready and " + submitted.length + " are submitted.";
  }

  return {
    suggestions: SUGGESTIONS,
    demoAnswer: demoAnswer,

    isConnected: function () {
      return !!CHATBOT_URL;
    },

    async ask(prompt, context) {
      if (!CHATBOT_URL) { return { connected: false }; }
      const res = await fetch(CHATBOT_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ prompt: prompt, context: context || {} }),
        credentials: "same-origin"
      });
      if (!res.ok) { throw new Error(res.status + " " + res.statusText); }
      const j = await res.json();
      return { connected: true, answer: j.answer || j.reply || JSON.stringify(j) };
    }
  };
});
