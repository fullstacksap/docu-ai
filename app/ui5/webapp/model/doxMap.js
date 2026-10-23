/**
 * Maps a SAP Document Information Extraction job result onto the UI's fields and line items.
 *
 * This is the only place that knows the DOX shape. The mock data (mock/dox-job.json) uses the same
 * shape, so the future importer in CAP only has to run this same mapping on real job results.
 *
 * Shape assumed (from the DOX REST API, GET /document/jobs/{id}; verify against your Swagger UI):
 *   { id, status, fileName, documentType,
 *     extraction: {
 *       headerFields: [ { name, category, value, rawValue, type, page, confidence, coordinates:{x,y,w,h} } ],
 *       lineItems:    [ [ { name, ... same field shape ... } ] ]       // one array per row
 *     } }
 * coordinates are relative to the page (0..1, origin top-left), which is what the review screen draws.
 */
sap.ui.define([], function () {
  "use strict";

  // label + group per DOX field name. Unknown names fall back to a readable label and the group of their DOX
  // category (the same grouping the real backend path uses in api.js), or "Other" when the field has no category.
  const META = {
    documentNumber:      { label: "Invoice number", group: "Header" },
    documentDate:        { label: "Invoice date", group: "Header" },
    senderName:          { label: "Vendor name", group: "Header" },
    purchaseOrderNumber: { label: "PO number", group: "Header" },
    currencyCode:        { label: "Currency", group: "Header" },
    netAmount:           { label: "Subtotal", group: "Amounts" },
    taxAmount:           { label: "Tax amount", group: "Amounts" },
    grossAmount:         { label: "Total", group: "Amounts" },
    paymentTerms:        { label: "Payment terms", group: "Payment" },
    dueDate:             { label: "Due date", group: "Payment" },
    senderBankAccount:   { label: "Remit-to bank account", group: "Payment" }
  };

  function readable(name) {
    const s = String(name).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function groupOf(category) {
    return category ? String(category).charAt(0).toUpperCase() + String(category).slice(1) : "Other";
  }

  function text(f) {
    // rawValue is what is printed on the document, which is what a reviewer compares against
    if (f.rawValue != null && f.rawValue !== "") { return String(f.rawValue); }
    return f.value == null ? "" : String(f.value);
  }

  // DOX can return a trailing comma or space on identifiers (seen on a line PO: "4500000175,")
  function cleanId(s) { return String(s == null ? "" : s).trim().replace(/[,;\s]+$/, ""); }

  function bbox(c) {
    return c && typeof c.x === "number" ? { x: c.x, y: c.y, w: c.w, h: c.h } : null;
  }

  return {
    /** -> { fields: [...], lineItems: [...] } in the shape the review screen consumes. */
    map: function (job) {
      const ex = (job && job.extraction) || {};

      const fields = (ex.headerFields || []).map((f) => {
        const m = META[f.name] || { label: readable(f.name), group: groupOf(f.category) };
        return {
          id: f.name,
          group: m.group,
          label: m.label,
          value: text(f),
          confidence: typeof f.confidence === "number" ? f.confidence : null,
          page: f.page || 1,
          bbox: bbox(f.coordinates)
        };
      });

      // DOX can return a row with every cell empty (seen on a blank page); skip it.
      // Whitespace-only counts as empty; a real "0" does not.
      const hasValue = (row) => row.some((f) => text(f).trim() !== "");
      const lineItems = (ex.lineItems || []).filter(hasValue).map((row, i) => {
        const cell = {};
        row.forEach((f) => { cell[f.name] = text(f); });
        return {
          no: i + 1,
          description: cell.description || "",
          qty: cell.quantity || "",
          unitPrice: cell.unitPrice || "",
          amount: cell.netAmount || "",
          materialNumber: cleanId(cell.materialNumber),
          unit: cell.unitOfMeasure || "",
          poNumber: cleanId(cell.purchaseOrderNumber)
        };
      });

      return { fields: fields, lineItems: lineItems };
    }
  };
});