sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "../model/stage",
  "../model/docFilter",
  "../model/chatbot",
  "./DocDetails"
], function (BaseController, JSONModel, MessageBox, MessageToast, api, stage, docFilter, chatbot, DocDetails) {
  "use strict";

  const FIRST = 10;   // rows shown at first
  const MORE = 25;    // rows after "Show more"; beyond that, go to Documents
  const ATTENTION = 4;        // documents listed under "Needs your attention"

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  /** "Good morning, Siti": the first name of whoever is logged in (api.me), or just "Good morning" */
  function greeting(name) {
    const h = new Date().getHours();
    const part = h < 12 ? "Good morning" : (h < 18 ? "Good afternoon" : "Good evening");
    return name ? part + ", " + name : part;
  }

  // DocDetails: the details panel next to the table (row click)
  return BaseController.extend("doccap.ui5.controller.Home", Object.assign({}, DocDetails, {

    onInit: function () {
      this._all = [];
      this._limit = FIRST;
      this._userName = "";

      this.getView().setModel(new JSONModel({
        headerText: "",
        growing: false,
        rows: [],
        stage: "all",
        folder: docFilter.ALL,
        folders: [{ key: docFilter.ALL, text: "All folders" }],
        sort: "newest",
        q: "",
        filtered: false,
        dialogFiltered: false,
        canDelete: true,      // Delete in the details panel, as on Documents
        selected: null,       // the document shown in the details panel
        selectedId: null,
        listReport: false,    // Home: plain list; the Documents page is the full list (checkboxes, filters)
        selectedCount: 0,
        stageChoices: [],
        folderChoices: []
      }), "docs");
      this.getView().setModel(new JSONModel({
        stages: stage.STAGES.map((s) => ({ key: s.key, text: s.text, count: 0 })),
        canShowMore: false,
        showAll: false,
        greeting: greeting(""),
        briefing: "",
        reviewTotal: 0,
        attention: [],
        empty: false,
        prompt: "",
        chips: chatbot.suggestions.slice(0, 3).map((t) => ({ text: t }))
      }), "home");

      this.getRouter().getRoute("home").attachPatternMatched(this._onMatched, this);
      this._subscribeDocs();

      // the greeting uses the logged-in user's first name; without it, it just says "Good morning"
      api.me().then((u) => {
        this._userName = u.name || "";
        this.getView().getModel("home").setProperty("/greeting", greeting(this._userName));
      }).catch(() => { /* the greeting is not worth an error message */ });
    },

    _onMatched: function () {
      this._limit = FIRST;
      const m = this.getView().getModel("docs");
      m.setProperty("/q", "");
      m.setProperty("/stage", "all");
      m.setProperty("/folder", docFilter.ALL);
      m.setProperty("/sort", "newest");
      return this._reload();
    },

    onExtracted: function () {
      return this._reload();
    },

    _reload: async function () {
      try {
        this._all = await api.listDocuments();
      } catch (err) {
        MessageBox.error("Could not load documents: " + err.message);
        this._all = [];
      }

      const home = this.getView().getModel("home");
      home.setProperty("/stages", stage.STAGES.map((s) => ({
        key: s.key,
        text: s.text,
        count: this._all.filter((d) => d.stageKey === s.key).length
      })));
      home.setProperty("/greeting", greeting(this._userName));
      this._syncOverview();
      this._apply();
    },

    /** attention list + the one-line briefing: plain counts from the loaded list (no backend, no model) */
    _syncOverview: function () {
      const home = this.getView().getModel("home");
      const inReview = this._all
        .filter((d) => d.stageKey === "review")
        .sort((a, b) => (b.flaggedCount || 0) - (a.flaggedCount || 0));
      const ready = this._all.filter((d) => d.stageKey === "ready").length;

      home.setProperty("/empty", !this._all.length);
      home.setProperty("/reviewTotal", inReview.length);
      home.setProperty("/attention", inReview.slice(0, ATTENTION).map((d) => ({
        id: d.id,
        fileName: d.fileName,
        meta: d.uploadedLabel,
        flaggedText: plural(d.flaggedCount || 0, "flagged field", "flagged fields")
      })));

      let text;
      if (!this._all.length) {
        text = "No documents yet. Extract your first file to get started.";
      } else if (inReview.length) {
        const top = inReview[0];
        text = plural(inReview.length, "document needs", "documents need") + " review. " +
          top.fileName + " has the most flagged fields (" + top.flaggedCount + ")." +
          (ready ? " " + ready + " ready to submit." : "");
      } else if (ready) {
        text = "Nothing left to review. " + plural(ready, "document is", "documents are") + " ready to submit.";
      } else {
        text = "Nothing is waiting for you.";
      }
      home.setProperty("/briefing", text);
    },

    _apply: function () {
      const docs = this.getView().getModel("docs");
      const home = this.getView().getModel("home");
      this._syncFilterState(this._all);

      const matches = docFilter.apply(this._all, docs.getData());
      const total = this._all.length;
      const rows = matches.slice(0, this._limit);
      const filtered = docs.getProperty("/filtered");

      docs.setProperty("/rows", rows);
      docs.setProperty("/headerText", !total ? "Latest documents"
        : (filtered ? "Matching documents" : "Latest documents") + " · " + rows.length + " of " + (filtered ? matches.length : total));

      const canShowMore = this._limit < MORE && matches.length > this._limit;
      home.setProperty("/canShowMore", canShowMore);
      home.setProperty("/showAll", !canShowMore && matches.length > FIRST);
    },

    // ----- actions -----

    onStage: function (e) {
      this.getRouter().navTo("documents", { "?query": { stage: e.getSource().data("stage") } });
    },

    onReviewNext: function () {
      const first = this.getView().getModel("home").getProperty("/attention/0");
      if (first) { this.getRouter().navTo("review", { docId: first.id }); }
    },

    onAttentionPress: function (e) {
      const row = e.getSource().getBindingContext("home").getObject();
      this.getRouter().navTo("review", { docId: row.id });
    },

    onViewReview: function () {
      this.getRouter().navTo("documents", { "?query": { stage: "review" } });
    },

    // ----- AI prompt: open Ask AI with the question already filled in -----

    onAsk: function () {
      const home = this.getView().getModel("home");
      this._goAsk((home.getProperty("/prompt") || "").trim());
      home.setProperty("/prompt", "");
    },

    onChip: function (e) {
      this._goAsk(e.getSource().getText());
    },

    _goAsk: function (question) {
      this.getOwnerComponent().pendingPrompt = question || null;
      this.getRouter().navTo("ask");
    },

    onShowMore: function () {
      this._limit = MORE;
      this._apply();
    },

    // ----- delete (same as the Documents page) -----

    /** trash icon on a row: ask first, the server has the final say (srv/review-service.js) */
    onDelete: function (e) {
      const row = e.getSource().getBindingContext("docs").getObject();
      const deleteText = this.getText("docsDeleteAction");
      MessageBox.confirm(this.getText("docsDeleteConfirm", [row.fileName]), {
        title: this.getText("docsDeleteTitle"),
        actions: [deleteText, MessageBox.Action.CANCEL],
        emphasizedAction: deleteText,
        onClose: (action) => {
          if (action === deleteText) { this._delete(row); }
        }
      });
    },

    _delete: async function (row) {
      const view = this.getView();
      view.setBusy(true);
      try {
        await api.deleteDocument(row.id);
        this.onCloseDetails();
        MessageToast.show(this.getText("docsDeleted", [row.fileName]));
      } catch (err) {
        MessageBox.error(this.getText("docsDeleteFailed", [err.message]));
      } finally {
        view.setBusy(false);
      }
      await this._reload();   // stage counts, attention list and the table all change
    },

    onViewAll: function () {
      const m = this.getView().getModel("docs");
      const q = {};
      if (m.getProperty("/stage") !== "all") { q.stage = m.getProperty("/stage"); }
      if (m.getProperty("/folder") !== docFilter.ALL) { q.folder = m.getProperty("/folder"); }
      if ((m.getProperty("/q") || "").trim()) { q.q = m.getProperty("/q").trim(); }
      this.getRouter().navTo("documents", { "?query": q });
    }
  }));
});
