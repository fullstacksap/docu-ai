sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api",
  "../model/stage",
  "../model/docFilter"
], function (BaseController, JSONModel, MessageBox, api, stage, docFilter) {
  "use strict";

  const STAGE_KEYS = ["all"].concat(stage.STAGES.map((s) => s.key));
  return BaseController.extend("doccap.ui5.controller.Documents", {

    onInit: function () {
      this._all = [];

      this.getView().setModel(new JSONModel({
        headerText: "",
        growing: true,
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

      this.getRouter().getRoute("documents").attachPatternMatched(this._onMatched, this);
      this._subscribeDocs();
    },

    // Query parameters: ?stage=review&folder=Catering&q=inv
    _onMatched: async function (e) {
      const query = e.getParameter("arguments")["?query"] || {};
      const model = this.getView().getModel("docs");

      model.setProperty("/stage", STAGE_KEYS.includes(query.stage) ? query.stage : "all");
      model.setProperty("/q", query.q || "");
      model.setProperty("/folder", query.folder || docFilter.ALL);
      model.setProperty("/sort", "newest");
      await this._reload();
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
      this._apply();
    },

    _apply: function () {
      const model = this.getView().getModel("docs");
      this._syncFilterState(this._all);
      const rows = docFilter.apply(this._all, model.getData());
      model.setProperty("/rows", rows);
      const q = (model.getProperty("/q") || "").trim();
      model.setProperty("/headerText", rows.length + " of " + this._all.length + " documents" + (q ? ' matching "' + q + '"' : ""));
    }
  });
});
