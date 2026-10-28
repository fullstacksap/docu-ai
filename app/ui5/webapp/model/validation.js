/**
 * Validation: the step between "reviewed" and "sent to SAP".
 *
 * Two layers, both returning the same error shape:
 *
 *   1. check()  - format and consistency rules on the fields as they are on screen. Runs in the browser,
 *                 so the reviewer gets feedback at once. Source "Mapping": these are the things that would
 *                 make the SAP API reject the payload (missing required field, unreadable date or amount,
 *                 totals that do not add up).
 *   2. api.validate() - business checks against the SAP system the user picked (vendor exists, PO exists
 *                 and is open, currency and amount fit the PO, ...). Source "SAP". Runs in CAP, because
 *                 only CAP can reach Grow / RISE. See model/api.js for the contract.
 *
 * merge() combines the two. The result is VALID only when there is no error with severity "Error";
 * warnings are shown but do not block.
 *
 * The browser check is a convenience, not the gate. CAP must run the same checks again when the
 * document is submitted and refuse to send an invalid one.
 *
 * Error shape (the same one CAP returns):
 *   { field: <field key or null>, rule: <short code>, severity: "Error" | "Warning", message: <text for a person>,
 *     source: "Mapping" | "SAP" }
 * `field` is the DOX field name (documentNumber, netAmount, ...). null means the error is about the document
 * as a whole.
 */
