/**
 * Builds the OData query for the Documents list (spec 05). The server filters, sorts and pages;
 * the browser only describes what it wants.
 *
 * state = { stage, docType, folder, statuses[], from, to, q, supplier, po, sort } from the "docs" model (from / to are Dates).
 * The same module is loaded by test/doc-query.js in Node, so keep it free of UI5 classes.
 */
sap.ui.define([], function () {
  "use strict";

  const ALL = "__all";
  const SEARCH_FIELDS = ["fileName", "folder", "supplierName", "purchaseOrderNumber"];
  const TYPES = ["invoice", "purchaseOrder", "paymentAdvice"];

  // the last entry is a tie-break so that paging never repeats or skips a row
  const SORTS = {
    newest: "createdAt desc,ID",
    oldest: "createdAt asc,ID",
    name: "fileName asc,createdAt desc,ID",
    flagged: "flaggedCount desc,createdAt desc,ID"
  };

  /** an OData string literal: a quote inside the text is doubled */
  function lit(text) {
    return "'" + String(text).replace(/'/g, "''") + "'";
  }

  function startOfDay(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  function filter(s) {
    const parts = [];
    if (s.stage && s.stage !== "all") { parts.push("stage eq " + lit(s.stage)); }
    if (s.folder && s.folder !== ALL) { parts.push("folder eq " + lit(s.folder)); }
    // type: a document still waiting for its type keeps the default docType (invoice), so it is told apart by status
    const t = s.docType || "all";
    if (t === "needstype") {
      parts.push("status eq 'Needs type'");
    } else if (t === "other") {
      parts.push("status ne 'Needs type' and " + TYPES.map((x) => "docType ne " + lit(x)).join(" and "));
    } else if (t !== "all") {
      parts.push("docType eq " + lit(t) + " and status ne 'Needs type'");
    }
    if (s.statuses && s.statuses.length) {
      parts.push("(" + s.statuses.map((x) => "status eq " + lit(x)).join(" or ") + ")");
    }
    // the picked days are inclusive: from the start of the first day up to (not including) the day after the last
    if (s.from) { parts.push("createdAt ge " + startOfDay(s.from).toISOString()); }
    if (s.to) {
      const next = startOfDay(s.to);
      next.setDate(next.getDate() + 1);
      parts.push("createdAt lt " + next.toISOString());
    }
    // filter bar of the Documents page: supplier (name on the invoice or the SAP supplier picked) and PO number
    const supplier = String(s.supplier || "").trim().toLowerCase();
    if (supplier) {
      parts.push("(contains(tolower(supplierName)," + lit(supplier) + ") or contains(tolower(sapSupplierName)," + lit(supplier) + "))");
    }
    const po = String(s.po || "").trim().toLowerCase();
    if (po) { parts.push("contains(tolower(purchaseOrderNumber)," + lit(po) + ")"); }
    const q = String(s.q || "").trim().toLowerCase();
    if (q) {
      parts.push("(" + SEARCH_FIELDS.map((f) => "contains(tolower(" + f + ")," + lit(q) + ")").join(" or ") + ")");
    }
    return parts.join(" and ");
  }

  return {
    ALL: ALL,
    SORTS: SORTS,
    filter: filter,

    /** query string (without "?") for one page of documents, with the total count */
    page: function (s, top, skip) {
      const params = [];
      const f = filter(s);
      if (f) { params.push(["$filter", f]); }
      params.push(["$orderby", SORTS[s.sort] || SORTS.newest]);
      params.push(["$top", top]);
      if (skip) { params.push(["$skip", skip]); }
      params.push(["$count", "true"]);
      return params.map((p) => p[0] + "=" + encodeURIComponent(p[1])).join("&");
    },

    /** query string for the folder list with the number of documents in each */
    folders: function () {
      return "$apply=" + encodeURIComponent("groupby((folder),aggregate($count as n))") + "&$orderby=folder";
    },

    /** how many of the "More filters" are set (status, dates): shown on that button */
    moreCount: function (s) {
      return ((s.statuses && s.statuses.length) ? 1 : 0) + ((s.from || s.to) ? 1 : 0);
    }
  };
});
