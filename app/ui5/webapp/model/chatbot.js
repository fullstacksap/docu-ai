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

  return {
    suggestions: SUGGESTIONS,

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
