/**
 * Data access for the Document AI UI.
 *
 * Everything that touches your OData service lives in this one file. Two modes:
 *   - real:  talks to the CAP service configured in CONFIG below
 *   - mock:  open the app with ?mock=1 to use webapp/mock/*.json and the sample PDF
 *
 * The entity and field names below are ASSUMPTIONS about the doc-cap service.
 * If yours differ, change CONFIG and the norm*() functions only; no view or
 * controller reads raw service data.
 */
sap.ui.define([], function () {
  "use strict";

  const CONFIG = {
    service: "/odata/v4/review",            // base path of the CAP service (via approuter in CF)
    documents: "Documents",
    fields: "ExtractedFields",
    lineItems: "LineItems",
    fieldsFilterKey: "document_ID",         // FK from fields / line items back to the document
    contentPath: "content",                 // media property on Documents: Documents(<id>)/content
    submitAction: "ReviewService.submit"    // bound action on Documents, body { target }
  };

  const MOCK = new URLSearchParams(window.location.search).get("mock") === "1";

  // ---------------------------------------------------------------- helpers

  const STATUS = {
    needsattention: "Needs attention",
    inreview: "In review",
    review: "In review",
    extracted: "In review",
    ready: "Ready",
    reviewed: "Ready",
    approved: "Ready",
    submitted: "Submitted",
    done: "Submitted"
  };

  const STATE = {
    "Needs attention": "Warning",
    "In review": "Information",
    "Ready": "Success",
    "Submitted": "None"
  };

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
    return isNaN(d) ? "" : d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  }

  function normDoc(d) {
    const raw = String(d.status || "").toLowerCase().replace(/[\s_-]/g, "");
    const status = STATUS[raw] || d.status || "In review";
    return {
      id: d.ID,
      fileName: d.fileName || d.name || "(unnamed)",
      folder: d.folder || "Unfiled",
      status: status,
      state: /fail|error/i.test(status) ? "Error" : (STATE[status] || "None"),
      pages: d.pages || d.pageCount || null,
      attention: typeof d.attention === "number" ? d.attention : (d.needsAttention ?? null),
      uploadedAt: d.createdAt || null,
      uploadedLabel: dateLabel(d.createdAt)
    };
  }

  /** bbox is expected normalised 0..1, origin top-left: { x, y, w, h }. */
  function normField(f) {
    let bbox = f.bbox || null;
    if (Array.isArray(bbox) && bbox.length === 4) {
      bbox = { x: bbox[0], y: bbox[1], w: bbox[2], h: bbox[3] };
    }
    return {
      id: f.ID || f.id,
      group: f.group || f.groupName || "General",
      label: f.label || f.name || f.fieldName || "Field",
      value: f.value == null ? "" : String(f.value),
      original: f.value == null ? "" : String(f.value),
      confidence: typeof f.confidence === "number" ? f.confidence : null,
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

  const mock = { docs: null, fields: null, items: null };

  async function mockLoad() {
    if (mock.docs) { return; }
    const get = (f) => fetch(toUrl("mock/" + f)).then((r) => r.json());
    const [docs, fields, items] = await Promise.all([get("documents.json"), get("fields.json"), get("lineitems.json")]);
    mock.docs = docs;
    mock.fields = fields;
    mock.items = items;
  }

  // ---------------------------------------------------------------- public API

  return {
    isMock: MOCK,

    async listDocuments() {
      if (MOCK) {
        await mockLoad();
        return mock.docs.map(normDoc);
      }
      const r = await http("GET", CONFIG.documents + "?$orderby=createdAt desc&$top=500");
      return (r.value || []).map(normDoc);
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

    async getFields(docId) {
      if (MOCK) {
        await mockLoad();
        return mock.fields.map((f) => normField(Object.assign({}, f)));   // every mock doc shows the same sample invoice
      }
      const r = await http("GET", CONFIG.fields + "?$filter=" + CONFIG.fieldsFilterKey + " eq " + idLiteral(docId));
      return (r.value || []).map(normField);
    },

    async getLineItems(docId) {
      if (MOCK) {
        await mockLoad();
        return mock.items.map(normLineItem);
      }
      try {
        const r = await http("GET", CONFIG.lineItems + "?$filter=" + CONFIG.fieldsFilterKey + " eq " + idLiteral(docId));
        return (r.value || []).map(normLineItem);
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

    async saveField(field) {
      if (MOCK) { return; }
      await http("PATCH", CONFIG.fields + "(" + idLiteral(field.id) + ")", {
        body: { value: field.value, reviewed: true }
      });
    },

    /** target: "Grow" | "RISE". Destination-based routing is the backend's job. */
    async submit(docId, target) {
      if (MOCK) {
        await mockLoad();
        const d = mock.docs.find((x) => x.ID === docId);
        if (d) { d.status = "Submitted"; d.attention = 0; }
        return;
      }
      await http("POST", CONFIG.documents + "(" + idLiteral(docId) + ")/" + CONFIG.submitAction, {
        body: { target: target }
      });
    },

    async upload(file, folder) {
      if (MOCK) {
        await mockLoad();
        const doc = {
          ID: "u" + Date.now(),
          fileName: file.name,
          folder: folder || "Unfiled",
          status: "In review",
          pages: null,
          attention: 0,
          createdAt: new Date().toISOString()
        };
        mock.docs.unshift(doc);
        return normDoc(doc);
      }
      const created = await http("POST", CONFIG.documents, {
        body: { fileName: file.name, mediaType: file.type || "application/pdf", folder: folder || "Unfiled" }
      });
      await http("PUT", CONFIG.documents + "(" + idLiteral(created.ID) + ")/" + CONFIG.contentPath, {
        body: file,
        headers: { "Content-Type": file.type || "application/pdf" }
      });
      return normDoc(created);
    }
  };
});
