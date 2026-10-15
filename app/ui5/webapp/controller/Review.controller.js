sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/ui/core/routing/History",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "../model/stage",
  "../model/summary",
  "../model/history"
], function (Controller, JSONModel, History, MessageBox, MessageToast, api, stage, summary, history) {
  "use strict";

  const THUMB_WIDTH = 84;
  const SUBMIT_ANYWAY = "Submit anyway";

  return Controller.extend("doccap.ui5.controller.Review", {

    // ================================================================ lifecycle

    onInit: function () {
      this._router = this.getOwnerComponent().getRouter();
      this._docId = null;
      this._flat = [];        // all fields in reading order
      this._byId = {};
      this._selected = null;
      this._active = false;

      // PDF state
      this._pdf = null;
      this._page = 1;
      this._zoom = 1;
      this._renderSeq = 0;
      this._renderTask = null;
      this._stripToken = 0;
      this._hlField = null;
      this._hostReady = new Promise((resolve) => { this._resolveHost = resolve; });

      this.getView().setModel(new JSONModel(this._emptyModel()), "review");

      this._router.getRoute("review").attachPatternMatched(this._onMatched, this);
      this._router.attachRouteMatched((e) => {
        this._active = e.getParameter("name") === "review";
        if (!this._active) { this._stopPoll(); }
      });

      this._onKey = this._handleKey.bind(this);
      document.addEventListener("keydown", this._onKey);
    },

    onExit: function () {
      this._stopPoll();
      document.removeEventListener("keydown", this._onKey);
      if (this._resizeObserver) { this._resizeObserver.disconnect(); }
      if (this._pdf) { try { this._pdf.destroy(); } catch (e) { /* ignore */ } }
    },

    onAfterRendering: function () {
      // One delegated listener: focusing any field input selects that field and highlights it on the PDF.
      const scroll = this.byId("fieldsScroll");
      const dom = scroll && scroll.getDomRef();
      if (!dom || dom.__docaiBound) { return; }
      dom.__docaiBound = true;
      dom.addEventListener("focusin", (ev) => {
        const el = ev.target.closest && ev.target.closest(".docaiField[data-fid]");
        if (!el) { return; }
        const field = this._byId[el.getAttribute("data-fid")];
        if (field && field !== this._selected) { this._select(field, { focus: false }); }
      });
    },

    _emptyModel: function () {
      return {
        doc: {},
        groups: [],
        attention: [],
        lineItems: [],
        counts: { total: 0, needs: 0, reviewed: 0 },
        progress: 0,
        progressText: "",
        pageText: "",
        footerText: "",
        target: "Grow",
        processing: false,
        failed: false,
        errorText: "",
        steps: [],
        summaryOpen: true,
        summary: "",
        checks: [],
        history: []
      };
    },

    _later: function (fn) {
      setTimeout(fn, 60);   // let UI5 finish re-rendering before touching its DOM
    },

    // ================================================================ loading

    _onMatched: async function (e) {
      const docId = e.getParameter("arguments").docId;
      const view = this.getView();
      const model = view.getModel("review");

      this._stopPoll();
      this._docId = docId;
      this._selected = null;
      this._flat = [];
      this._byId = {};
      this._hlField = null;
      model.setData(this._emptyModel());
      view.setBusy(true);

      try {
        const [doc, fields, items] = await Promise.all([
          api.getDocument(docId),
          api.getFields(docId),
          api.getLineItems(docId)
        ]);
        if (this._docId !== docId) { return; }   // user already moved on
        this._buildModel(doc, fields, items);
        if (doc.processing) { this._startPoll(); }
      } catch (err) {
        view.setBusy(false);
        MessageBox.error("Could not load this document: " + err.message);
        return;
      }

      try {
        await this._hostReady;
        await this._openPdf(api.pdfSource(docId));
      } catch (err) {
        MessageBox.error("The PDF could not be shown: " + err.message);
      }

      view.setBusy(false);
      const first = this._flat.find((f) => f.needs) || this._flat[0];
      if (first && this._docId === docId) { this._select(first, { focus: false }); }
    },

    _buildModel: function (doc, fields, items) {
      const settings = this.getOwnerComponent().getModel("settings");
      this._threshold = settings.getProperty("/threshold");

      const groups = [];
      const index = {};
      fields.forEach((f, i) => {
        f._order = i;
        this._derive(f);
        this._byId[f.id] = f;
        if (!index[f.group]) {
          index[f.group] = { name: f.group, expanded: true, fields: [] };
          groups.push(index[f.group]);
        }
        index[f.group].fields.push(f);
      });

      // reading order for N / P: page, then top-to-bottom, then left-to-right
      this._flat = fields.slice().sort((a, b) => {
        if (a.page !== b.page) { return a.page - b.page; }
        if (a.bbox && b.bbox) {
          const dy = a.bbox.y - b.bbox.y;
          if (Math.abs(dy) > 0.004) { return dy; }
          return a.bbox.x - b.bbox.x;
        }
        return a._order - b._order;
      });

      const model = this.getView().getModel("review");
      history.seed(this._docId, doc);
      model.setProperty("/doc", doc);
      model.setProperty("/processing", !!doc.processing);
      model.setProperty("/failed", !!doc.failed);
      model.setProperty("/errorText", doc.errorText || "");
      model.setProperty("/groups", groups);
      model.setProperty("/lineItems", items);
      this._recompute();
    },

    // ================================================================ field state

    _derive: function (f) {
      const low = f.flagged || f.value === "" || (f.confidence != null && f.confidence < this._threshold);
      const pct = f.confidence == null ? "" : Math.round(f.confidence * 100) + "%";
      const edited = f.value !== f.original;

      f.needs = !f.reviewed && low;
      f.inputState = f.needs ? "Warning" : "None";
      f.stateText = f.needs ? "Low confidence. Check this value against the document." : "";
      f.confidenceText = pct;
      f.state = f.reviewed ? "Success" : (f.needs ? "Warning" : "None");
      f.icon = f.reviewed ? "sap-icon://accept" : (f.needs ? "sap-icon://alert" : "");
      f.meta = [
        pct ? "Confidence " + pct : "",
        "page " + f.page,
        f.reviewed ? (edited ? "Edited" : "Confirmed") : (f.needs ? "Needs attention" : "")
      ].filter(Boolean).join(" · ");
    },

    _recompute: function () {
      const model = this.getView().getModel("review");
      const needs = this._flat.filter((f) => f.needs);
      const total = this._flat.length;
      const reviewed = this._flat.filter((f) => f.reviewed).length;

      model.setProperty("/attention", needs);
      model.setProperty("/counts", { total: total, needs: needs.length, reviewed: reviewed });
      model.setProperty("/progress", total ? Math.round(((total - needs.length) / total) * 100) : 0);
      model.setProperty("/progressText", (total - needs.length) + " of " + total + " fields clear");
      const doc0 = model.getProperty("/doc") || {};
      model.setProperty("/footerText", doc0.processing ? "Extracting fields…" : (needs.length
        ? needs.length + (needs.length === 1 ? " field still needs" : " fields still need") + " attention"
        : "All fields are confirmed"));

      // the document's stage follows from the field counts (one rule, in stage.js)
      const doc = model.getProperty("/doc");
      if (doc && doc.stageKey !== "submitted" && !doc.processing) {
        const st = stage.byKey(stage.keyOf({ submitted: false, fieldCount: total, flaggedCount: needs.length }));
        doc.stageKey = st.key;
        doc.stage = st.text;
        doc.state = st.state;
        api.reportProgress(this._docId, { fieldCount: total, flaggedCount: needs.length });
      }

      // pipeline across the top, summary + checks, and what people did on this document
      model.setProperty("/steps", this._steps(doc || {}, needs.length, total));
      const sum = summary.summarise(doc, this._flat, model.getProperty("/lineItems"));
      model.setProperty("/summary", sum.text);
      model.setProperty("/checks", sum.checks.map((c) => ({
        text: c.text,
        state: c.ok ? "Success" : "Warning",
        icon: c.ok ? "sap-icon://accept" : "sap-icon://alert"
      })));
      model.setProperty("/history", history.list(this._docId));

      model.refresh(true);
      this._updateBadges();
    },

    /** The four stages (stage.js) as a stepper: done / current / todo, plus busy and error for stage 1. */
    _steps: function (doc, needs, total) {
      const cur = stage.STAGES.findIndex((s) => s.key === doc.stageKey);
      const pct = total ? Math.round(((total - needs) / total) * 100) : 0;

      return stage.STAGES.map((s, i) => {
        let state = i < cur ? "done" : (i === cur ? "current" : "todo");
        let sub = "";

        if (s.key === "extracted") {
          if (doc.failed) { state = "error"; sub = "Extraction failed"; }
          else if (doc.processing) { state = "busy"; sub = "Reading the document"; }
          else { sub = total ? total + " fields found" : "No fields found"; }
        } else if (s.key === "review") {
          sub = state === "current" ? needs + (needs === 1 ? " field flagged" : " fields flagged")
            : (state === "done" ? "All checked" : "Flagged fields");
        } else if (s.key === "ready") {
          sub = state === "current" ? "Ready to submit" : (state === "done" ? "Ready" : (total ? pct + "% fields resolved" : "All fields resolved"));
        } else {
          sub = "Sent to Grow / RISE";
        }
        if (s.key === "submitted" && doc.stageKey === "submitted") { state = "done"; }

        return { n: i + 1, key: s.key, title: s.text, sub: sub, state: state };
      });
    },

    // ================================================================ extraction in progress

    /** While extraction runs, ask for the document every 2 seconds; when it is done, load its fields. */
    _startPoll: function () {
      this._stopPoll();
      const id = this._docId;
      this._poll = setInterval(async () => {
        if (this._docId !== id || !this._active) { this._stopPoll(); return; }
        try {
          const doc = await api.getDocument(id);
          if (this._docId !== id) { return; }
          if (!doc.processing) {
            this._stopPoll();
            await this._onExtracted(id, doc);
          }
        } catch (err) { /* try again on the next tick */ }
      }, 2000);
    },

    _stopPoll: function () {
      if (this._poll) { clearInterval(this._poll); this._poll = null; }
    },

    _onExtracted: async function (id, doc) {
      try {
        const [fields, items] = await Promise.all([api.getFields(id), api.getLineItems(id)]);
        if (this._docId !== id) { return; }
        this._flat = [];
        this._byId = {};
        this._selected = null;
        this._buildModel(doc, fields, items);
        this.getOwnerComponent().getEventBus().publish("doccap", "docsChanged");   // lists and counts catch up
        if (doc.failed) {
          history.add(id, "Extraction failed" + (doc.errorText ? ": " + doc.errorText : ""));
          this.getView().getModel("review").setProperty("/history", history.list(id));
        } else {
          MessageToast.show(this._flat.length + " fields extracted");
          const first = this._flat.find((f) => f.needs) || this._flat[0];
          if (first) { this._select(first, { focus: false }); }
        }
      } catch (err) {
        MessageBox.error("Could not load the extracted fields: " + err.message);
      }
    },

    onRetry: async function () {
      const id = this._docId;
      const view = this.getView();
      view.setBusy(true);
      try {
        await api.extract(id);
        const doc = await api.getDocument(id);
        this._flat = [];
        this._byId = {};
        this._buildModel(doc, [], []);
        this.getOwnerComponent().getEventBus().publish("doccap", "docsChanged");
        if (doc.processing) { this._startPoll(); }
      } catch (err) {
        MessageBox.error("Could not start extraction: " + err.message);
      } finally {
        view.setBusy(false);
      }
    },

    _persist: function (f) {
      const key = f.value + "|" + f.reviewed;

      // History: one entry per distinct decision (a change event and a submit event can both arrive)
      if (f._logged !== key) {
        f._logged = key;
        history.add(this._docId, f.value !== f.original
          ? "Edited " + f.label + ": " + (f.original || "(empty)") + " → " + (f.value || "(empty)")
          : "Confirmed " + f.label);
        this.getView().getModel("review").setProperty("/history", history.list(this._docId));
      }

      if (f._persisted === key) { return; }
      api.saveField(this._docId, f).then(() => { f._persisted = key; }).catch((err) => {
        MessageToast.show("Could not save \"" + f.label + "\": " + err.message);
      });
    },

    _confirm: function (f, advance) {
      if (!f) { return; }
      f.reviewed = true;
      this._derive(f);
      this._recompute();
      this._persist(f);
      this._markSelected(f.id);

      const auto = this.getOwnerComponent().getModel("settings").getProperty("/autoAdvance");
      if (advance && auto) { this._step(1); }
    },

    // ================================================================ field events

    onFieldChange: function (e) {
      const f = e.getSource().getBindingContext("review").getObject();
      f.reviewed = true;   // typing a value is a decision
      this._derive(f);
      this._recompute();
      this._persist(f);
    },

    onFieldSubmit: function (e) {
      const f = e.getSource().getBindingContext("review").getObject();
      if (e.getParameter("value") !== undefined) { f.value = e.getParameter("value"); }
      this._confirm(f, true);
    },

    onAttentionPress: function (e) {
      this._select(e.getSource().getBindingContext("review").getObject());
    },

    // ================================================================ selection + stepping

    _select: function (f, opts) {
      opts = opts || {};
      this._selected = f;

      const groups = this.getView().getModel("review").getProperty("/groups");
      const group = groups.find((g) => g.name === f.group);
      if (group && !group.expanded) {
        group.expanded = true;
        this.getView().getModel("review").refresh(true);
      }

      this._later(() => {
        this._markSelected(f.id);
        if (opts.focus !== false) { this._focusField(f.id); }
      });
      this._highlight(f);
    },

    _markSelected: function (id) {
      const root = this.getView().getDomRef();
      if (!root) { return; }
      root.querySelectorAll(".docaiField.docaiSel").forEach((n) => n.classList.remove("docaiSel"));
      const el = root.querySelector('.docaiField[data-fid="' + window.CSS.escape(id) + '"]');
      if (el) {
        el.classList.add("docaiSel");
        el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    },

    _focusField: function (id) {
      const root = this.getView().getDomRef();
      const input = root && root.querySelector('.docaiField[data-fid="' + window.CSS.escape(id) + '"] input');
      if (input) { input.focus(); input.select(); }
    },

    _step: function (dir) {
      const flat = this._flat;
      const n = flat.length;
      if (!n) { return; }
      if (!flat.some((f) => f.needs)) {
        MessageToast.show("No more flagged fields");
        return;
      }
      let start = this._selected ? flat.indexOf(this._selected) : (dir > 0 ? -1 : n);
      for (let i = 1; i <= n; i++) {
        const idx = (((start + dir * i) % n) + n) % n;
        if (flat[idx].needs) {
          this._select(flat[idx]);
          return;
        }
      }
    },

    _handleKey: function (ev) {
      if (!this._active || ev.ctrlKey || ev.metaKey || ev.altKey) { return; }
      if (document.querySelector(".sapMDialog, .sapMPopover")) { return; }   // a dialog is open

      const t = ev.target;
      const tag = (t.tagName || "").toUpperCase();
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
      const key = ev.key;

      if (!typing && (key === "n" || key === "N")) {
        ev.preventDefault();
        this._step(1);
      } else if (!typing && (key === "p" || key === "P")) {
        ev.preventDefault();
        this._step(-1);
      } else if (key === "Enter" && !typing && (tag === "BODY" || (t.closest && t.closest(".docaiPdf, .docaiField")))) {
        // Enter inside an input is handled by that input's submit event.
        ev.preventDefault();
        this._confirm(this._selected, true);
      }
    },

    // ================================================================ PDF.js

    onPdfHostRendered: function () {
      const host = document.getElementById("docai-pdf");
      if (!host || host.dataset.ready) { return; }

      host.innerHTML =
        '<div class="docaiStrip"></div>' +
        '<div class="docaiStageWrap"><div class="docaiStage">' +
        '<canvas></canvas><div class="docaiHl" hidden></div>' +
        '</div></div>';
      host.dataset.ready = "1";

      this._strip = host.querySelector(".docaiStrip");
      this._wrap = host.querySelector(".docaiStageWrap");
      this._stage = host.querySelector(".docaiStage");
      this._canvas = host.querySelector("canvas");
      this._hl = host.querySelector(".docaiHl");

      this._strip.addEventListener("click", (ev) => {
        const thumb = ev.target.closest("[data-page]");
        if (thumb) { this._goto(parseInt(thumb.dataset.page, 10)); }
      });

      // re-fit when the splitter or window changes the pane width
      let timer = null;
      let lastWidth = this._wrap.clientWidth;
      this._resizeObserver = new ResizeObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (Math.abs(this._wrap.clientWidth - lastWidth) > 4) {
            lastWidth = this._wrap.clientWidth;
            this._renderPage();
          }
        }, 150);
      });
      this._resizeObserver.observe(this._wrap);

      if (this._pdf) { this._buildStrip(); this._renderPage(); }   // DOM was recreated
      this._resolveHost();
    },

    _openPdf: async function (source) {
      if (!window.pdfjsLib) { throw new Error("PDF.js is not loaded (check lib/pdfjs in index.html)"); }
      if (this._pdf) {
        try { this._pdf.destroy(); } catch (e) { /* ignore */ }
        this._pdf = null;
      }
      this._pdf = await window.pdfjsLib.getDocument(source).promise;
      this._page = 1;
      this._zoom = 1;
      await this._renderPage();
      this._buildStrip();   // thumbnails fill in the background
    },

    _renderPage: async function () {
      if (!this._pdf || !this._canvas) { return; }
      const seq = ++this._renderSeq;

      if (this._renderTask) {
        this._renderTask.cancel();
        try { await this._renderTask.promise; } catch (e) { /* cancelled */ }
        this._renderTask = null;
      }
      if (seq !== this._renderSeq) { return; }

      const page = await this._pdf.getPage(this._page);
      if (seq !== this._renderSeq) { return; }

      const base = page.getViewport({ scale: 1 });
      const available = Math.max(200, this._wrap.clientWidth - 32);
      const viewport = page.getViewport({ scale: (available / base.width) * this._zoom });
      const dpr = window.devicePixelRatio || 1;

      const cv = this._canvas;
      cv.width = Math.floor(viewport.width * dpr);
      cv.height = Math.floor(viewport.height * dpr);
      cv.style.width = viewport.width + "px";
      cv.style.height = viewport.height + "px";
      this._stage.style.width = viewport.width + "px";
      this._stage.style.height = viewport.height + "px";

      const task = page.render({
        canvasContext: cv.getContext("2d"),
        viewport: viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
      });
      this._renderTask = task;
      try {
        await task.promise;
      } catch (err) {
        if (err && err.name === "RenderingCancelledException") { return; }
        throw err;
      }
      this._renderTask = null;

      this.getView().getModel("review").setProperty("/pageText", "Page " + this._page + " / " + this._pdf.numPages);
      this._markThumb();
      this._positionHighlight(true);
    },

    _buildStrip: async function () {
      const token = ++this._stripToken;
      const pdf = this._pdf;
      this._strip.innerHTML = "";
      for (let i = 1; i <= pdf.numPages; i++) {
        const d = document.createElement("div");
        d.className = "docaiThumb";
        d.dataset.page = String(i);
        d.innerHTML = '<canvas></canvas><span class="docaiThumbNo">' + i + '</span><span class="docaiBadge" hidden></span>';
        this._strip.appendChild(d);
      }
      this._markThumb();
      this._updateBadges();

      try {
        for (let i = 1; i <= pdf.numPages; i++) {
          if (token !== this._stripToken) { return; }
          const page = await pdf.getPage(i);
          const viewport = page.getViewport({ scale: THUMB_WIDTH / page.getViewport({ scale: 1 }).width });
          const cv = this._strip.querySelector('[data-page="' + i + '"] canvas');
          if (!cv) { return; }
          cv.width = viewport.width;
          cv.height = viewport.height;
          await page.render({ canvasContext: cv.getContext("2d"), viewport: viewport }).promise;
        }
      } catch (err) { /* PDF closed while drawing thumbnails */ }
    },

    _markThumb: function () {
      if (!this._strip) { return; }
      this._strip.querySelectorAll(".docaiThumb").forEach((t) => {
        t.classList.toggle("docaiThumbOn", parseInt(t.dataset.page, 10) === this._page);
      });
    },

    _updateBadges: function () {
      if (!this._strip) { return; }
      const perPage = {};
      this._flat.forEach((f) => { if (f.needs) { perPage[f.page] = (perPage[f.page] || 0) + 1; } });
      this._strip.querySelectorAll(".docaiThumb").forEach((t) => {
        const badge = t.querySelector(".docaiBadge");
        const n = perPage[parseInt(t.dataset.page, 10)] || 0;
        badge.textContent = String(n);
        badge.hidden = n === 0;
      });
    },

    _goto: async function (n) {
      if (!this._pdf) { return; }
      n = Math.max(1, Math.min(this._pdf.numPages, n));
      if (n === this._page) { return; }
      this._page = n;
      this._markThumb();
      await this._renderPage();
    },

    _highlight: async function (f) {
      this._hlField = f;
      if (!this._pdf || !this._hl) { return; }
      if (f.page !== this._page) {
        await this._goto(f.page);   // _renderPage positions the highlight when done
      } else {
        this._positionHighlight(true);
      }
    },

    _positionHighlight: function (scroll) {
      const f = this._hlField;
      const hl = this._hl;
      if (!hl) { return; }
      if (!f || !f.bbox || f.page !== this._page) { hl.hidden = true; return; }

      hl.style.left = (f.bbox.x * 100) + "%";
      hl.style.top = (f.bbox.y * 100) + "%";
      hl.style.width = (f.bbox.w * 100) + "%";
      hl.style.height = (f.bbox.h * 100) + "%";
      hl.hidden = false;

      if (scroll) {
        const top = this._stage.offsetTop + hl.offsetTop - (this._wrap.clientHeight - hl.offsetHeight) / 2;
        this._wrap.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      }
    },

    onPrevPage: function () { this._goto(this._page - 1); },
    onNextPage: function () { this._goto(this._page + 1); },
    onZoomIn: function () { this._zoom = Math.min(4, this._zoom * 1.2); this._renderPage(); },
    onZoomOut: function () { this._zoom = Math.max(0.4, this._zoom / 1.2); this._renderPage(); },
    onZoomFit: function () { this._zoom = 1; this._renderPage(); },

    // ================================================================ navigation + submit

    onBack: function () {
      if (History.getInstance().getPreviousHash() !== undefined) {
        window.history.go(-1);
      } else {
        this._router.navTo("documents");
      }
    },

    onSubmit: function () {
      const model = this.getView().getModel("review");
      const needs = model.getProperty("/counts/needs");
      const target = model.getProperty("/target");

      const go = async () => {
        const view = this.getView();
        view.setBusy(true);
        try {
          await api.submit(this._docId, target);
          history.add(this._docId, "Submitted to SAP " + target);
          MessageToast.show("Submitted to SAP " + target + (api.isMock ? " (mock)" : ""));
          this._router.navTo("documents", { "?query": { stage: "submitted" } });
        } catch (err) {
          MessageBox.error("Submit failed: " + err.message);
        } finally {
          view.setBusy(false);
        }
      };

      if (needs > 0) {
        MessageBox.confirm(needs + (needs === 1 ? " field still needs" : " fields still need") + " attention. Submit anyway?", {
          title: "Submit with open fields",
          actions: [SUBMIT_ANYWAY, MessageBox.Action.CANCEL],
          emphasizedAction: SUBMIT_ANYWAY,
          onClose: (action) => { if (action === SUBMIT_ANYWAY) { go(); } }
        });
      } else {
        go();
      }
    }
  });
});
