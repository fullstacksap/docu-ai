sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api"
], function (BaseController, JSONModel, MessageBox, api) {
  "use strict";

  const ALL_FOLDERS = "__all";
  const STAGE_KEYS = ["all", "extracted", "review", "ready", "submitted"];

  return BaseController.extend("doccap.ui5.controller.Documents", {

    onInit: function () {
      this._all = [];

      this.getView().setModel(new JSONModel({
        headerText: "",
        growing: true,
        rows: [],
        stage: "all",
        folder: ALL_FOLDERS,
        folders: [{ key: ALL_FOLDERS, text: "All folders" }],
        q: ""
      }), "docs");

      this.getRouter().getRoute("documents").attachPatternMatched(this._onMatched, this);
    },

    // Query parameters: ?stage=review&folder=Catering&q=inv
    _onMatched: async function (e) {
      const query = e.getParameter("arguments")["?query"] || {};
      const model = this.getView().getModel("docs");

      model.setProperty("/stage", STAGE_KEYS.includes(query.stage) ? query.stage : "all");
      model.setProperty("/q", query.q || "");
      await this._load();
      // set the folder after the list of folders exists, adding it if the data has no such folder
      const folder = query.folder || ALL_FOLDERS;
      if (folder !== ALL_FOLDERS && !model.getProperty("/folders").some((f) => f.key === folder)) {
        model.getProperty("/folders").push({ key: folder, text: folder });
        model.refresh(true);
      }
      model.setProperty("/folder", folder);
      this._apply();
    },

    onExtracted: function () {
      return this._load().then(() => this._apply());
    },

    _load: async function () {
      try {
        this._all = (await api.listDocuments())
          .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
      } catch (err) {
        MessageBox.error("Could not load documents: " + err.message);
        this._all = [];
      }
      const names = Array.from(new Set(this._all.map((d) => d.folder))).sort();
      this.getView().getModel("docs").setProperty("/folders",
        [{ key: ALL_FOLDERS, text: "All folders" }].concat(names.map((n) => ({ key: n, text: n }))));
    },

    _apply: function () {
      const model = this.getView().getModel("docs");
      const stage = model.getProperty("/stage");
      const folder = model.getProperty("/folder");
      const q = (model.getProperty("/q") || "").trim().toLowerCase();

      const rows = this._all.filter((d) => {
        if (stage !== "all" && d.stageKey !== stage) { return false; }
        if (folder !== ALL_FOLDERS && d.folder !== folder) { return false; }
        if (q && !(d.fileName + " " + d.folder + " " + (d.sender || "") + " " + (d.subject || "")).toLowerCase().includes(q)) {
          return false;
        }
        return true;
      });

      model.setProperty("/rows", rows);
      model.setProperty("/headerText", rows.length + " of " + this._all.length + " documents");
    },

    onStage: function (e) {
      this.getView().getModel("docs").setProperty("/stage", e.getParameter("item").getKey());
      this._apply();
    },

    onFolder: function () {
      this._apply();
    },

    onQuery: function (e) {
      const value = e.getParameter("newValue") ?? e.getParameter("query") ?? "";
      this.getView().getModel("docs").setProperty("/q", value);
      this._apply();
    }
  });
});
