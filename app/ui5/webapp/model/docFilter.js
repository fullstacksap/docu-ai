/**
 * Filter + sort for the document lists (Home and Documents share it).
 * state = { stage, folder, q, sort } from the "docs" model.
 */
sap.ui.define([], function () {
  "use strict";

  const ALL = "__all";

  // Document type filter. "needstype" = waiting for a person to choose; "other" = any type outside the three
  // (a custom DOX schema). A document waiting for its type is never counted as an invoice (docType defaults to invoice).
  const TYPES = ["invoice", "purchaseOrder", "paymentAdvice"];
  const TYPE_CHOICES = [
    { key: "invoice", text: "Invoice" },
    { key: "purchaseOrder", text: "Purchase order" },
    { key: "paymentAdvice", text: "Payment advice" },
    { key: "needstype", text: "Type not chosen" },
    { key: "other", text: "Others" }
  ];
  function typeMatches(d, t) {
    if (!t || t === "all") { return true; }
    if (t === "needstype") { return !!d.needsType; }
    if (d.needsType) { return false; }
    if (t === "other") { return TYPES.indexOf(d.docType) < 0; }
    return d.docType === t;
  }

  const SORTS = {
    newest: (a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)),
    oldest: (a, b) => String(a.uploadedAt).localeCompare(String(b.uploadedAt)),
    name: (a, b) => String(a.fileName).localeCompare(String(b.fileName)),
    flagged: (a, b) => (b.flaggedCount || 0) - (a.flaggedCount || 0)
  };

  return {
    ALL: ALL,
    TYPES: TYPES,
    TYPE_CHOICES: TYPE_CHOICES,
    typeMatches: typeMatches,

    folders: function (all) {
      const names = Array.from(new Set(all.map((d) => d.folder))).sort();
      return [{ key: ALL, text: "All folders" }].concat(names.map((n) => ({ key: n, text: n })));
    },

    /** stage or folder chosen (what the Filter dialog controls) */
    isDialogFiltered: function (s) {
      return (s.stage || "all") !== "all" || (s.folder || ALL) !== ALL || (s.docType || "all") !== "all";
    },

    isFiltered: function (s) {
      return (s.stage || "all") !== "all" || (s.folder || ALL) !== ALL || (s.docType || "all") !== "all" || !!(s.q || "").trim() ||
        !!(s.supplier || "").trim() || !!(s.po || "").trim() ||
        !!(s.statuses && s.statuses.length) || !!s.from || !!s.to;
    },

    apply: function (all, s) {
      const q = (s.q || "").trim().toLowerCase();
      return all
        .filter((d) => {
          if (s.stage && s.stage !== "all" && d.stageKey !== s.stage) { return false; }
          if (s.folder && s.folder !== ALL && d.folder !== s.folder) { return false; }
          if (!typeMatches(d, s.docType)) { return false; }
          if (q && !(d.fileName + " " + d.folder + " " + (d.sender || "") + " " + (d.subject || "")).toLowerCase().includes(q)) {
            return false;
          }
          return true;
        })
        .sort(SORTS[s.sort] || SORTS.newest);
    }
  };
});
