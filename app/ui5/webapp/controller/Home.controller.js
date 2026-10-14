sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api",
  "../model/stage",
  "../model/docFilter"
], function (BaseController, JSONModel, MessageBox, api, stage, docFilter) {
  "use strict";

  const FIRST = 10;   // rows shown at first
  const MORE = 25;    // rows after "Show more"; beyond that, go to Documents

  return BaseController.extend("doccap.ui5.controller.Home", {

    onInit: function () {
      this._all = [];
      this._limit = FIRST;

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
        stageChoices: [],
        folderChoices: []
      }), "docs");
      this.getView().setModel(new JSONModel({
        stages: stage.STAGES.map((s) => ({ key: s.key, text: s.text, count: 0 })),
        canShowMore: false,
        showAll: false
      }), "home");

      this.getRouter().getRoute("home").attachPatternMatched(this._onMatched, this);
      this._subscribeDocs();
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
      this._apply();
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

    onShowMore: function () {
      this._limit = MORE;
      this._apply();
    },

    onViewAll: function () {
      const m = this.getView().getModel("docs");
      const q = {};
      if (m.getProperty("/stage") !== "all") { q.stage = m.getProperty("/stage"); }
      if (m.getProperty("/folder") !== docFilter.ALL) { q.folder = m.getProperty("/folder"); }
      if ((m.getProperty("/q") || "").trim()) { q.q = m.getProperty("/q").trim(); }
      this.getRouter().navTo("documents", { "?query": q });
    }
  });
});
