/**
 * The short summary and the checks shown at the top of a document.
 *
 * Demo: plain rules and a sentence template over the extracted fields, no model call.
 * Later, summarise() can call a model (through your CAP service) with the same fields and return
 * the same { text, checks } shape. Keep it summarising the fields, not the raw PDF.
 */
sap.ui.define([], function () {
  "use strict";

  function num(v) {
    const n = parseFloat(String(v == null ? "" : v).replace(/,/g, "").replace(/[^0-9.\-]/g, ""));
    return isNaN(n) ? null : n;
  }

  function money(n, cur) {
    return (cur ? cur + " " : "") + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function date(v) {
    const d = new Date(v);
    return !v || isNaN(d) ? null : d;
  }

  function dateText(d) {
    return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  }

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  const REQUIRED = [
    { id: "documentNumber", label: "Invoice number" },
    { id: "documentDate", label: "Invoice date" },
    { id: "senderName", label: "Vendor name" },
    { id: "grossAmount", label: "Total" }
  ];

  return {
    /** @returns { text: string, checks: [ { ok: boolean, text: string } ] } */
    summarise: function (doc, fields, items) {
      const by = {};
      (fields || []).forEach((f) => { by[f.id] = f; });
      const val = (id) => (by[id] && by[id].value !== "" ? by[id].value : null);

      if (!fields || !fields.length) { return { text: "", checks: [] }; }

      // ----- the sentence
      const kind = /(^|[^a-z])(cn|credit)/i.test((doc && doc.fileName) || "") ? "Credit note" : "Invoice";
      const cur = val("currencyCode");
      const gross = num(val("grossAmount"));
      const due = date(val("dueDate"));
      let first = kind;
      if (val("senderName")) { first += " from " + val("senderName"); }
      if (gross !== null) { first += " for " + money(gross, cur); }
      if (due) { first += ", due " + dateText(due); }
      first += ".";

      const parts = [first];
      if (items && items.length) {
        const d = (items[0].description || "").trim();
        parts.push(plural(items.length, "line item", "line items") +
          (d ? ", starting with “" + (d.length > 40 ? d.slice(0, 40) + "…" : d) + "”" : "") + ".");
      }
      const open = fields.filter((f) => f.needs);
      parts.push(open.length
        ? plural(open.length, "field needs", "fields need") + " checking: " +
          open.slice(0, 3).map((f) => f.label).join(", ") + (open.length > 3 ? " and more" : "") + "."
        : "Every field is clear.");

      // ----- the checks (only the ones the data allows)
      const checks = [];

      const missing = REQUIRED.filter((r) => !val(r.id)).map((r) => r.label);
      checks.push(missing.length
        ? { ok: false, text: "Missing: " + missing.join(", ") }
        : { ok: true, text: "Required fields found" });

      const net = num(val("netAmount"));
      const tax = num(val("taxAmount"));
      if (net !== null && tax !== null && gross !== null) {
        checks.push(Math.abs(net + tax - gross) < 0.01
          ? { ok: true, text: "Total equals subtotal plus tax" }
          : { ok: false, text: "Total differs from subtotal plus tax (" + money(net + tax) + " vs " + money(gross) + ")" });
      }

      const amounts = (items || []).map((l) => num(l.amount)).filter((n) => n !== null);
      if (net !== null && amounts.length && amounts.length === (items || []).length) {
        const sum = amounts.reduce((a, b) => a + b, 0);
        checks.push(Math.abs(sum - net) < 0.01
          ? { ok: true, text: "Line items add up to the subtotal" }
          : { ok: false, text: "Line items add up to " + money(sum) + ", subtotal is " + money(net) });
      }

      const issued = date(val("documentDate"));
      if (issued && due) {
        checks.push(due >= issued
          ? { ok: true, text: "Due date is after the invoice date" }
          : { ok: false, text: "Due date is before the invoice date" });
      }

      return { text: parts.join(" "), checks: checks };
    }
  };
});
