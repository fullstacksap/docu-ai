sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api"
], function (Controller, JSONModel, MessageBox, api) {
  "use strict";

  const FILTERS = {
    open: (d) => d.status !== "Submitted",
    attention: (d) => d.status === "Needs attention",
    review: (d) => d.status === "In review",
    ready: (d) => d.status === "Ready",
    all: () => true
  };

  return Controller.extend("doccap.ui5.controller.Inbox", {

    onInit: function () {
      // The router creates this view twice: once as "inbox", once as "submitted".
      this._mode = /submitted$/.test(this.getView().getId()) ? "submitted" : "inbox";
      this._all = [];

      this.getView().setModel(new JSONModel({
        title: this._mode === "submitted" ? "Submitted" : "Inbox",
        status: "open",
        q: "",
        folder: "",
        showFilter: this._mode !== "submitted",
        docs: []
      }), "list");

      this._router = this.getOwnerComponent().getRouter();
      this._router.getRoute(this._mode).attachPatternMatched(this._onMatched, this);
    },

    _onMatched: async function (e) {
      const query = e.getParameter("arguments")["?query"] || {};
      const model = this.getView().getModel("list");

      model.setProperty("/q", query.q || "");
      model.setProperty("/folder", query.folder || "");
      model.setProperty("/status", this._mode === "submitted" ? "all" : (FILTERS[query.status] ? query.status : "open"));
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
      model.setProperty("/title", folder ? "Folder: " + folder : (this._mode === "submitted" ? "Submitted" : "Inbox"));
    },

    _apply: function () {
      const model = this.getView().getModel("list");
      const status = model.getProperty("/status");
      const folder = model.getProperty("/folder");
      const q = (model.getProperty("/q") || "").trim().toLowerCase();

      let docs = this._all.slice();
      docs = this._mode === "submitted"
        ? docs.filter((d) => d.status === "Submitted")
        : docs.filter(FILTERS[status] || FILTERS.open);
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
