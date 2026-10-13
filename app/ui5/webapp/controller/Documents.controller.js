sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api"
], function (Controller, JSONModel, MessageBox, api) {
  "use strict";

  // status filter keys (the statuses are renamed and made exact in the data piece)
  const FILTERS = {
    open: (d) => d.status !== "Submitted",
    attention: (d) => d.status === "Needs attention",
    review: (d) => d.status === "In review",
    ready: (d) => d.status === "Ready",
    submitted: (d) => d.status === "Submitted",
    all: () => true
  };

  return Controller.extend("doccap.ui5.controller.Documents", {

    onInit: function () {
      this._all = [];

      this.getView().setModel(new JSONModel({
        title: "Documents",
        status: "all",
        q: "",
        folder: "",
        docs: []
      }), "list");

      this._router = this.getOwnerComponent().getRouter();
      this._router.getRoute("documents").attachPatternMatched(this._onMatched, this);
    },

    _onMatched: async function (e) {
      const query = e.getParameter("arguments")["?query"] || {};
      const model = this.getView().getModel("list");

      model.setProperty("/q", query.q || "");
      model.setProperty("/folder", query.folder || "");
      model.setProperty("/status", FILTERS[query.status] ? query.status : "all");
      this._setTitle();

      try {
        this._all = await api.listDocuments();
      } catch (err) {
        MessageBox.error("Could not load documents: " + err.message);
        this._all = [];
      }
      this._apply();
    },

    _setTitle: function () {
      const model = this.getView().getModel("list");
      const folder = model.getProperty("/folder");
      model.setProperty("/title", folder ? "Documents · " + folder : "Documents");
    },

    _apply: function () {
      const model = this.getView().getModel("list");
      const status = model.getProperty("/status");
      const folder = model.getProperty("/folder");
      const q = (model.getProperty("/q") || "").trim().toLowerCase();

      let docs = this._all.filter(FILTERS[status] || FILTERS.all);
      if (folder) { docs = docs.filter((d) => d.folder === folder); }
      if (q) { docs = docs.filter((d) => (d.fileName + " " + d.folder).toLowerCase().includes(q)); }

      model.setProperty("/docs", docs);
    },

    onStatus: function (e) {
      this.getView().getModel("list").setProperty("/status", e.getParameter("item").getKey());
      this._apply();
    },

    onQuery: function (e) {
      const value = e.getParameter("newValue") ?? e.getParameter("query") ?? "";
      this.getView().getModel("list").setProperty("/q", value);
      this._apply();
    },

    onClearFolder: function () {
      this.getView().getModel("list").setProperty("/folder", "");
      this._setTitle();
      this._apply();
    },

    onOpen: function (e) {
      const doc = e.getSource().getBindingContext("list").getObject();
      this._router.navTo("review", { docId: doc.id });
    }
  });
});
