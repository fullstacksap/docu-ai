/**
 * Data access for the Document AI UI.
 *
 * Everything that touches your OData service lives in this one file. Two modes:
 *   - real:  talks to the CAP service configured in CONFIG below
 *   - mock:  open the app with ?mock=1 to use webapp/mock/documents.json, the DOX-shaped
 *            mock/dox-job.json (mapped by doxMap.js) and the sample PDF
 *
 * The entity and field names below are ASSUMPTIONS about the doc-cap service.
 * If yours differ, change CONFIG and the norm*() functions only; no view or
 * controller reads raw service data.
 */
sap.ui.define([
  "./stage",
  "./doxMap",
  "./validation",
  "./chatbot",
  "./docQuery",
  "./docFilter"
], function (stage, doxMap, validation, chatbot, docQuery, docFilter) {
  "use strict";

  const CONFIG = {
    // Base URL of the CAP service (ReviewService in srv/review-service.cds). It sits next to the app's own files, the
    // same place as data source "mainService" in manifest.json ("odata/v4/review/"), so it works wherever the app is
    // served from: CAP locally, the approuter with the HTML5 repository, or Work Zone. Never an absolute "/odata".
    service: sap.ui.require.toUrl("doccap/ui5/odata/v4/review"),
    documents: "Documents",
    fields: "ExtractedFields",
    lineItems: "LineItems",
    fieldsFilterKey: "document_ID",         // FK from fields / line items back to the document
    contentPath: "content",                 // media property on Documents: Documents(<id>)/content
    submitAction: "ReviewService.submit",   // bound action on Documents, body { target }
    extractAction: "ReviewService.extract", // ASSUMPTION: bound action on Documents that starts extraction for a received file
    fieldKeyProp: "name",                   // ASSUMPTION: property on a field row holding the DOX field name (documentNumber, netAmount, ...)
    validateAction: "ReviewService.validate" // bound action on Documents, body { target }; set to "" to skip the SAP checks (see validate() below)
  };

  const MOCK = new URLSearchParams(window.location.search).get("mock") === "1";

  // ---------------------------------------------------------------- helpers

  const TYPE_LABELS = { invoice: "Invoice", purchaseOrder: "Purchase order", paymentAdvice: "Payment advice" };

  // what the details panel calls each field, per document type (the same DOX field means different things)
  const DETAIL_LABELS = {
    invoice: { party: "Supplier", number: "Invoice number", date: "Invoice date", po: "PO number" },
    purchaseOrder: { party: "Buyer", number: "PO number", date: "PO date", po: null },
    paymentAdvice: { party: "Payer", number: "Advice number", date: "Advice date", po: null }
  };

  // what Document AI reads (the server's uploadTypes() is the source; this is the offline fallback)
  const DEFAULT_FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/tiff"];
  const MIME_BY_EXT = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", tif: "image/tiff", tiff: "image/tiff" };

  function mimeOf(file) {
    const t = String((file && file.type) || "").toLowerCase();
    if (t && t !== "application/octet-stream") { return t; }
    const ext = String((file && file.name) || "").split(".").pop().toLowerCase();
    return MIME_BY_EXT[ext] || t || "application/octet-stream";
  }

  // "Open in Grow" link templates from the server's config(): { invoice, salesOrder, billing, journalEntry }
  let sapLinks = null;
  let sapLinksLoading = null;

  /** SAP's own number of a submitted document, short for the lists, and its link into the SAP launchpad. */
  function sapRef(d) {
    const ref = String(d.submittedRef || "");
    const fill = (tpl, v) => (tpl ? tpl.replace(/\{(\w+)\}/g, (m, k) => encodeURIComponent(v[k] || "")) : null);
    let m = /(\w+)\/(\d{4})/.exec(ref);
    const links = sapLinks || {};
    if (d.docType === "paymentAdvice") {
      const p = /(\w+)\/(\d{4})/.exec(String(d.sapPaymentRef || ref));
      return p ? { no: p[1], url: fill(links.journalEntry, { number: p[1], year: p[2], companyCode: d.sapCompanyCode || "" }) } : null;
    }
    if (d.docType === "purchaseOrder") {
      m = /Sales order (\w+)/i.exec(ref);
      return m ? { no: m[1], url: fill(links.salesOrder, { number: m[1] }) } : null;
    }
    return m ? { no: m[1], url: fill(links.invoice, { number: m[1], year: m[2] }) } : (ref ? { no: ref, url: null } : null);
  }

  function idLiteral(id) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      ? id
      : "'" + String(id).replace(/'/g, "''") + "'";
  }

  function toUrl(path) {
    return sap.ui.require.toUrl("doccap/ui5/" + path);
  }

  function dateLabel(iso) {
    if (!iso) { return ""; }
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  }

  /**
   * One document as the UI sees it. The stage is derived (see stage.js), never read from a column.
   * If the service already exposes fieldCount / flaggedCount / submitted, those are used.
   * If it only has a free-text status, the stage falls back to that and the % is unknown.
   */
  function normDoc(d) {
    const hasCounts = typeof d.fieldCount === "number";
    const counts = hasCounts
      ? { submitted: !!d.submitted, status: d.status, fieldCount: d.fieldCount, flaggedCount: d.flaggedCount || 0 }
      : null;
    // the server decides the stage (Documents.stage); the local rule is only the fallback for mock data
    const st = stage.byKey(d.stage) || stage.byKey(hasCounts ? stage.keyOf(counts) : stage.keyFromStatus(d.status));
    const source = d.source || "Upload";
    // extraction state: running, or failed (shown on the document page; a failed run is not a stage)
    const run = String(d.intakeStatus || d.status || "").toLowerCase();
    const processing = ["processing", "extracting", "uploaded"].includes(run) && !(d.fieldCount > 0);

    return {
      id: d.ID,
      fileName: d.fileName || d.name || "(unnamed)",
      folder: d.folder || "Unfiled",
      stageKey: st.key,
      stage: st.text,
      state: st.state,
      icon: st.icon,
      barState: st.bar,
      pages: d.pages || d.pageCount || null,
      fieldCount: hasCounts ? d.fieldCount : null,
      flaggedCount: hasCounts ? counts.flaggedCount : (typeof d.attention === "number" ? d.attention : null),
      resolvedPct: hasCounts ? stage.resolvedPercent(counts) : null,
      source: source,
      sender: d.sender || null,
      subject: d.subject || null,
      intakeStatus: d.intakeStatus || null,
      processing: processing,
      failed: run === "failed",
      status: d.status || null,
      createdBy: d.createdBy || null,
      duplicateOf: d.duplicateOf || null,
      hashed: !!d.fileHash,
      // the server decides (srv/review-service.js); this only hides the icon where delete would be refused anyway:
      // a submitted document stays as the trace of what went to SAP, a running extraction must finish first
      canDelete: !(d.submitted || d.status === "Submitted") && !["extracting", "processing"].includes(run),
      errorText: d.errorText || null,
      docType: d.docType || null,
      typeLabel: d.status === "Needs type" ? "" : (TYPE_LABELS[d.docType] || ""),
      // the classifier could not decide (or the file has no text, like a scan): a person picks the type
      needsType: d.status === "Needs type",
      suggestedType: d.suggestedType || null,
      classifyConfidence: d.classifyConfidence == null ? null : Number(d.classifyConfidence),
      classifyMethod: d.classifyMethod || null,
      typeChosen: !!d.typeChosen,
      mimeType: d.mimeType || "application/pdf",
      // the SAP supplier when one was picked, else the name on the invoice
      supplier: d.sapSupplierName || d.supplierName || "",
      poNumber: d.purchaseOrderNumber || "",
      // under the file name in the lists: the type, plus the inbox sender when there is one
      // the type has its own column; under the name only where it came from, when that tells something
      subtitle: d.sender ? source + " · " + d.sender
        : (["manual", "upload"].includes(String(source).toLowerCase()) ? "" : source),
      typeText: d.status === "Needs type" ? "Not chosen" : (TYPE_LABELS[d.docType] || "–"),
      // SAP's own number after submit ("5105600551"), with a link into the SAP launchpad when the address is known
      sapNo: (sapRef(d) || {}).no || "",
      sapUrl: (sapRef(d) || {}).url || "",
      // the look of the lists (css/doctable.css): a coloured tag per type and per stage, an icon per file kind
      typeTone: d.status === "Needs type" ? "warning" : ({ invoice: "invoice", purchaseOrder: "order", paymentAdvice: "payment" }[d.docType] || "neutral"),
      typeIcon: d.status === "Needs type" ? "sap-icon://question-mark"
        : ({ invoice: "sap-icon://receipt", purchaseOrder: "sap-icon://cart", paymentAdvice: "sap-icon://money-bills" }[d.docType] || ""),
      stageTone: ({ review: "warning", needstype: "warning", ready: "success", submitted: "success", failed: "error",
        extracting: "info", extracted: "info", duplicate: "neutral" })[st.key] || "neutral",
      fileIcon: String(d.mimeType || "").indexOf("image/") === 0 ? "sap-icon://attachment-photo" : "sap-icon://pdf-attachment",
      // received (e.g. from BPA) and not extracted yet: the only state in which Extract may run
      canExtract: String(d.intakeStatus || "").toLowerCase() === "received" && !(d.fieldCount > 0),
      sourceText: d.sender ? source + " · " + d.sender : source,
      // the lists only show the source when it tells something: an inbox sender, not "Manual"/"Upload" on every row
      sourceNote: d.sender ? source + " · " + d.sender
        : (["manual", "upload"].includes(String(source).toLowerCase()) ? "" : source),
      uploadedAt: d.createdAt || null,
      uploadedLabel: dateLabel(d.createdAt)
    };
  }

    function groupOf(category) {
    if (!category) { return "General"; }
    return String(category).charAt(0).toUpperCase() + String(category).slice(1);
  }

  /** bbox is expected normalised 0..1, origin top-left: { x, y, w, h }. */
  function normField(f) {
    let bbox = f.bbox || null;
    if (Array.isArray(bbox) && bbox.length === 4) {
      bbox = { x: bbox[0], y: bbox[1], w: bbox[2], h: bbox[3] };
    }
    // the CAP service stores the box as separate x, y, w, h columns (decimals can arrive as strings)
    if (!bbox && f.x != null && f.y != null && f.w != null && f.h != null) {
      bbox = { x: Number(f.x), y: Number(f.y), w: Number(f.w), h: Number(f.h) };
    }
    const confidence = f.confidence == null || f.confidence === "" ? null : Number(f.confidence);
    return {
      id: f.ID || f.id,
      key: f[CONFIG.fieldKeyProp] || f.id || f.ID,   // what the validation rules and error messages refer to
      group: f.group || f.groupName || groupOf(f.category),
      label: f.label || f.name || f.fieldName || "Field",
      value: f.value == null ? "" : String(f.value),
      original: f.value == null ? "" : String(f.value),
      confidence: isNaN(confidence) ? null : confidence,
      page: f.page || f.pageNo || 1,
      bbox: bbox,
      reviewed: !!f.reviewed,
      flagged: !!f.flagged
    };
  }

  function normLineItem(l, i) {
    return {
      no: l.no || l.lineNo || i + 1,
      description: l.description || "",
      qty: l.qty ?? l.quantity ?? "",
      unitPrice: l.unitPrice ?? "",
      amount: l.amount ?? ""
    };
  }

  // ---------------------------------------------------------------- notifications

  const NOTE_ICON = {
    ExtractionFinished: "sap-icon://accept",
    ExtractionFailed: "sap-icon://error",
    DuplicateFound: "sap-icon://duplicate",
    ValidationFailed: "sap-icon://alert",
    SubmitSucceeded: "sap-icon://paper-plane",
    SubmitFailed: "sap-icon://error"
  };
  const NOTE_LABEL = {
    ExtractionFinished: "Extraction",
    ExtractionFailed: "Extraction",
    DuplicateFound: "Upload",
    ValidationFailed: "Validation",
    SubmitSucceeded: "Submit",
    SubmitFailed: "Submit"
  };
  const NOTE_PRIORITY = { ExtractionFailed: "High", SubmitFailed: "High", ValidationFailed: "Medium", DuplicateFound: "Medium" };

  function ago(iso) {
    const t = Date.parse(iso);
    if (isNaN(t)) { return ""; }
    const min = Math.floor((Date.now() - t) / 60000);
    if (min < 1) { return "just now"; }
    if (min < 60) { return min + " min ago"; }
    const h = Math.floor(min / 60);
    if (h < 24) { return h + (h === 1 ? " hour ago" : " hours ago"); }
    const d = Math.floor(h / 24);
    return d + (d === 1 ? " day ago" : " days ago");
  }

  // the bell: the event is the title, coloured by how it went (css/style.css "bell")
  const NOTE_EVENT = {
    ExtractionFinished: { event: "Extraction finished", tone: "success", icon: "sap-icon://accept" },
    ExtractionFailed: { event: "Extraction failed", tone: "error", icon: "sap-icon://error" },
    DuplicateFound: { event: "Already uploaded", tone: "warning", icon: "sap-icon://duplicate" },
    ValidationFailed: { event: "Validation failed", tone: "warning", icon: "sap-icon://alert" },
    SubmitSucceeded: { event: "Submitted to SAP", tone: "success", icon: "sap-icon://paper-plane" },
    SubmitFailed: { event: "Submit failed", tone: "error", icon: "sap-icon://error" }
  };
  // the server message repeats the event ("extraction failed. <reason>"); the reason is what is left
  const EVENT_WORDS = /^(extraction finished|extraction failed|submit failed|submitted to sap|validation failed|the same file was uploaded before)\s*[.:\-\u2013]?\s*/i;

  /** One notification as the bell sees it. The service message is "<file name>: <what happened>". */
  function normNotification(n) {
    const name = n.documentName || "Document";
    const prefix = name + ": ";
    const text = String(n.message || "");
    const description = text.startsWith(prefix) ? text.slice(prefix.length) : text;
    const kind = NOTE_EVENT[n.type] || { event: "Notification", tone: "info", icon: "sap-icon://bell" };
    const reason = description.replace(EVENT_WORDS, "").trim();
    return {
      id: n.ID,
      documentId: n.documentID,
      type: n.type,
      title: name,
      description: description,
      event: kind.event,
      tone: kind.tone,
      reason: reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : "",
      icon: kind.icon,
      label: NOTE_LABEL[n.type] || "Notification",
      priority: NOTE_PRIORITY[n.type] || "None",
      unread: !n.isRead,
      createdAt: n.createdAt,
      ago: ago(n.createdAt)
    };
  }

  // mock mode (?mock=1): a few events so the bell can be tried without the service
  const mockNotes = [
    { ID: "n1", documentID: "d1", documentName: "invoice-A.pdf", type: "ExtractionFinished", message: "invoice-A.pdf: extraction finished", isRead: false, createdAt: new Date(Date.now() - 4 * 60000).toISOString() },
    { ID: "n2", documentID: "d2", documentName: "scan-0042.pdf", type: "ExtractionFailed", message: "scan-0042.pdf: extraction failed - no readable text", isRead: false, createdAt: new Date(Date.now() - 3 * 3600000).toISOString() },
    { ID: "n3", documentID: "d3", documentName: "invoice-B.pdf", type: "SubmitSucceeded", message: "invoice-B.pdf: submitted to SAP", isRead: true, createdAt: new Date(Date.now() - 30 * 3600000).toISOString() }
  ];
  function mockNotifications() {
    return { items: mockNotes.map(normNotification), unread: mockNotes.filter((n) => !n.isRead).length };
  }

  // ---------------------------------------------------------------- real mode

  let csrf = null;

  async function fetchToken(force) {
    if (csrf && !force) { return csrf; }
    try {
      const r = await fetch(CONFIG.service + "/", {
        headers: { "X-CSRF-Token": "Fetch" },
        credentials: "same-origin"
      });
      csrf = r.headers.get("X-CSRF-Token") || "";
    } catch (e) {
      csrf = "";
    }
    return csrf;
  }

  async function http(method, path, opts) {
    opts = opts || {};
    const url = path.startsWith("http") || path.startsWith("/") ? path : CONFIG.service + "/" + path;
    const isWrite = method !== "GET";

    async function once(forceToken) {
      const headers = Object.assign({ Accept: "application/json" }, opts.headers || {});
      if (isWrite) { headers["X-CSRF-Token"] = await fetchToken(forceToken); }
      let body = opts.body;
      if (body && !(body instanceof Blob)) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(body);
      }
      return fetch(url, { method, headers, body, credentials: "same-origin" });
    }

    let res = await once(false);
    if (isWrite && res.status === 403) { res = await once(true); }   // stale CSRF token
    if (!res.ok) {
      let msg = res.status + " " + res.statusText;
      try { const j = await res.json(); msg = (j.error && j.error.message) || msg; } catch (e) { /* not JSON */ }
      throw new Error(msg);
    }
    if (res.status === 204) { return null; }
    const type = res.headers.get("Content-Type") || "";
    return type.includes("json") ? res.json() : null;
  }

  // ---------------------------------------------------------------- mock mode

  const mock = { docs: null, job: null, edits: {} };

  async function mockLoad() {
    if (mock.docs) { return; }
    const get = (f) => fetch(toUrl("mock/" + f)).then((r) => r.json());
    const [docs, job] = await Promise.all([get("documents.json"), get("dox-job.json")]);
    mock.docs = docs;
    mock.job = job;
  }

  // Which fields a mock document has flagged, in order. Every mock document shows the same
  // sample invoice, so the fields are adjusted to match that document's flaggedCount.
  const FLAG_ORDER = ["purchaseOrderNumber", "taxAmount", "dueDate", "senderBankAccount", "paymentTerms",
    "documentDate", "senderName", "netAmount", "grossAmount", "documentNumber", "currencyCode"];
  const TRUE_VALUES = { purchaseOrderNumber: "4500012873", taxAmount: "796.00" };   // what the page really says

  function mockFields(doc) {
    if (!doc.fieldCount) { return { fields: [], lineItems: [] }; }
    const mapped = doxMap.map(mock.job);
    const edits = mock.edits[doc.ID] || {};

    mapped.fields.forEach((f) => {
      const rank = FLAG_ORDER.indexOf(f.id);
      if (rank >= 0 && rank < doc.flaggedCount) {
        if (f.confidence == null || f.confidence >= 0.85) { f.confidence = 0.8; }
      } else if (f.confidence != null && f.confidence < 0.85) {
        f.confidence = 0.93;
        if (TRUE_VALUES[f.id]) { f.value = TRUE_VALUES[f.id]; }
      }
      if (edits[f.id]) { f.value = edits[f.id].value; f.reviewed = edits[f.id].reviewed !== false; }
    });
    return mapped;
  }

  // ---------------------------------------------------------------- mock SAP master data

  // Stands in for the two SAP systems so validation can be tried without CAP. Grow and RISE are different
  // systems with different vendors and purchase orders, which is why the check runs against the chosen target.
  // The sample invoice (Orion Aviation, PO 4500012873) passes on both once its flagged fields are right.
  const MOCK_SAP = {
    Grow: {
      name: "SAP Grow",
      currencies: ["MYR", "SGD", "USD"],
      vendors: ["Orion Aviation Supplies Sdn Bhd", "Skyline Ground Handling Sdn Bhd"],
      purchaseOrders: {
        "4500012873": { vendor: "Orion Aviation Supplies Sdn Bhd", currency: "MYR", open: true, openAmount: 12500 },
        "4500012990": { vendor: "Skyline Ground Handling Sdn Bhd", currency: "MYR", open: false, openAmount: 0 }
      }
    },
    RISE: {
      name: "SAP RISE",
      currencies: ["MYR", "SGD", "USD", "EUR"],
      vendors: ["Orion Aviation Supplies Sdn Bhd", "Changi Cabin Services Pte Ltd"],
      purchaseOrders: {
        "4500012873": { vendor: "Orion Aviation Supplies Sdn Bhd", currency: "MYR", open: true, openAmount: 11000 },
        "4500013100": { vendor: "Changi Cabin Services Pte Ltd", currency: "SGD", open: true, openAmount: 8000 }
      }
    }
  };

  function sameName(a, b) {
    const n = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
    return n(a) === n(b);
  }

  /** The business checks CAP does against SAP, on the field values the UI sends in the snapshot. */
  function mockSapChecks(target, snapshot) {
    const sap = MOCK_SAP[target] || MOCK_SAP.Grow;
    const v = {};
    ((snapshot && snapshot.fields) || []).forEach((f) => { v[f.key] = String(f.value == null ? "" : f.value).trim(); });
    const errors = [];
    const add = (field, rule, message) => errors.push({ field: field, rule: rule, severity: "Error", message: message, source: "SAP" });

    const vendorKnown = v.senderName && sap.vendors.some((x) => sameName(x, v.senderName));
    if (v.senderName && !vendorKnown) {
      add("senderName", "vendor", "Vendor “" + v.senderName + "” is not in " + sap.name + ". Check the spelling, or ask master data to create the vendor.");
    }

    if (v.currencyCode && /^[A-Z]{3}$/.test(v.currencyCode) && !sap.currencies.includes(v.currencyCode)) {
      add("currencyCode", "currency", "Currency " + v.currencyCode + " is not set up in " + sap.name + ".");
    }

    if (v.purchaseOrderNumber && /^\d{10}$/.test(v.purchaseOrderNumber)) {
      const po = sap.purchaseOrders[v.purchaseOrderNumber];
      if (!po) {
        add("purchaseOrderNumber", "po-missing", "Purchase order " + v.purchaseOrderNumber + " was not found in " + sap.name + ".");
      } else if (!po.open) {
        add("purchaseOrderNumber", "po-closed", "Purchase order " + v.purchaseOrderNumber + " is closed. Nothing more can be invoiced against it.");
      } else {
        if (vendorKnown && !sameName(po.vendor, v.senderName)) {
          add("senderName", "po-vendor", "Purchase order " + v.purchaseOrderNumber + " belongs to " + po.vendor + ", not " + v.senderName + ".");
        }
        if (/^[A-Z]{3}$/.test(v.currencyCode || "") && po.currency !== v.currencyCode) {
          add("currencyCode", "po-currency", "Purchase order " + v.purchaseOrderNumber + " is in " + po.currency + ", but the invoice is in " + v.currencyCode + ".");
        }
        const gross = validation.parseAmount(v.grossAmount);
        if (gross !== null && gross > po.openAmount) {
          add("grossAmount", "po-amount", "Invoice total " + gross.toFixed(2) + " is more than the " + po.openAmount.toFixed(2) + " still open on purchase order " + v.purchaseOrderNumber + ".");
        }
      }
    }
    return errors;
  }

  // ---------------------------------------------------------------- duplicate check before upload

  /** SHA-256 of the file as hex, the same value the server stores as fileHash. null where the browser cannot (plain http). */
  async function sha256Hex(file) {
    if (!(window.crypto && window.crypto.subtle && file.arrayBuffer)) { return null; }
    const digest = await window.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** Thrown by upload() when the same file is already there. Nothing was saved. err.original = the existing document. */
  function duplicateError(fileName, original) {
    const err = new Error("\"" + fileName + "\" was already uploaded" +
      (original.uploadedLabel ? " on " + original.uploadedLabel : "") + ". Nothing was saved.");
    err.duplicate = true;
    err.original = original;
    return err;
  }

  // ---------------------------------------------------------------- public API

  return {
    isMock: MOCK,

    /** the "Open in Grow" links are needed before rows are built; asked once */
    async _links() {
      if (MOCK || sapLinks) { return; }
      sapLinksLoading = sapLinksLoading || this.config().catch(() => { sapLinks = {}; });
      await sapLinksLoading;
    },

    async listDocuments() {
      await this._links();
      if (MOCK) {
        await mockLoad();
        return mock.docs.filter((d) => d.status !== "Duplicate").map(normDoc);
      }
      const r = await http("GET", CONFIG.documents + "?$orderby=createdAt desc&$top=500");
      return (r.value || []).map(normDoc);
    },

    /**
     * One page of the Documents list, filtered, sorted and paged on the server.
     * state: { stage, folder, statuses[], from, to, q, sort } (see docQuery.js). Returns { rows, count } where
     * count is the number of documents matching the filters (not just this page).
     */
    async queryDocuments(state, top, skip) {
      if (MOCK) {
        await mockLoad();
        const raw = mock.docs.filter((d) => d.status !== "Duplicate" &&
          (!(state.statuses && state.statuses.length) || state.statuses.includes(d.status)));
        const rows = docFilter.apply(raw.map(normDoc), state)
          .filter((d) => (!state.from || new Date(d.uploadedAt) >= state.from) &&
            (!state.to || new Date(d.uploadedAt) < new Date(state.to.getTime() + 864e5)));
        return { rows: rows.slice(skip || 0, (skip || 0) + top), count: rows.length };
      }
      await this._links();
      const r = await http("GET", CONFIG.documents + "?" + docQuery.page(state, top, skip));
      return { rows: (r.value || []).map(normDoc), count: Number(r["@odata.count"]) || 0 };
    },

    /** Folder names with how many documents each holds: [{ name, count }], from $apply=groupby on the server. */
    async listFolders() {
      if (MOCK) {
        await mockLoad();
        const n = {};
        mock.docs.forEach((d) => { const f = d.folder || "Unfiled"; n[f] = (n[f] || 0) + 1; });
        return Object.keys(n).sort().map((name) => ({ name: name, count: n[name] }));
      }
      const r = await http("GET", CONFIG.documents + "?" + docQuery.folders());
      return (r.value || []).map((x) => ({ name: x.folder || "Unfiled", count: Number(x.n) || 0 }));
    },

    async getDocument(id) {
      if (MOCK) {
        await mockLoad();
        const d = mock.docs.find((x) => x.ID === id);
        if (!d) { throw new Error("Document not found"); }
        return normDoc(d);
      }
      return normDoc(await http("GET", CONFIG.documents + "(" + idLiteral(id) + ")"));
    },

    /**
     * After an upload: is the new row a duplicate of an earlier file? The backend hashes the file and sets the
     * status "Duplicate" in the background, so this polls the row. Returns { duplicate: false } or
     * { duplicate: true, row, original } (original is null when it cannot be read any more).
     * "hashed" ends the wait early for a normal upload: the hash is stored a few ms before Duplicate is set.
     */
    async awaitDuplicate(docId) {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const found = async (row) => {
        let original = null;
        try { original = row.duplicateOf ? await this.getDocument(row.duplicateOf) : null; } catch (e) { original = null; }
        return { duplicate: true, row: row, original: original };
      };
      const end = Date.now() + 10000;
      while (Date.now() < end) {
        const row = await this.getDocument(docId);
        if (row.status === "Duplicate") { return found(row); }
        if (row.hashed || !["Uploaded", "Extracting"].includes(row.status)) {
          await sleep(500);
          const again = await this.getDocument(docId);
          return again.status === "Duplicate" ? found(again) : { duplicate: false };
        }
        await sleep(500);
      }
      return { duplicate: false };
    },

    /**
     * What the details panel shows for one document: { details: [{ label, value }], validationText,
     * validationState, validationIcon, issues: [{ text }] }. Empty values are left out.
     */
    async getDetails(docId) {
      const fields = await this.getFields(docId);
      const v = {};
      fields.forEach((f) => { if (f.value !== "") { v[f.key] = f.value; } });
      let raw = {};
      if (!MOCK) { raw = await http("GET", CONFIG.documents + "(" + idLiteral(docId) + ")"); }

      const L = DETAIL_LABELS[raw.docType] || DETAIL_LABELS.invoice;
      const details = [
        { label: "Type", value: raw.status === "Needs type" ? "Not chosen yet: open the review to choose it" : (TYPE_LABELS[raw.docType] || "") },
        { label: L.party, value: raw.supplierName || v.senderName },
        { label: raw.docType === "purchaseOrder" || raw.docType === "paymentAdvice" ? "SAP customer" : "SAP supplier",
          value: raw.sapSupplier ? raw.sapSupplierName + " (" + raw.sapSupplier + ")" : "" },
        { label: L.number, value: v.documentNumber },
        { label: L.date, value: v.documentDate },
        { label: "Amount", value: [v.grossAmount, v.currencyCode].filter(Boolean).join(" ") },
        // only an invoice refers to a purchase order; on a PO the number above is the PO itself
        { label: L.po, value: L.po ? (raw.purchaseOrderNumber || v.purchaseOrderNumber) : "" },
        { label: "Pages", value: raw.pageCount || raw.pages }
      ].filter((x) => x.label).filter((x) => x.value !== undefined && x.value !== null && x.value !== "")
        .map((x) => ({ label: x.label, value: String(x.value) }));

      // the stored SAP check (srv/review-service.js runs it after extraction and on every validate)
      let issues = [];
      try { issues = JSON.parse(raw.validationIssues || "[]") || []; } catch (e) { issues = []; }
      const errors = issues.filter((i) => String(i.severity || "").toLowerCase() === "error");
      const target = raw.validationTarget ? " (" + raw.validationTarget + ")" : "";
      let result = { validationText: "", validationState: "None", validationIcon: "" };
      if (raw.status === "Failed") {
        result = { validationText: "Extraction failed", validationState: "Error", validationIcon: "sap-icon://error" };
        if (raw.errorText) { errors.unshift({ message: raw.errorText }); }
      } else if (raw.validationStatus === "Valid") {
        result = { validationText: "Passes the SAP check" + target, validationState: "Success", validationIcon: "sap-icon://sys-enter-2" };
      } else if (raw.validationStatus === "Invalid") {
        result = {
          validationText: errors.length + (errors.length === 1 ? " problem" : " problems") + " for SAP" + target,
          validationState: "Error",
          validationIcon: "sap-icon://error"
        };
      } else if (!MOCK && fields.length) {
        result = { validationText: "Not checked against SAP yet", validationState: "None", validationIcon: "sap-icon://pending" };
      }
      // submitted: what became of it in SAP, read live
      let sap = null;
      if (!MOCK && (raw.submittedRef || raw.sapPaymentRef)) {
        try { sap = await this.sapStatus(docId); } catch (e) { sap = { status: "Unknown", state: "None", note: "Could not ask SAP: " + e.message, rows: [], links: [] }; }
      }
      return Object.assign({
        details: details,
        issues: errors.slice(0, 3).map((i) => ({ text: i.message || String(i) })),
        sap: sap
      }, result);
    },

    /**
     * What became of a submitted document in SAP, read live: { status, state, note, rows: [{label, value, link}],
     * links: [{text, url}] }, or null when nothing went to SAP (srv/lib/s4-status.js).
     */
    async sapStatus(docId) {
      if (MOCK) { return null; }
      const r = await http("GET", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.sapStatus()");
      if (!r || !r.status) { return null; }
      return { status: r.status, state: r.state || "None", note: r.note || "", rows: r.rows || [], links: r.links || [] };
    },

    async getFields(docId) {
      if (MOCK) {
        await mockLoad();
        const doc = mock.docs.find((x) => x.ID === docId);
        return mockFields(doc || { fieldCount: 0 }).fields.map(normField);
      }
      const r = await http("GET", CONFIG.fields + "?$filter=" + CONFIG.fieldsFilterKey + " eq " + idLiteral(docId) + " and lineNo eq 0");
      return (r.value || []).map(normField);
    },

    async getLineItems(docId) {
      if (MOCK) {
        await mockLoad();
        const doc = mock.docs.find((x) => x.ID === docId);
        return mockFields(doc || { fieldCount: 0 }).lineItems.map(normLineItem);
      }
      try {
        // the service keeps line item values as ExtractedFields rows with lineNo > 0, one row per value
        const r = await http("GET", CONFIG.fields + "?$filter=" + CONFIG.fieldsFilterKey + " eq " + idLiteral(docId) + " and lineNo gt 0&$orderby=lineNo");
        const byLine = {};
        (r.value || []).forEach((f) => { (byLine[f.lineNo] = byLine[f.lineNo] || {})[f.name] = f.value; });
        return Object.keys(byLine).map(Number).sort((a, b) => a - b).map((n, i) => {
          const l = byLine[n];
          return normLineItem({
            no: n, description: l.description, quantity: l.quantity,
            unitPrice: l.unitPrice, amount: l.netAmount != null ? l.netAmount : l.grossAmount
          }, i);
        });
      } catch (e) {
        return [];   // line items are optional in the UI
      }
    },

    /** Argument for pdfjsLib.getDocument(). */
    pdfSource(docId) {
      if (MOCK) { return { url: toUrl("mock/sample-invoice.pdf") }; }
      return {
        url: CONFIG.service + "/" + CONFIG.documents + "(" + idLiteral(docId) + ")/" + CONFIG.contentPath,
        withCredentials: true
      };
    },

    async saveField(docId, field) {
      if (MOCK) {
        (mock.edits[docId] = mock.edits[docId] || {})[field.id] = { value: field.value, reviewed: !!field.reviewed };
        return;
      }
      await http("PATCH", CONFIG.fields + "(" + idLiteral(field.id) + ")", {
        body: { value: field.value, reviewed: !!field.reviewed }   // false = "Undo" put the flag back
      });
    },

    /**
     * The review screen tells the data layer how many fields are still flagged, so the lists
     * show the right stage. With a real service the counts come from the fields themselves
     * (server side), so this does nothing there.
     */
    reportProgress(docId, counts) {
      if (!MOCK || !mock.docs) { return; }
      const d = mock.docs.find((x) => x.ID === docId);
      if (d && !d.submitted) { d.fieldCount = counts.fieldCount; d.flaggedCount = counts.flaggedCount; }
    },

    /**
     * Business checks against the SAP system the user picked ("Grow" | "RISE"). Runs in CAP, which can reach
     * both systems; the browser cannot.
     *
     * Contract (CAP: bound action on Documents, reads the document's saved fields, so unsaved edits must be
     * saved first; the review screen waits for them):
     *   POST Documents(<id>)/ReviewService.validate     body { target }
     *   -> { status: "VALID" | "INVALID",
     *        errors: [ { field, rule, severity: "Error" | "Warning", message } ] }
     * `field` is the DOX field name (documentNumber, purchaseOrderNumber, ...) or null for the whole document.
     * An action that returns a collection ({ value: [...] }) works too.
     *
     * What CAP should check: vendor exists, PO exists and is open, vendor / currency / open amount fit the PO,
     * duplicate invoice (same vendor + invoice number), posting period open, tax code valid. CAP should run the
     * same validation again inside submit and refuse to send an invalid document.
     *
     * snapshot is only used by the mock (it has no database). With CAP the saved fields are the source.
     *
     * @returns {Promise<{status: string, errors: Array, skipped?: boolean}>}
     */
    async validate(docId, target, snapshot) {
      if (MOCK) {
        await new Promise((resolve) => setTimeout(resolve, 600));   // feel like a service call
        const errors = mockSapChecks(target, snapshot);
        return { status: validation.statusOf(errors), errors: errors };
      }
      if (!CONFIG.validateAction) { return { status: "VALID", errors: [], skipped: true }; }

      const r = await http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/" + CONFIG.validateAction, {
        body: { target: target }
      });
      const list = r && (Array.isArray(r.errors) ? r.errors : (Array.isArray(r.value) ? r.value : null));
      if (!r || (!list && !r.status)) { throw new Error("The validation service returned an answer this app does not understand"); }

      const errors = validation.normalizeRemote(list);
      // never let an INVALID verdict through without something to show for it
      if (String(r.status || "").toUpperCase() === "INVALID" && validation.statusOf(errors) === "VALID") {
        errors.push({ field: null, rule: "sap", severity: validation.ERROR, message: "SAP validation failed.", source: "SAP" });
      }
      return { status: validation.statusOf(errors), errors: errors };
    },

    /** target: "Grow" | "RISE". Destination-based routing is the backend's job. */
    async submit(docId, target) {
      if (MOCK) {
        await mockLoad();
        const d = mock.docs.find((x) => x.ID === docId);
        if (d) { d.submitted = true; }
        return;
      }
      await http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/" + CONFIG.submitAction, {
        body: { target: target }
      });
    },

    // ---- notifications (the bell) ----
    // Returns { items: [newest 20], unread: n }. Polled by the shell; see srv notifications (spec 04).
    async notifications() {
      if (MOCK) { return mockNotifications(); }
      const [list, count] = await Promise.all([
        http("GET", "Notifications?$orderby=createdAt desc&$top=20"),
        http("GET", "Notifications?$filter=isRead eq false&$top=0&$count=true")
      ]);
      return { items: (list.value || []).map(normNotification), unread: Number(count["@odata.count"]) || 0 };
    },

    async markNotificationRead(id) {
      if (MOCK) { const n = mockNotes.find((x) => x.ID === id); if (n) { n.isRead = true; } return; }
      await http("POST", "Notifications(" + idLiteral(id) + ")/ReviewService.markRead", { body: {} });
    },

    async markAllNotificationsRead() {
      if (MOCK) { mockNotes.forEach((n) => { n.isRead = true; }); return; }
      await http("POST", "markAllRead", { body: {} });
    },

    /**
     * Settings decided by the server: { confidenceThreshold, target, sapLinks, askModel }.
     * askModel: an AI model answers what the rules do not; false = Ask AI suggests rule questions only.
     */
    async config() {
      if (MOCK) { return { confidenceThreshold: 0.85, target: "Grow", askModel: false }; }
      const r = await http("GET", "config()");
      sapLinks = r.sapLinks || {};
      return {
        confidenceThreshold: typeof r.confidenceThreshold === "number" ? r.confidenceThreshold : null,
        target: r.target || null,   // "Grow" | "RISE": the one SAP system of this deployment
        sapLinks: sapLinks,
        askModel: r.askModel === true
      };
    },

    // ---- SAP supplier of an invoice (review screen) ----

    /**
     * What is matched now: { supplier, name, how, message, hits: [{ supplier, name, score, blocked }] }.
     * how: picked | alias | exact | same-name (matched) · ambiguous | none (hits = suggestions) · unavailable (message says why)
     */
    async supplierMatch(docId) {
      if (MOCK) {
        return { supplier: null, name: null, how: "none", message: null,
          hits: [{ supplier: "1000001", name: "Orion Aviation Supplies Sdn Bhd", score: 0.67, blocked: false }] };
      }
      const r = await http("GET", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.supplierMatch()");
      return { supplier: r.supplier || null, name: r.name || null, how: r.how || "none", message: r.message || null, hits: r.hits || [] };
    },

    /** SAP suppliers (kind "customer": customers) by name or number, best first: [{ supplier, name, score, blocked }] */
    async searchSuppliers(query, kind) {
      if (MOCK) {
        const all = kind === "customer"
          ? [{ supplier: "54100001", name: "Domestic MY Customer 1" }, { supplier: "54100002", name: "Domestic MY Customer 2" }]
          : [{ supplier: "1000001", name: "Orion Aviation Supplies Sdn Bhd" }, { supplier: "1000002", name: "Skyline Ground Handling Sdn Bhd" }];
        const q = String(query || "").toLowerCase();
        return all.filter((s) => s.name.toLowerCase().includes(q) || s.supplier.includes(q)).map((s) => Object.assign({ score: 1, blocked: false }, s));
      }
      const lit = "'" + String(query || "").replace(/'/g, "''") + "'";
      const r = await http("GET", (kind === "customer" ? "searchCustomers" : "searchSuppliers") + "(query=" + encodeURIComponent(lit) + ")");
      return (r && r.value) || [];
    },

    /** A person picks the SAP supplier. The server checks it exists in SAP, remembers it, and validates again. */
    async setSupplier(docId, supplier, name) {
      if (MOCK) { return; }
      await http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.setSupplier", {
        body: { supplier: supplier, name: name || "" }
      });
    },

    // ---- the AI check (docs/agent-plan.md section 6; the shape is srv/lib/agent-state.js DocumentStatus) ----

    /**
     * The document's status: { check, aiCheck, readyToSubmit, submitNote, ... }. Reads only. In mock mode there is
     * no AI check: aiCheck.status "Off".
     */
    async documentStatus(docId) {
      if (MOCK) {
        return {
          check: { result: "NotChecked", problems: [] }, readyToSubmit: false, submitNote: null,
          aiCheck: { status: "Off", note: "Demo data: there is no AI check here.", source: null, fingerprint: null, explanations: [],
            suggestion: null, steps: [], decision: null, canApply: false, canDismiss: false, canCheckAgain: false }
        };
      }
      return http("GET", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.getDocumentStatus()");
    },

    /** Checks the document against SAP again and starts the AI check when it is needed; returns the status. */
    async checkDocument(docId) {
      if (MOCK) { return this.documentStatus(docId); }
      return http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.checkDocument", { body: {} });
    },

    /**
     * Applies the suggestion stored on the document. Only the fingerprint of the values the screen showed is sent,
     * never the changes: the server applies what it stored and checked. Returns the status after the re-check.
     */
    async applyAgentProposal(docId, fingerprint) {
      if (MOCK) { throw new Error("There is no AI check in demo mode."); }
      return http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.applyAgentProposal", { body: { fingerprint: fingerprint } });
    },

    /** Declines the suggestion stored on the document. Returns the status. */
    async dismissAgentProposal(docId) {
      if (MOCK) { throw new Error("There is no AI check in demo mode."); }
      return http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.dismissAgentProposal", { body: {} });
    },

    /** The recorded history of a document, newest first: [{ text, userName, at }] */
    async getHistory(docId) {
      if (MOCK) { return []; }
      const r = await http("GET", "History?$filter=documentID eq " + idLiteral(docId) + "&$orderby=changedAt desc&$top=200");
      return (r.value || []).map((h) => ({ text: h.text, userName: h.userName, at: h.changedAt }));
    },

    /** The logged-in user: { id, name, fullName }. name is the first name, "" when unknown. */
    async me() {
      if (MOCK) { return { id: "ana", name: "Ana", fullName: "Ana" }; }
      const r = await http("GET", "me()");
      return { id: r.id || null, name: r.name || "", fullName: r.fullName || "" };
    },

    /**
     * Ask AI. history = recent [{ role: "user" | "assistant", content }] (the backend keeps the last 10).
     * Returns { answer, citations: [{ documentId, label }], cards: [{ documentId, fileName, status, uploaded, supplier, amount }],
     * actions, source: "rules" | "ai", intent, facts }. In the answer text a document is written [doc:<id>].
     * intent and facts: what the rules understood (null for a model answer), for the suggested next questions (askSuggest.js).
     * Mock mode (?mock=1) answers from the mock document list.
     */
    async ask(question, history) {
      if (MOCK) {
        await mockLoad();
        const docs = mock.docs.map(normDoc);
        return { answer: "(Mock mode) " + chatbot.demoAnswer(question, docs), citations: [], cards: chatbot.demoCards(question, docs), actions: [], source: "mock", intent: null, facts: null };
      }
      const r = await http("POST", "ask", { body: { question: question, history: JSON.stringify(history || []) } });
      // the server sends a failed answer as { error: true, answer: <why> }; it is thrown like any other error
      if (r && r.error) { throw new Error(r.answer || "The AI could not answer."); }
      return {
        answer: (r && r.answer) || "", citations: (r && r.citations) || [], cards: (r && r.cards) || [], actions: (r && r.actions) || [],
        source: (r && r.source) || null, intent: (r && r.intent) || null, facts: (r && r.facts) || null
      };
    },

    /** Start extraction for a file that is already stored (for example one BPA delivered). */
    async extract(docId) {
      if (MOCK) {
        await mockLoad();
        const d = mock.docs.find((x) => x.ID === docId);
        if (!d) { throw new Error("Document not found"); }
        d.intakeStatus = "Processing";
        // pretend extraction finishes a few seconds later
        setTimeout(() => { d.fieldCount = 11; d.flaggedCount = 2; d.pages = d.pages || 2; d.intakeStatus = "Done"; }, 4000);
        return normDoc(d);
      }
      await http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/" + CONFIG.extractAction, { body: {} });
      return this.getDocument(docId);
    },

    /**
     * Delete a document; its extracted fields go with it (composition). The server refuses a submitted document
     * and one whose extraction is still running, with a message the screen shows. The mock follows the same rules.
     */
    async deleteDocument(docId) {
      if (MOCK) {
        await mockLoad();
        const i = mock.docs.findIndex((x) => x.ID === docId);
        if (i < 0) { throw new Error("Document not found"); }
        const d = mock.docs[i];
        if (d.submitted || d.status === "Submitted") { throw new Error("A submitted document cannot be deleted: it was already sent to SAP."); }
        if (["processing", "extracting"].includes(String(d.intakeStatus || d.status || "").toLowerCase())) {
          throw new Error("Extraction is still running. Delete the document when it has finished.");
        }
        mock.docs.splice(i, 1);
        return;
      }
      // If-Match: * because managed documents carry an ETag and the UI does not track it
      await http("DELETE", CONFIG.documents + "(" + idLiteral(docId) + ")", { headers: { "If-Match": "*" } });
    },

    /**
     * The document that already holds this exact file (same bytes, any name), or null. Used before an upload so a
     * duplicate is never saved. The oldest copy is the original, like the server's own check.
     */
    async findOriginal(file) {
      if (MOCK) {
        await mockLoad();
        // the mock has no file contents: same file name = same file
        const same = mock.docs.find((x) => x.fileName === file.name && x.status !== "Duplicate");
        return same ? normDoc(same) : null;
      }
      const hash = await sha256Hex(file);
      if (!hash) { return null; }   // the server still checks after the upload (Extract dialog fallback)
      const r = await http("GET", CONFIG.documents + "?$filter=fileHash eq '" + hash + "' and status ne 'Duplicate'&$orderby=createdAt asc&$top=1");
      const d = (r.value || [])[0];
      return d ? normDoc(d) : null;
    },

    /**
     * Upload a file. When the same file is already there, nothing is saved and this throws an error with
     * err.duplicate = true and err.original (the existing document): the caller asks "open it or cancel".
     */
    async upload(file, folder, docType) {
      let original = null;
      try { original = await this.findOriginal(file); } catch (e) { original = null; }   // a failed check must not block uploads
      if (original) { throw duplicateError(file.name, original); }

      if (MOCK) {
        await mockLoad();
        const doc = {
          ID: "u" + Date.now(),
          fileName: file.name,
          folder: folder || "Unfiled",
          createdAt: new Date().toISOString(),
          pages: null,
          fieldCount: 0,
          flaggedCount: 0,
          submitted: false,
          source: "Upload",
          intakeStatus: "Processing",
          createdBy: "ana"   // the mock user
        };
        mock.docs.unshift(doc);
        // pretend extraction finishes a few seconds later
        setTimeout(() => { doc.fieldCount = 11; doc.flaggedCount = 2; doc.pages = 2; doc.intakeStatus = "Done"; }, 4000);
        return normDoc(doc);
      }
      const mime = mimeOf(file);
      const body = { fileName: file.name, mimeType: mime, folder: folder || "Unfiled" };
      if (docType) { body.docType = docType; }   // chosen on the upload screen: kept, never reclassified
      const created = await http("POST", CONFIG.documents, { body: body });
      await http("PUT", CONFIG.documents + "(" + idLiteral(created.ID) + ")/" + CONFIG.contentPath, {
        body: file,
        headers: { "Content-Type": mime }
      });
      return normDoc(created);
    },

    /** What the upload screen accepts: { mimeTypes: [...], maxMb, source } (the server asks Document AI). */
    async uploadTypes() {
      const fallback = { mimeTypes: DEFAULT_FILE_TYPES.slice(), maxMb: 20, source: "default" };
      if (MOCK) { return fallback; }
      try {
        const r = await http("GET", "uploadTypes()");
        return { mimeTypes: (r && r.mimeTypes && r.mimeTypes.length) ? r.mimeTypes : fallback.mimeTypes, maxMb: (r && r.maxMb) || 20, source: (r && r.source) || "default" };
      } catch (e) {
        return fallback;   // the upload screen still works; the server checks every file again
      }
    },

    /** Set (or correct) the document type: the server throws the old fields away and extracts again. */
    async setType(docId, docType) {
      if (MOCK) {
        await mockLoad();
        const d = mock.docs.find((x) => x.ID === docId);
        if (d) { d.docType = docType; }
        return d ? normDoc(d) : null;
      }
      await http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/ReviewService.setType", { body: { docType: docType } });
      return this.getDocument(docId);
    },

    /** The file's type as the server expects it; some browsers leave it empty for TIFF and others. */
    mimeOf: function (file) { return mimeOf(file); },
    DEFAULT_FILE_TYPES: DEFAULT_FILE_TYPES
  };
});