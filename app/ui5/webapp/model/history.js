/**
 * What people did on a document: uploaded, confirmed or edited a field, submitted.
 * Demo: kept in memory for this browser session. With a real service this becomes a read of the
 * document's change log (CAP: @changelog, or the managed createdBy / modifiedBy fields).
 */
sap.ui.define([], function () {
  "use strict";

  const store = {};
  const USER = "You";

  function label(date) {
    return date.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  }

  return {
    /** Adds the upload entry once, from the document's own date. */
    seed: function (docId, doc) {
      const list = (store[docId] = store[docId] || []);
      if (!list.length && doc && doc.uploadedAt) {
        list.push({ text: "Uploaded", at: new Date(doc.uploadedAt) });
      }
    },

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