sap.ui.define([], function () {
  "use strict";

  const ERROR = "Error";
  const WARNING = "Warning";

  // What SAP needs to create a supplier invoice. Everything else is optional.
  const REQUIRED = ["documentNumber", "documentDate", "senderName", "grossAmount", "currencyCode"];
  const MAX_REFERENCE_LENGTH = 16;     // SAP's invoice reference (XBLNR) holds 16 characters
  // The same rules per document type as srv/lib/validate.js. Order lines and paid invoices are checked on the server.
  const RULES = {
    invoice: { required: REQUIRED, maxRef: MAX_REFERENCE_LENGTH, totals: true, what: "create the invoice" },
    purchaseOrder: { required: ["documentNumber", "documentDate", "senderName"], maxRef: 35, totals: false, what: "create the sales order" },
    paymentAdvice: { required: REQUIRED, maxRef: 16, totals: false, what: "post the payment" }
  };
  const PO_PATTERN = /^\d{10}$/;       // SAP purchase order numbers are 10 digits
  const AMOUNT_PATTERN = /^[+-]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;
  const CURRENCY_PATTERN = /^[A-Z]{3}$/;
  const TOLERANCE = 0.01;

  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

  // ---------------------------------------------------------------- parsing

  /** "9,950.00" -> 9950. Returns null when the text is not a plain amount. */
  function parseAmount(text) {
    const s = String(text == null ? "" : text).trim();
    if (!AMOUNT_PATTERN.test(s)) { return null; }
    return parseFloat(s.replace(/,/g, ""));
  }

  function validDay(y, m, d) {
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null;
  }

  /**
   * Reads the date formats that show up on invoices: 2026-10-02, 02/10/2026, 02-10-2026, 02.10.2026,
   * 02 Oct 2026, 2 October 2026. Slashed numeric dates are read day first (dd/mm/yyyy), as is usual in
   * Malaysia and Singapore. Returns a UTC Date, or null when the text is not a real calendar date.
   */
  function parseDate(text) {
    const s = String(text == null ? "" : text).trim();
    let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (m) { return validDay(+m[1], +m[2], +m[3]); }
    m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
    if (m) { return validDay(+m[3], +m[2], +m[1]); }
    m = /^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/.exec(s);
    if (m) {
      const mon = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
      return mon >= 0 ? validDay(+m[3], mon + 1, +m[1]) : null;
    }
    return null;
  }

  function money(n) {
    return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // ---------------------------------------------------------------- the rules

  /**
   * @param {Array}  fields  review fields: { key, label, value, confidence }
   * @param {Array}  items   line items: { amount, ... }
   * @param {Date}   [today] for tests
   * @returns {Array} errors in the shape described at the top of this file
   */
  function check(fields, items, today, docType) {
    const rules = RULES[docType] || RULES.invoice;
    const errors = [];
    const by = {};
    (fields || []).forEach((f) => { by[f.key] = f; });
    const text = (key) => (by[key] ? String(by[key].value == null ? "" : by[key].value).trim() : "");
    const label = (key) => (by[key] ? by[key].label : key);
    const add = (field, rule, message, severity) => {
      errors.push({ field: field, rule: rule, severity: severity || ERROR, message: message, source: "Mapping" });
    };

    // --- required fields
    rules.required.forEach((key) => {
      if (by[key] && !text(key)) { add(key, "required", label(key) + " is empty. SAP needs it to " + rules.what + "."); }
      if (!by[key]) { add(null, "required", "No " + key + " was extracted. SAP needs it to " + rules.what + "."); }
    });

    // --- formats
    const ref = text("documentNumber");
    if (ref.length > rules.maxRef) {
      add("documentNumber", "length", label("documentNumber") + " is " + ref.length +
        " characters. SAP accepts at most " + rules.maxRef + ".");
    }

    const cur = text("currencyCode");
    if (cur && !CURRENCY_PATTERN.test(cur)) {
      add("currencyCode", "format", label("currencyCode") + " “" + cur + "” should be a 3-letter code such as MYR or SGD.");
    }

    const po = text("purchaseOrderNumber");
    if (po && !PO_PATTERN.test(po)) {
      add("purchaseOrderNumber", "format", label("purchaseOrderNumber") + " “" + po + "” should be 10 digits.");
    }

    const dates = {};
    ["documentDate", "dueDate"].forEach((key) => {
      const v = text(key);
      if (!v) { return; }
      dates[key] = parseDate(v);
      if (!dates[key]) {
        add(key, "format", label(key) + " “" + v + "” is not a date SAP can read. Use a form like 02 Oct 2026 or 2026-10-02.");
      }
    });

    const amounts = {};
    ["netAmount", "taxAmount", "grossAmount"].forEach((key) => {
      const v = text(key);
      if (!v) { return; }
      amounts[key] = parseAmount(v);
      if (amounts[key] === null) {
        add(key, "format", label(key) + " “" + v + "” is not a plain amount. Use digits with an optional decimal point, like 1,234.50.");
      } else if (amounts[key] < 0) {
        add(key, "negative", label(key) + " is negative. Check that this is a credit note.", WARNING);
      }
    });

    // --- consistency
    const net = amounts.netAmount;
    const tax = amounts.taxAmount;
    const gross = amounts.grossAmount;
    if (rules.totals && net != null && tax != null && gross != null && Math.abs(net + tax - gross) >= TOLERANCE) {
      // We cannot know which of the three is wrong. The one the extraction was least sure about is the best guess.
      const key = ["netAmount", "taxAmount", "grossAmount"].reduce((best, k) => {
        const c = by[k].confidence == null ? 1 : by[k].confidence;
        const b = by[best].confidence == null ? 1 : by[best].confidence;
        return c < b ? k : best;
      }, "grossAmount");
      add(key, "total", label("netAmount") + " " + money(net) + " + " + label("taxAmount") + " " + money(tax) +
        " is " + money(net + tax) + ", but " + label("grossAmount") + " is " + money(gross) +
        " (off by " + money(Math.abs(net + tax - gross)) + "). Check the value this field was read from.");
    }

    const lineAmounts = (items || []).map((l) => (l.amount === "" || l.amount == null ? null : parseAmount(l.amount)));
    if (rules.totals && net != null && lineAmounts.length && lineAmounts.every((n) => n !== null)) {
      const sum = lineAmounts.reduce((a, b) => a + b, 0);
      if (Math.abs(sum - net) >= TOLERANCE) {
        add("netAmount", "lines", "Line items add up to " + money(sum) + ", but " + label("netAmount") + " is " + money(net) + ".");
      }
    }

    if (dates.documentDate && dates.dueDate && dates.dueDate < dates.documentDate) {
      add("dueDate", "dates", label("dueDate") + " is before " + label("documentDate") + ".");
    }

    const now = today || new Date();
    const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    if (dates.documentDate && dates.documentDate.getTime() > todayUtc) {
      add("documentDate", "future", label("documentDate") + " is in the future.", WARNING);
    }

    return errors;
  }

  // ---------------------------------------------------------------- results

  /** What the service returned, in our shape. Anything that is not clearly a warning counts as an error. */
  function normalizeRemote(list) {
    return (list || []).map((e) => ({
      field: e.field || e.fieldKey || null,
      rule: e.rule || e.code || "sap",
      severity: String(e.severity || ERROR).toLowerCase() === "warning" ? WARNING : ERROR,
      message: e.message || "SAP rejected this document.",
      source: e.source || "SAP"
    }));
  }

  /** One list, no repeats (same field, rule and message), errors before warnings. */
  function merge() {
    const seen = {};
    const out = [];
    Array.prototype.slice.call(arguments).forEach((list) => {
      (list || []).forEach((e) => {
        const id = [e.field, e.rule, e.message].join("|");
        if (!seen[id]) { seen[id] = true; out.push(e); }
      });
    });
    return out.sort((a, b) => (a.severity === b.severity ? 0 : (a.severity === ERROR ? -1 : 1)));
  }

  /** VALID only when nothing blocks. */
  function statusOf(errors) {
    return (errors || []).some((e) => e.severity === ERROR) ? "INVALID" : "VALID";
  }

  return {
    ERROR: ERROR,
    WARNING: WARNING,
    check: check,
    normalizeRemote: normalizeRemote,
    merge: merge,
    statusOf: statusOf,
    parseAmount: parseAmount,
    parseDate: parseDate
  };
});
