/**
 * What people did on a document: uploaded, confirmed or changed a field, validated, submitted, picked the supplier.
 *
 * With the service, the server writes the history (srv/review-service.js logHistory) and load() reads it, so
 * everyone sees the same list, with who did it and when. add() only shows an action straight away ("You: ...")
 * until the next load() replaces the list with what the server recorded.
 * Mock mode (?mock=1): kept in this browser only, as before.
 */
sap.ui.define(["./api"], function (api) {
  "use strict";

  const store = {};
  const USER = "You";

  function label(date) {
    return date.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  }

  return {
    /** Mock mode only: adds the upload entry once, from the document's own date (the server records the real one). */
    seed: function (docId, doc) {
      if (!api.isMock) { return; }
      const list = (store[docId] = store[docId] || []);
      if (!list.length && doc && doc.uploadedAt) {
        list.push({ text: "Uploaded", at: new Date(doc.uploadedAt) });
      }
    },

    /** Reads the recorded history from the server (replaces anything shown so far). */
    load: async function (docId) {
      if (api.isMock) { return; }
      const rows = await api.getHistory(docId);
      store[docId] = rows.map((r) => ({ text: (r.userName ? r.userName + ": " : "") + r.text, at: new Date(r.at) }));
    },

    /** Shows an action at once; the server's own record replaces it on the next load(). */
    add: function (docId, text) {
      (store[docId] = store[docId] || []).push({ text: USER + ": " + text, at: new Date() });
    },

    /** newest first, ready for a list */
    list: function (docId) {
      return (store[docId] || []).slice()
        .sort((a, b) => b.at - a.at)
        .map((e) => ({ text: e.text, when: label(e.at) }));
    }
  };
});
