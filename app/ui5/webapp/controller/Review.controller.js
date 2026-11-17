sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/ui/core/routing/History",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "../model/stage",
  "../model/summary",
  "../model/history",
  "../model/validation",
  "../model/pdfjs"
], function (Controller, JSONModel, History, MessageBox, MessageToast, api, stage, summary, history, validation, pdfjs) {
  "use strict";

  const THUMB_WIDTH = 84;
  const SUBMIT_ANYWAY = "Submit anyway";
  const TARGET_NAMES = { Grow: "SAP Grow", RISE: "SAP RISE" };

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  return Controller.extend("doccap.ui5.controller.Review", {

    // ================================================================ lifecycle

    onInit: function () {
      this._router = this.getOwnerComponent().getRouter();
      this._docId = null;
      this._flat = [];        // all fields in reading order
      this._byId = {};
      this._byKey = {};       // fields by DOX name (documentNumber, ...), which is what validation errors point at
      this._saving = new Set();   // field saves still on their way to the service
      this._selected = null;
      this._active = false;
      // the one SAP system of this deployment (server config); Grow = S/4HANA Public Cloud until the server says otherwise
      this._target = "Grow";
      api.config().then((c) => {
        if (!c.target) { return; }
        this._target = c.target;
        const m = this.getView().getModel("review");
        m.setProperty("/target", c.target);
        const v = m.getProperty("/validation");
        m.setProperty("/validation", this._validationState({ status: v.status, target: c.target, errors: v.errors }));
      }).catch(() => { /* keep the default */ });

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
        if (!this._active) { this._stopPoll(); this._stopAiPoll(); }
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
        target: this._target || "Grow",
        validation: this._validationState({ status: "idle" }),
        processing: false,
        failed: false,
        errorText: "",
        steps: [],
        summaryOpen: true,
        summary: "",
        checks: [],
        history: [],
        type: { visible: false, key: "", editable: false, note: "", needsText: "" },
        sap: null,
        sapTitle: "In SAP",
        supplier: { visible: false, kind: "supplier", text: "", state: "None", note: "", noteState: "None", noteIcon: "", hits: [], options: [] },
        ai: { visible: false }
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
      this._stopAiPoll();
      this._docId = docId;
      this._selected = null;
      this._flat = [];
      this._byId = {};
      this._byKey = {};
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
        this._loadHistory();
        this._loadSupplier(doc);
        this._loadSap(doc);
        this._loadAi();
      } catch (err) {
        view.setBusy(false);
        MessageBox.error("Could not load this document: " + err.message);
        return;
      }

      try {
        await this._hostReady;
        await this._openFile(this.getView().getModel("review").getProperty("/doc"), api.pdfSource(docId));
      } catch (err) {
        MessageBox.error("The file could not be shown: " + err.message);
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
      this._byId = {};
      this._byKey = {};
      fields.forEach((f, i) => {
        f._order = i;
        this._derive(f);
        this._byId[f.id] = f;
        this._byKey[f.key] = f;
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
      model.setProperty("/type", this._typeInfo(doc));
      model.setProperty("/processing", !!doc.processing);
      model.setProperty("/failed", !!doc.failed);
      model.setProperty("/errorText", doc.errorText || "");
      model.setProperty("/groups", groups);
      model.setProperty("/lineItems", items);
      model.setProperty("/validation", this._validationState({ status: "idle", target: model.getProperty("/target") }));
      this._recompute();
    },

    // ================================================================ field state

    _derive: function (f) {
      const low = f.flagged || f.value === "" || (f.confidence != null && f.confidence < this._threshold);
      const pct = f.confidence == null ? "" : Math.round(f.confidence * 100) + "%";
      const edited = f.value !== f.original;

      f.needs = !f.reviewed && low;
      f.canConfirm = f.needs;                          // the ✓ button
      f.canUndo = !!f.reviewed && low && !edited;      // a confirmed (not edited) flag can be put back
      // a validation error (set by _validate, cleared when the value changes) outranks the confidence warning
      f.inputState = f.error ? "Error" : (f.needs ? "Warning" : "None");
      f.stateText = f.error ? f.error : (f.needs ? "Low confidence. Check this value against the document." : "");
      f.confidenceText = pct;
      f.state = f.error ? "Error" : (f.reviewed ? "Success" : (f.needs ? "Warning" : "None"));
      f.icon = f.error ? "sap-icon://error" : (f.reviewed ? "sap-icon://accept" : (f.needs ? "sap-icon://alert" : ""));
      // the state comes first when there is one ("Confirmed · Confidence 72% · page 1"); a flag is said by ⚠ and the colour
      f.meta = [
        f.error ? "Fails validation" : (f.reviewed ? (edited ? "Edited" : "Confirmed") : ""),
        pct ? "Confidence " + pct : "",
        "page " + f.page
      ].filter(Boolean).join(" · ");
    },

    _recompute: function () {
      const model = this.getView().getModel("review");
      this._markStale();
      const needs = this._flat.filter((f) => f.needs);
      const total = this._flat.length;
      const reviewed = this._flat.filter((f) => f.reviewed).length;

      model.setProperty("/attention", needs);
      model.setProperty("/counts", { total: total, needs: needs.length, reviewed: reviewed });
      model.setProperty("/progress", total ? Math.round(((total - needs.length) / total) * 100) : 0);
      model.setProperty("/progressText", (total - needs.length) + " of " + total + " fields clear");
      const doc0 = model.getProperty("/doc") || {};
      model.setProperty("/footerText", doc0.needsType ? "Choose the document type to extract the fields" : doc0.processing ? "Extracting fields…" : (needs.length
        ? needs.length + (needs.length === 1 ? " field still needs" : " fields still need") + " attention"
        : "All fields are confirmed"));

      // the document's stage follows from the field counts (one rule, in stage.js)
      const doc = model.getProperty("/doc");
      if (doc && doc.stageKey !== "submitted" && !doc.processing && !doc.needsType) {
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

      const steps = stage.STAGES.map((s, i) => {
        let state = i < cur ? "done" : (i === cur ? "current" : "todo");
        let sub = "";

        if (s.key === "extracted") {
          if (doc.failed) { state = "error"; sub = "Extraction failed"; }
          else if (doc.stageKey === "duplicate") { state = "error"; sub = "Same file as an earlier upload"; }
          else if (doc.processing) { state = "busy"; sub = "Reading the document"; }
          else if (doc.needsType) { state = "current"; sub = "Choose the document type"; }
          else { sub = total ? total + " fields found" : "No fields found"; }
        } else if (s.key === "review") {
          sub = state === "current" ? needs + (needs === 1 ? " field flagged" : " fields flagged")
            : (state === "done" ? "All checked" : "Flagged fields");
        } else if (s.key === "ready") {
          sub = state === "current" ? "Ready to submit" : (state === "done" ? "Ready" : (total ? pct + "% fields resolved" : "All fields resolved"));
        } else {
          sub = "Sent to " + (TARGET_NAMES[this._target] || "SAP");
        }
        if (s.key === "submitted" && doc.stageKey === "submitted") { state = "done"; }

        return { n: i + 1, key: s.key, title: s.text, sub: sub, state: state };
      });

      // Validation is a step of its own, between Ready and Submitted. It is not a stage (stage.js): whether a
      // document passed is a fact about the last validation run, not about its fields.
      steps.splice(steps.findIndex((s) => s.key === "submitted"), 0, this._validationStep(doc));
      steps.forEach((s, i) => { s.n = i + 1; });
      return steps;
    },

    _validationStep: function (doc) {
      const v = this.getView().getModel("review").getProperty("/validation") || {};
      const step = { key: "validation", title: "Validation", state: "todo", sub: "Checked against SAP" };
      if (doc.stageKey === "submitted") {
        step.state = "done"; step.sub = "Passed";
      } else if (v.status === "running") {
        step.state = "busy"; step.sub = "Checking with " + v.targetName;
      } else if (v.status === "invalid") {
        step.state = "error"; step.sub = plural(v.errorCount, "error", "errors") + " to fix";
      } else if (v.status === "valid") {
        step.state = "done"; step.sub = v.warningCount ? "Passed, with warnings" : "Passed";
      } else if (v.status === "stale") {
        step.sub = "Changed, check again";
      } else if (doc.stageKey === "ready") {
        step.sub = "Runs when you submit";
      }
      return step;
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
        this._byKey = {};
        this._selected = null;
        this._buildModel(doc, fields, items);
        this._loadHistory();
        this._loadSupplier(doc);
        this._loadAi();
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

    onOpenOriginal: function () {
      const id = this.getView().getModel("review").getProperty("/doc/duplicateOf");
      if (id) { this._router.navTo("review", { docId: id }); }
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
        this._byKey = {};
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
          : (f.reviewed ? "Confirmed " : "Unconfirmed ") + f.label);
        this.getView().getModel("review").setProperty("/history", history.list(this._docId));
      }

      if (f._persisted === key) { return; }
      const saving = api.saveField(this._docId, f).then(() => { f._persisted = key; this._loadHistory(800); this._loadAi(800); }).catch((err) => {
        MessageToast.show("Could not save \"" + f.label + "\": " + err.message);
      }).finally(() => { this._saving.delete(saving); });
      this._saving.add(saving);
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

    /** ✓ next to a flagged field: the value is right as it is. Moves on to the next flagged field (auto-advance setting). */
    onConfirmField: function (e) {
      const f = e.getSource().getBindingContext("review").getObject();
      this._select(f, { focus: false });
      this._confirm(f, true);
    },

    /** Undo under a confirmed field: flag it again. */
    onUndoConfirm: function (e) {
      const f = e.getSource().getBindingContext("review").getObject();
      f.reviewed = false;
      this._derive(f);
      this._recompute();
      this._persist(f);
    },

    /** "Confirm all" on the Needs attention list: every flagged field as it is, after asking. */
    onConfirmAll: function () {
      const open = this._flat.filter((f) => f.needs);
      if (!open.length) { return; }
      const empty = open.filter((f) => f.value === "").length;
      const action = "Confirm all";
      MessageBox.confirm(
        "Confirm " + plural(open.length, "flagged field", "flagged fields") + " as correct?" +
        (empty ? " " + empty + (empty === 1 ? " of them is" : " of them are") + " empty." : "") +
        " Only do this after checking them against the document.", {
          title: "Confirm all flagged fields",
          actions: [action, MessageBox.Action.CANCEL],
          emphasizedAction: action,
          onClose: (a) => {
            if (a !== action) { return; }
            open.forEach((f) => { f.reviewed = true; this._derive(f); this._persist(f); });
            this._recompute();
            MessageToast.show(plural(open.length, "field", "fields") + " confirmed");
          }
        });
    },

    // ================================================================ history (recorded by the server)

    /** Reads the history again (after a short wait when several saves come in a row). */
    _loadHistory: function (delay) {
      const id = this._docId;
      clearTimeout(this._historyTimer);
      this._historyTimer = setTimeout(async () => {
        try {
          await history.load(id);
          if (this._docId === id) { this.getView().getModel("review").setProperty("/history", history.list(id)); }
        } catch (err) { /* the history is not worth an error message; the next load tries again */ }
      }, delay || 0);
    },

    // ================================================================ the AI check (docs/agent-plan.md section 6)

    /**
     * Reads the document's status (getDocumentStatus) and shows its aiCheck in the panel. While it is Running, asks
     * again every 2 seconds until the result is there. delay: wait a little first (several saves in a row).
     */
    _loadAi: function (delay) {
      const id = this._docId;
      clearTimeout(this._aiTimer);
      this._aiTimer = setTimeout(async () => {
        let s;
        try { s = await api.documentStatus(id); } catch (err) { return; }   // the panel is not worth an error message
        if (this._docId !== id) { return; }
        this._showAi(s);
      }, delay || 0);
    },

    _stopAiPoll: function () {
      clearTimeout(this._aiTimer);
      clearTimeout(this._aiPoll);
      this._aiPoll = null;
    },

    /** Shows a DocumentStatus in the panel, and keeps asking while the check is running. */
    _showAi: function (s) {
      const model = this.getView().getModel("review");
      const before = model.getProperty("/ai") || {};
      const ai = this._aiState(s, before);
      model.setProperty("/ai", ai);
      clearTimeout(this._aiPoll);
      if (ai.running && this._active) {
        const id = this._docId;
        this._aiPoll = setTimeout(() => { if (this._docId === id) { this._loadAi(); } }, 2000);
      }
    },

    /** What the panel shows for one DocumentStatus. Texts are the server's; only the wording around them is here. */
    _aiState: function (s, before) {
      const a = (s && s.aiCheck) || {};
      if (!a.status) { return { visible: false }; }
      const rules = a.source === "rules";
      const STATUS = {
        Off: ["Off", "None"], Running: ["Checking…", "Information"], Explained: ["Done", "Success"],
        Proposed: ["Suggestion", "Information"], Applied: ["Applied", "Success"], Dismissed: ["Dismissed", "None"],
        Failed: ["Failed", "Error"], Outdated: ["Outdated", "Warning"]
      };
      const st = STATUS[a.status] || [a.status, "None"];
      const off = a.status === "Off";
      const change = (c) => ({
        label: c.label || c.field || "",
        from: c.kind === "setSupplier" ? (c.from || "(none)") : (c.from || "(empty)"),
        to: c.kind === "setSupplier" ? (c.toName ? c.toName + " (" + c.to + ")" : c.to) : (c.to || "(empty)")
      });
      const suggestionOf = (sg) => {
        if (!sg) { return null; }
        const left = (sg.remaining || []).filter((r) => r.severity !== "warning");
        const warnings = (sg.remaining || []).filter((r) => r.severity === "warning");
        const words = (list) => list.map((r) => r.message || r.code).join(" · ");
        return {
          changes: (sg.changes || []).map(change),
          reason: sg.reason ? "Why: " + sg.reason : "",
          afterText: sg.wouldPass
            ? "With this change the document passes the SAP check" + (warnings.length ? ", with " + plural(warnings.length, "warning", "warnings") + ": " + words(warnings) : ".")
            : (left.length ? plural(left.length, "problem", "problems") + " would remain: " + words(left) : "The SAP check would still not pass."),
          afterState: sg.wouldPass ? "Success" : "Warning",
          afterIcon: sg.wouldPass ? "sap-icon://sys-enter-2" : "sap-icon://alert"
        };
      };
      const suggestion = suggestionOf(a.suggestion);
      let decision = null;
      if (a.decision) {
        const d = a.decision;
        const at = d.at ? new Date(d.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
        decision = {
          text: d.action + (d.byName ? " by " + d.byName : "") + (at ? " · " + at : ""),
          state: d.action === "Applied" ? "Success" : "None",
          icon: d.action === "Applied" ? "sap-icon://accept" : "sap-icon://decline",
          changes: (d.changes || []).map(change)
        };
      }
      const stepsOf = (list) => (list || []).map((x) => ({
        line: x.step + ". " + x.text,
        icon: x.ok ? "sap-icon://accept" : "sap-icon://error",
        color: x.ok ? "Positive" : "Negative"
      }));
      const steps = stepsOf(a.steps);
      const stepsOpen = !!(before && before.stepsOpen && before.fingerprint === a.fingerprint);
      // what the AI model added to an exact check: its own part, with its own label and the AI disclaimer (D38).
      // The server leaves it out while the AI check is off.
      let aiPart = null;
      if (rules && a.ai) {
        const p = a.ai;
        const pst = STATUS[p.status] || [p.status || "", "None"];
        const pSteps = stepsOf(p.steps);
        const pOpen = !!(before && before.aiPart && before.aiPart.stepsOpen && before.fingerprint === a.fingerprint);
        aiPart = {
          statusText: pst[0],
          state: pst[1],
          note: p.note || "",
          explanations: p.explanations || [],
          suggestion: suggestionOf(p.suggestion),
          steps: pSteps,
          stepCount: pSteps.length,
          stepsOpen: pOpen,
          stepsLink: (pOpen ? "Hide AI lookups (" : "Show AI lookups (") + pSteps.length + ")"
        };
      }
      // the exact check's own chip: a suggestion only when it made one (the AI's is in its part)
      const own = rules && a.status === "Proposed" && !a.suggestion ? STATUS.Explained : st;
      return {
        visible: true,
        key: String(a.status).toLowerCase(),
        title: rules ? "Exact check · no AI" : "AI check",
        statusText: own[0],
        state: own[1],
        off: off,
        offNote: off ? a.note : "",
        // the AI's "switched off" note does not belong on a result of the exact check; its own Failed or Outdated does
        note: off || (rules && a.status !== "Failed" && a.status !== "Outdated") ? "" : (a.note || ""),
        // a result of the AI model alone carries the AI disclaimer too (D38); an exact check's AI part has its own
        aiDisclaimer: !rules && !off && a.status !== "Running" && a.status !== "Failed",
        running: a.status === "Running",
        explanations: a.explanations || [],
        suggestion: suggestion,
        decision: decision,
        submitNote: a.status === "Applied" ? (s.submitNote || "") : "",
        steps: steps,
        stepCount: steps.length,
        stepsOpen: stepsOpen,
        stepsLink: (stepsOpen ? "Hide lookups (" : "Show lookups (") + steps.length + ")",
        aiPart: aiPart,
        fingerprint: a.fingerprint,
        canApply: !!a.canApply,
        canDismiss: !!a.canDismiss,
        canCheckAgain: !!a.canCheckAgain
      };
    },

    onAiSteps: function () {
      const model = this.getView().getModel("review");
      const open = !model.getProperty("/ai/stepsOpen");
      model.setProperty("/ai/stepsOpen", open);
      model.setProperty("/ai/stepsLink", (open ? "Hide lookups (" : "Show lookups (") + model.getProperty("/ai/stepCount") + ")");
    },

    onAiPartSteps: function () {
      const model = this.getView().getModel("review");
      const open = !model.getProperty("/ai/aiPart/stepsOpen");
      model.setProperty("/ai/aiPart/stepsOpen", open);
      model.setProperty("/ai/aiPart/stepsLink", (open ? "Hide AI lookups (" : "Show AI lookups (") + model.getProperty("/ai/aiPart/stepCount") + ")");
    },

    /**
     * Apply suggestion: the server applies what it stored (the screen sends only the fingerprint of the values it
     * showed) and checks the document again. The screen then shows the changed fields, the SAP check and the panel.
     * Submitting is the person's next, separate step.
     */
    onAiApply: async function () {
      const id = this._docId;
      const model = this.getView().getModel("review");
      const view = this.getView();
      view.setBusy(true);
      try {
        await Promise.allSettled(Array.from(this._saving));   // the fingerprint is about the saved values
        const s = await api.applyAgentProposal(id, model.getProperty("/ai/fingerprint"));
        if (this._docId !== id) { return; }
        await this._reloadAfterServerChange(id, s);
        MessageToast.show(s.readyToSubmit ? "Suggestion applied and checked again. Submit when you are ready." : "Suggestion applied and checked again.");
      } catch (err) {
        MessageBox.error("The suggestion was not applied: " + err.message);
        this._loadAi();
      } finally {
        view.setBusy(false);
      }
    },

    onAiDismiss: async function () {
      const id = this._docId;
      try {
        const s = await api.dismissAgentProposal(id);
        if (this._docId !== id) { return; }
        this._showAi(s);
        this._loadHistory(200);
        MessageToast.show("Suggestion dismissed. Nothing was changed.");
      } catch (err) {
        MessageBox.error("Could not dismiss the suggestion: " + err.message);
        this._loadAi();
      }
    },

    /** Check again: the SAP check, and the AI check when it is needed (checkDocument). */
    onAiCheckAgain: async function () {
      const id = this._docId;
      try {
        await Promise.allSettled(Array.from(this._saving));
        const s = await api.checkDocument(id);
        if (this._docId !== id) { return; }
        this._showCheck(s.check);
        this._showAi(s);
        this._loadHistory(200);
      } catch (err) {
        MessageBox.error("Could not check the document again: " + err.message);
      }
    },

    /** After the server changed the document (Apply): fields, supplier, SAP check, history and panel from the server. */
    _reloadAfterServerChange: async function (id, s) {
      const [doc, fields, items] = await Promise.all([api.getDocument(id), api.getFields(id), api.getLineItems(id)]);
      if (this._docId !== id) { return; }
      const selected = this._selected && this._selected.key;
      this._flat = [];
      this._byId = {};
      this._byKey = {};
      this._selected = null;
      this._buildModel(doc, fields, items);
      this._showCheck(s.check);
      this._showAi(s);
      this._loadSupplier(doc);
      this._loadHistory(200);
      this.getOwnerComponent().getEventBus().publish("doccap", "docsChanged");
      const again = selected && this._byKey[selected];
      if (again) { this._select(again, { focus: false }); }
    },

    /** The stored SAP check (DocumentStatus.check) as the validation result on the screen. */
    _showCheck: function (check) {
      if (!check || (check.result !== "Valid" && check.result !== "Invalid")) { return; }
      const model = this.getView().getModel("review");
      const errors = validation.normalizeRemote(check.problems).map((e) => this._decorate(e));
      this._flat.forEach((f) => { f.error = null; f._validatedValue = f.value; });
      errors.filter((e) => e.severity === validation.ERROR).forEach((e) => {
        const f = e.field && (this._byKey[e.field] || this._byId[e.field]);
        if (f && !f.error) { f.error = e.message; }
      });
      this._flat.forEach((f) => this._derive(f));
      this._setValidation({ status: check.result === "Valid" ? "valid" : "invalid", target: model.getProperty("/target"), errors: errors });
      this._recompute();
    },

    // ================================================================ in SAP (after submit)

    /** What became of the document in SAP (srv/lib/s4-status.js). Only for submitted documents; read live. */
    _loadSap: async function (doc) {
      const model = this.getView().getModel("review");
      model.setProperty("/sapTitle", "In " + (TARGET_NAMES[this._target] || "SAP"));
      if (!doc || !doc.sapNo) { model.setProperty("/sap", null); return; }
      const id = this._docId;
      model.setProperty("/sap", { status: "Checking…", state: "None", note: "", rows: [], links: [] });
      let s;
      try { s = await api.sapStatus(id); } catch (err) { s = { status: "Unknown", state: "None", note: "Could not ask SAP: " + err.message, rows: [], links: [] }; }
      if (this._docId !== id) { return; }
      model.setProperty("/sap", s);
    },

    onSapRefresh: function () {
      this._loadSap(this.getView().getModel("review").getProperty("/doc"));
    },

    onSapOpen: function () {
      const links = this.getView().getModel("review").getProperty("/sap/links") || [];
      if (links[0]) { window.open(links[0].url, "_blank", "noopener"); }
    },

    // ================================================================ document type

    _typeInfo: function (doc) {
      const LABEL = { invoice: "Invoice", purchaseOrder: "Purchase order", paymentAdvice: "Payment advice" };
      const how = { rules: "from its wording", llm: "by the AI", none: "" };
      const pct = doc.classifyConfidence == null ? "" : Math.round(doc.classifyConfidence * 100) + "%";
      let note = "";
      if (doc.needsType) {
        note = "";
      } else if (doc.typeChosen) {
        note = "Picked by a person";
      } else if (doc.classifyMethod && doc.classifyMethod !== "none") {
        note = "Recognised " + (how[doc.classifyMethod] || "") + (pct ? " (" + pct + " sure)" : "");
      }
      const suggestion = doc.suggestedType && LABEL[doc.suggestedType]
        ? " It looks like a " + LABEL[doc.suggestedType].toLowerCase() + (pct ? " (" + pct + " sure)" : "") + "."
        : "";
      return {
        visible: !!doc.docType || doc.needsType,
        key: doc.needsType ? "" : (doc.docType || "invoice"),
        editable: doc.stageKey !== "submitted" && !doc.processing && doc.status !== "Duplicate",
        note: note,
        needsText: "Choose the document type, then the fields are extracted." + suggestion +
          " The app could not tell on its own (a scan without text, or wording it does not recognise)."
      };
    },

    /** A person picks or corrects the type: confirm, then the server extracts again with that type's schema. */
    onTypeChange: function (e) {
      const model = this.getView().getModel("review");
      const doc = model.getProperty("/doc") || {};
      const key = e.getParameter("selectedItem") ? e.getParameter("selectedItem").getKey() : "";
      const current = doc.needsType ? "" : (doc.docType || "invoice");
      if (!key || key === current) { model.setProperty("/type/key", current); return; }
      const LABEL = { invoice: "invoice", purchaseOrder: "purchase order", paymentAdvice: "payment advice" };
      const text = doc.needsType
        ? "Extract this document as " + LABEL[key] + "? This uses one Document AI extraction."
        : "Extract this document again as " + LABEL[key] + "? The current fields, checks and the SAP " +
          (this._partyKind(doc.docType) === this._partyKind(key) ? "" : "supplier/customer ") +
          "choice are replaced. This uses one Document AI extraction.";
      MessageBox.confirm(text, {
        title: doc.needsType ? "Set document type" : "Change document type",
        actions: ["Extract", MessageBox.Action.CANCEL],
        emphasizedAction: "Extract",
        onClose: (action) => {
          if (action === "Extract") { this._setType(key); } else { model.setProperty("/type/key", current); }
        }
      });
    },

    _setType: async function (docType) {
      const id = this._docId;
      const view = this.getView();
      view.setBusy(true);
      try {
        const doc = await api.setType(id, docType);
        if (this._docId !== id) { return; }
        history.add(id, "Document type set to " + docType);
        await this._onExtracted(id, doc);
      } catch (err) {
        MessageBox.error("Could not change the document type: " + err.message);
        try { const doc = await api.getDocument(id); if (this._docId === id) { await this._onExtracted(id, doc); } } catch (e) { /* keep the screen */ }
      } finally {
        view.setBusy(false);
      }
    },

    // ================================================================ SAP supplier

    /** Invoices come from SAP suppliers; purchase orders and payment advices from SAP customers. */
    _partyKind: function (docType) {
      return docType === "purchaseOrder" || docType === "paymentAdvice" ? "customer" : "supplier";
    },

    _supplierInfo: function (m, kind) {
      kind = kind || this._partyKind((this.getView().getModel("review").getProperty("/doc") || {}).docType);
      const NOTES = {
        picked: ["Picked on the review screen", "Success", "sap-icon://accept"],
        alias: ["Matched: picked for this " + kind + " name before", "Success", "sap-icon://accept"],
        exact: ["Matched automatically by name", "Success", "sap-icon://accept"],
        "same-name": ["Matched automatically by name", "Success", "sap-icon://accept"],
        ambiguous: ["More than one SAP " + kind + " fits this name. Pick the right one.", "Warning", "sap-icon://alert"],
        none: ["No SAP " + kind + " has this exact name. Search, or pick one below.", "Warning", "sap-icon://alert"],
        unavailable: [m.message || "SAP cannot be asked right now.", "None", "sap-icon://message-information"]
      };
      const n = NOTES[m.how] || NOTES.none;
      const matched = !!m.supplier;
      return {
        visible: true,
        kind: kind,
        text: matched ? m.name + " (" + m.supplier + ")" : "",
        state: matched ? "None" : (m.how === "unavailable" ? "None" : "Warning"),
        note: m.how === "none" && m.message ? m.message : n[0],
        noteState: n[1],
        noteIcon: n[2],
        hits: matched ? [] : (m.hits || []).slice(0, 5),
        options: []
      };
    },

    /** Who this document is from in SAP: the supplier of an invoice, the customer of a purchase order or payment advice. */
    _loadSupplier: async function (doc) {
      const model = this.getView().getModel("review");
      const postable = !doc.docType || ["invoice", "purchaseOrder", "paymentAdvice"].indexOf(doc.docType) >= 0;
      if (!postable || doc.processing || doc.failed || doc.needsType) {
        model.setProperty("/supplier", Object.assign({}, this._emptyModel().supplier, { visible: false }));
        return;
      }
      const id = this._docId;
      const kind = this._partyKind(doc.docType);
      model.setProperty("/supplier", Object.assign({}, this._emptyModel().supplier, {
        visible: true, kind: kind, note: "Looking for this " + kind + " in SAP…", noteIcon: "sap-icon://search"
      }));
      let m;
      try { m = await api.supplierMatch(id); } catch (err) { m = { how: "unavailable", message: "Could not ask SAP for the " + kind + ": " + err.message }; }
      if (this._docId !== id) { return; }
      const info = this._supplierInfo(m, kind);
      this._supplierText = info.text;
      model.setProperty("/supplier", info);
    },

    /** typing in the box: ask SAP (a short pause after the last key) */
    onSupplierSuggest: function (e) {
      const term = (e.getParameter("suggestValue") || "").trim();
      clearTimeout(this._supplierTimer);
      if (term.length < 2) { return; }
      this._supplierTimer = setTimeout(async () => {
        try {
          const hits = await api.searchSuppliers(term, this.getView().getModel("review").getProperty("/supplier/kind"));
          this.getView().getModel("review").setProperty("/supplier/options", hits);
        } catch (err) {
          MessageToast.show(err.message);
        }
      }, 250);
    },

    onSupplierSelected: function (e) {
      const item = e.getParameter("selectedItem");
      if (item) { this._pickSupplier(item.getKey(), item.getText()); }
    },

    onSupplierHit: function (e) {
      const hit = e.getSource().getBindingContext("review").getObject();
      this._pickSupplier(hit.supplier, hit.name);
    },

    /** typed but nothing picked: show the current supplier again (only a pick from the list changes it) */
    onSupplierChange: function () {
      setTimeout(() => {
        if (this._pickingSupplier) { return; }
        this.getView().getModel("review").setProperty("/supplier/text", this._supplierText || "");
      }, 300);
    },

    _pickSupplier: async function (supplier, name) {
      const id = this._docId;
      const model = this.getView().getModel("review");
      const kind = model.getProperty("/supplier/kind") || "supplier";
      this._pickingSupplier = true;
      this.getView().setBusy(true);
      try {
        await api.setSupplier(id, supplier, name);
        history.add(id, "SAP " + kind + " set to " + name + " (" + supplier + ")");
        MessageToast.show("SAP " + kind + " set to " + name);
        // the server checked the document again with this supplier: an earlier result is out of date
        const v = model.getProperty("/validation");
        if (v && (v.status === "valid" || v.status === "invalid")) {
          this._setValidation({ status: "stale", target: v.target, errors: v.errors });
        }
        const info = this._supplierInfo({ how: "picked", supplier: supplier, name: name }, kind);
        this._supplierText = info.text;
        model.setProperty("/supplier", info);
        this._loadHistory(300);
        this._loadAi(300);
        this.getOwnerComponent().getEventBus().publish("doccap", "docsChanged");
      } catch (err) {
        MessageBox.error("Could not set the " + kind + ": " + err.message);
        model.setProperty("/supplier/text", this._supplierText || "");
      } finally {
        this._pickingSupplier = false;
        this.getView().setBusy(false);
      }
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

    /** PDF through PDF.js; a picture (JPG, PNG, ...) drawn as a one-page document, so the highlights work the same. */
    _openFile: async function (doc, source) {
      if (String((doc && doc.mimeType) || "").indexOf("image/") === 0) { return this._openImage(source); }
      return this._openPdf(source);
    },

    _openImage: async function (source) {
      if (this._pdf) {
        try { this._pdf.destroy(); } catch (e) { /* ignore */ }
        this._pdf = null;
      }
      const res = await fetch(source.url, { credentials: source.withCredentials ? "include" : "same-origin" });
      if (!res.ok) { throw new Error("the server answered " + res.status); }
      const url = URL.createObjectURL(await res.blob());
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("this browser cannot display this picture (TIFF files only show in some browsers). The fields are extracted all the same."));
        im.src = url;
      });
      // the few things _renderPage and _buildStrip use of a PDF.js document
      const page = {
        getViewport: (o) => ({ width: img.naturalWidth * o.scale, height: img.naturalHeight * o.scale }),
        render: (o) => {
          const ctx = o.canvasContext;
          ctx.save();
          if (o.transform) { ctx.setTransform.apply(ctx, o.transform); }
          ctx.drawImage(img, 0, 0, o.viewport.width, o.viewport.height);
          ctx.restore();
          return { promise: Promise.resolve(), cancel: function () {} };
        }
      };
      this._pdf = { numPages: 1, getPage: async () => page, destroy: () => URL.revokeObjectURL(url) };
      this._page = 1;
      this._zoom = 1;
      await this._renderPage();
      this._buildStrip();
    },

    _openPdf: async function (source) {
      const pdfjsLib = await pdfjs.ready();
      if (this._pdf) {
        try { this._pdf.destroy(); } catch (e) { /* ignore */ }
        this._pdf = null;
      }
      this._pdf = await pdfjsLib.getDocument(source).promise;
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
      const needs = this.getView().getModel("review").getProperty("/counts/needs");

      // 1. review: open fields can still be sent on purpose
      if (needs > 0) {
        MessageBox.confirm(needs + (needs === 1 ? " field still needs" : " fields still need") + " attention. Submit anyway?", {
          title: "Submit with open fields",
          actions: [SUBMIT_ANYWAY, MessageBox.Action.CANCEL],
          emphasizedAction: SUBMIT_ANYWAY,
          onClose: (action) => { if (action === SUBMIT_ANYWAY) { this._validateAndSend(); } }
        });
      } else {
        this._validateAndSend();
      }
    },

    /** 2. validation, 3. straight to SAP when it passes; when it fails, nothing is sent and the errors are shown. */
    _validateAndSend: async function () {
      const model = this.getView().getModel("review");
      const docId = this._docId;
      const target = model.getProperty("/target");

      const result = await this._validate();
      if (!result || this._docId !== docId) { return; }

      if (!result.ok) {
        MessageToast.show("Not sent. " + plural(result.errorCount, "error", "errors") + " to fix first.");
        this._showFirstError(result.errors);
        return;
      }

      const view = this.getView();
      view.setBusy(true);
      try {
        await api.submit(docId, target);
        history.add(docId, "Submitted to " + (TARGET_NAMES[target] || target));
        MessageToast.show("Validated and submitted to " + (TARGET_NAMES[target] || target) + (api.isMock ? " (mock)" : ""));
        this._router.navTo("documents", { "?query": { stage: "submitted" } });
      } catch (err) {
        this._showSubmitError(err, target);
      } finally {
        view.setBusy(false);
      }
    },

    /**
     * Why SAP did not take the document, in words a person can act on: SAP's own reason, plus what to do for the
     * common ones. The server sends SAP's text (srv/review-service.js answers SAP errors with 424, not 5xx).
     */
    _showSubmitError: function (err, target) {
      const name = TARGET_NAMES[target] || "SAP";
      const reason = String((err && err.message) || "Unknown error").replace(/^Submit failed:\s*/i, "");
      const HINTS = [
        [/posting period|period .* not open|allowed posting periods/i,
          "The posting period in SAP is closed for today's date. Ask your SAP admin to open the current period (app \u201cManage Posting Periods\u201d), or to set a posting date in an open period for this app."],
        [/already has (an invoice|sales order)|duplicate/i,
          "This document is already in SAP, so it was not created again. Open the existing one in SAP instead."],
        [/not configured|not connected|is not set up/i,
          "The connection to SAP is not set up on this system. Ask the administrator."],
        [/did not accept the login|refused access|401|403/i,
          "SAP refused the app's login. Ask the administrator to check the communication user and arrangement."],
        [/could not reach|timed? ?out|ECONN|ETIMEDOUT|ENOTFOUND/i,
          "SAP could not be reached just now. Try again in a few minutes."],
        [/bad gateway|internal server error/i,
          "The server did not pass on SAP's reason. Check the notifications (bell) for the details, or the server log."]
      ];
      const hint = (HINTS.find((h) => h[0].test(reason)) || [null, ""])[1];
      MessageBox.error(hint ? reason + "\n\nWhat to do: " + hint : reason, {
        title: "Not sent to " + name,
        contentWidth: "30rem"
      });
    },

    // ================================================================ validation

    onValidate: async function () {
      const result = await this._validate();
      if (!result) { return; }
      if (result.ok) {
        MessageToast.show(result.warningCount ? "Passed, with " + plural(result.warningCount, "warning", "warnings") : "Passed validation");
      } else {
        this._showFirstError(result.errors);
      }
    },

    onTargetChange: function () {
      this._markStale();
    },

    onValidationPress: function (e) {
      const err = e.getSource().getBindingContext("review").getObject();
      const f = err.field && (this._byKey[err.field] || this._byId[err.field]);
      if (f) { this._select(f); }
    },

    /**
     * Runs both layers (validation.js) against the selected target and shows the result.
     * Resolves to { ok, errors, errorCount, warningCount }, or null if the user moved to another document.
     * ok is only true when nothing blocks; a service that cannot be reached is a blocking error, never a pass.
     */
    _validate: async function () {
      const model = this.getView().getModel("review");
      const docId = this._docId;
      const target = model.getProperty("/target");
      const items = model.getProperty("/lineItems") || [];

      this._setValidation({ status: "running", target: target, errors: model.getProperty("/validation/errors") });

      // what the browser can check on its own
      const local = validation.check(this._flat, items, null, (model.getProperty("/doc") || {}).docType);

      // what only SAP can check; CAP reads the saved fields, so wait for any edit still being saved
      let remote = [];
      try {
        await Promise.allSettled(Array.from(this._saving));
        const unsaved = this._flat.filter((f) => f._logged && f._persisted !== f._logged);
        if (unsaved.length) {
          throw new Error("Could not save your change to " + unsaved.map((f) => f.label).join(", ") + ", so SAP cannot check it. Try the edit again.");
        }
        const answer = await api.validate(docId, target, {
          fields: this._flat.map((f) => ({ key: f.key, value: f.value })),
          lineItems: items
        });
        remote = answer.errors || [];
        if (answer.skipped) {
          remote = remote.concat([{
            field: null, rule: "skipped", severity: validation.WARNING, source: "SAP",
            message: "SAP checks are switched off (validateAction in model/api.js is empty). Only the format checks ran."
          }]);
        }
      } catch (err) {
        remote = [{
          field: null, rule: "service", severity: validation.ERROR, source: "SAP",
          message: "Could not check this document with SAP: " + err.message
        }];
      }
      if (this._docId !== docId) { return null; }

      const errors = validation.merge(local, remote).map((e) => this._decorate(e));
      const ok = validation.statusOf(errors) === "VALID";

      // mark the fields that failed, and remember what was checked so a later edit shows up as stale
      this._flat.forEach((f) => { f.error = null; f._validatedValue = f.value; });
      errors.filter((e) => e.severity === validation.ERROR).forEach((e) => {
        const f = e.field && (this._byKey[e.field] || this._byId[e.field]);
        if (f && !f.error) { f.error = e.message; }
      });
      this._flat.forEach((f) => this._derive(f));

      const counts = {
        errorCount: errors.filter((e) => e.severity === validation.ERROR).length,
        warningCount: errors.filter((e) => e.severity === validation.WARNING).length
      };
      this._setValidation({ status: ok ? "valid" : "invalid", target: target, errors: errors });
      this._recompute();

      this._loadAi();   // the SAP check may have started the AI check (or made its result outdated)
      history.add(docId, "Validated for " + (TARGET_NAMES[target] || target) + ": " + (ok
        ? (counts.warningCount ? "passed with " + plural(counts.warningCount, "warning", "warnings") : "passed")
        : plural(counts.errorCount, "error", "errors")));
      model.setProperty("/history", history.list(docId));

      return { ok: ok, errors: errors, errorCount: counts.errorCount, warningCount: counts.warningCount };
    },

    /** Adds what the list needs to show an error: where it is, how it looks, and whether it can be clicked. */
    _decorate: function (e) {
      const f = e.field && (this._byKey[e.field] || this._byId[e.field]);
      const isError = e.severity === validation.ERROR;
      return Object.assign({}, e, {
        detail: (f ? f.label : "Whole document") + " · " + (e.source === "SAP" ? "SAP check" : "Data check"),
        state: isError ? "Error" : "Warning",
        icon: isError ? "sap-icon://error" : "sap-icon://alert",
        itemType: f ? "Active" : "Inactive"
      });
    },

    _showFirstError: function (errors) {
      const first = (errors || []).find((e) => e.severity === validation.ERROR && e.field);
      const f = first && (this._byKey[first.field] || this._byId[first.field]);
      const scroll = this.byId("fieldsScroll");
      if (scroll) { scroll.scrollTo(0, 0, 300); }   // the validation result sits at the top of the fields
      if (f) { this._select(f, { focus: false }); }
    },

    /** The validation block of the model, with the texts the screen shows. */
    _validationState: function (s) {
      const target = s.target || "Grow";
      const name = TARGET_NAMES[target] || target;
      const errors = s.errors || [];
      const errorCount = errors.filter((e) => e.severity === validation.ERROR).length;
      const warningCount = errors.filter((e) => e.severity === validation.WARNING).length;

      let text = "";
      let type = "Information";
      if (s.status === "running") {
        text = "Validating against " + name + "…";
      } else if (s.status === "valid") {
        type = "Success";
        text = "Passed validation for " + name + "." + (warningCount ? " " + plural(warningCount, "warning", "warnings") + " to look at." : "");
      } else if (s.status === "invalid") {
        type = "Error";
        text = "Validation for " + name + " found " + plural(errorCount, "error", "errors") + ". Fix " +
          (errorCount === 1 ? "it" : "them") + ", then validate again. Nothing was sent.";
      } else if (s.status === "stale") {
        text = "The values or the target changed since the last validation. Validate again before submitting.";
      }

      return {
        status: s.status,
        target: target,
        targetName: name,
        errors: errors,
        errorCount: errorCount,
        warningCount: warningCount,
        text: text,
        type: type,
        listTitle: (errorCount ? "To fix before sending (" + errorCount : "Warnings (" + warningCount) + ")",
        visible: s.status !== "idle"
      };
    },

    _setValidation: function (s) {
      const model = this.getView().getModel("review");
      model.setProperty("/validation", this._validationState(s));
      const doc = model.getProperty("/doc") || {};
      const needs = this._flat.filter((f) => f.needs).length;
      model.setProperty("/steps", this._steps(doc, needs, this._flat.length));
    },

    /** After a validation, an edit or a change of target makes its result out of date. The list stays, marked as old. */
    _markStale: function () {
      const model = this.getView().getModel("review");
      const v = model.getProperty("/validation");
      if (!v || (v.status !== "valid" && v.status !== "invalid")) { return; }

      const changed = this._flat.filter((f) => f.value !== f._validatedValue);
      const retargeted = model.getProperty("/target") !== v.target;
      if (!changed.length && !retargeted) { return; }

      changed.forEach((f) => { f.error = null; this._derive(f); f._validatedValue = f.value; });
      this._setValidation({ status: "stale", target: v.target, errors: v.errors });
    }
  });
});