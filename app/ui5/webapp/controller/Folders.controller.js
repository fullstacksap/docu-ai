sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api"
], function (Controller, JSONModel, MessageBox, api) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Folders", {

    onInit: function () {
      this.getView().setModel(new JSONModel({ items: [] }), "folders");
      this._router = this.getOwnerComponent().getRouter();
      this._router.getRoute("folders").attachPatternMatched(this._load, this);
    },

    _load: async function () {
      try {
        const docs = await api.listDocuments();
        const byFolder = {};
        docs.forEach((d) => {
          const f = byFolder[d.folder] || (byFolder[d.folder] = { name: d.folder, count: 0, attention: 0 });
          f.count += 1;
          f.attention += d.attention || 0;
        });
        const items = Object.keys(byFolder).sort().map((k) => byFolder[k]);
        this.getView().getModel("folders").setProperty("/items", items);
      } catch (err) {
        MessageBox.error("Could not load folders: " + err.message);
      }
    },

    onOpenFolder: function (e) {
      const folder = e.getSource().getBindingContext("folders").getObject();
      this._router.navTo("inbox", { "?query": { folder: folder.name, status: "all" } });
    }
  });
});
