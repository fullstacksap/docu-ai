/**
 * Filter + sort for the document lists (Home and Documents share it).
 * state = { stage, folder, q, sort } from the "docs" model.
 */
sap.ui.define([], function () {
  "use strict";

  const ALL = "__all";

  const SORTS = {
    newest: (a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)),
    oldest: (a, b) => String(a.uploadedAt).localeCompare(String(b.uploadedAt)),
    name: (a, b) => String(a.fileName).localeCompare(String(b.fileName)),
    flagged: (a, b) => (b.flaggedCount || 0) - (a.flaggedCount || 0)
  };

  return {
    ALL: ALL,

    folders: function (all) {
      const names = Array.from(new Set(all.map((d) => d.folder))).sort();
      return [{ key: ALL, text: "All folders" }].concat(names.map((n) => ({ key: n, text: n })));
    },

    /** stage or folder chosen (what the Filter dialog controls) */
    isDialogFiltered: function (s) {
      return (s.stage || "all") !== "all" || (s.folder || ALL) !== ALL;
    },

    isFiltered: function (s) {
      return (s.stage || "all") !== "all" || (s.folder || ALL) !== ALL || !!(s.q || "").trim() ||
        !!(s.supplier || "").trim() || !!(s.po || "").trim() ||
        !!(s.statuses && s.statuses.length) || !!s.from || !!s.to;
    },

    apply: function (all, s) {
      const q = (s.q || "").trim().toLowerCase();
      return all
        .filter((d) => {
          if (s.stage && s.stage !== "all" && d.stageKey !== s.stage) { return false; }
          if (s.folder && s.folder !== ALL && d.folder !== s.folder) { return false; }
          if (q && !(d.fileName + " " + d.folder + " " + (d.sender || "") + " " + (d.subject || "")).toLowerCase().includes(q)) {
            return false;
          }
          return true;
        })
        .sort(SORTS[s.sort] || SORTS.newest);
    }
  };
});
