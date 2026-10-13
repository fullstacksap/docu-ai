sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api",
  "../model/stage"
], function (BaseController, JSONModel, MessageBox, api, stage) {
  "use strict";

  const FIRST = 10;   // rows shown at first
  const MORE = 25;    // rows after "Show more"; beyond that, go to Documents

  return BaseController.extend("doccap.ui5.controller.Home", {

    onInit: function () {
      this._all = [];
      this._limit = FIRST;

      this.getView().setModel(new JSONModel({ headerText: "", growing: false, rows: [] }), "docs");
      this.getView().setModel(new JSONModel({
        stages: stage.STAGES.map((s) => ({ key: s.key, text: s.text, count: 0 })),
        canShowMore: false,
        showAll: false
      }), "home");

      this.getRouter().getRoute("home").attachPatternMatched(this._onMatched, this);
    },

    _onMatched: function () {
      this._limit = FIRST;
      this.byId("search").setValue("");
      return this._load();
    },

    onExtracted: function () {
      return this._load();
    },

    _load: async function () {
      try {
        this._all = (await api.listDocuments())
          .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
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
      this._render();
    },

    _render: function () {
      const total = this._all.length;
      const rows = this._all.slice(0, this._limit);
      const docs = this.getView().getModel("docs");
      const home = this.getView().getModel("home");

      docs.setProperty("/rows", rows);
      docs.setProperty("/headerText", total ? "Latest documents · " + rows.length + " of " + total : "Latest documents");

      const canShowMore = this._limit < MORE && total > this._limit;
      home.setProperty("/canShowMore", canShowMore);
      home.setProperty("/showAll", !canShowMore && total > FIRST);
    },

    // ----- actions -----

    onSearch: function (e) {
      const q = (e.getParameter("query") || "").trim();
      this.getRouter().navTo("documents", { "?query": q ? { q: q } : {} });
    },

    onStage: function (e) {
      this.getRouter().navTo("documents", { "?query": { stage: e.getSource().data("stage") } });
    },

    onShowMore: function () {
      this._limit = MORE;
      this._render();
    },

    onViewAll: function () {
      this.getRouter().navTo("documents");
    }
  });
});
