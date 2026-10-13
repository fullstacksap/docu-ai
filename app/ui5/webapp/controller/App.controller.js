sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "../model/api"
], function (Controller, JSONModel, api) {
  "use strict";

  // route name -> side navigation key (the review screen belongs to the Inbox)
  const ROUTE_TO_KEY = {
    home: "home",
    inbox: "inbox",
    review: "inbox",
    folders: "folders",
    submitted: "submitted",
    upload: "upload",
    settings: "settings"
  };

  return Controller.extend("doccap.ui5.controller.App", {

    onInit: function () {
      this.getView().setModel(new JSONModel({ suggestions: [] }), "shell");

      this._router = this.getOwnerComponent().getRouter();
      this._router.attachRouteMatched(function (e) {
        const key = ROUTE_TO_KEY[e.getParameter("name")];
        if (key) { this.byId("sideNav").setSelectedKey(key); }
      }, this);
    },

    onToggleSideNav: function () {
      const page = this.byId("toolPage");
      page.setSideExpanded(!page.getSideExpanded());
    },

    onNavSelect: function (e) {
      this._router.navTo(e.getParameter("item").getKey());
    },

    // ----- search over files and folders -----

    onSuggest: async function (e) {
      const q = (e.getParameter("suggestValue") ?? e.getParameter("value") ?? "").trim().toLowerCase();
      const model = this.getView().getModel("shell");
      if (!q) { model.setProperty("/suggestions", []); return; }

      let docs = [];
      try { docs = await api.listDocuments(); } catch (err) { /* suggestions are best-effort */ }

      const files = docs
        .filter((d) => d.fileName.toLowerCase().includes(q))
        .map((d) => ({ text: d.fileName, description: "File · " + d.folder }));

      const counts = {};
      docs.forEach((d) => { counts[d.folder] = (counts[d.folder] || 0) + 1; });
      const folders = Object.keys(counts)
        .filter((n) => n.toLowerCase().includes(q))
        .map((n) => ({ text: n, description: "Folder · " + counts[n] + " files" }));

      model.setProperty("/suggestions", folders.concat(files).slice(0, 8));
    },

    onSearch: function (e) {
      let query = e.getParameter("query");
      const item = e.getParameter("suggestionItem");
      if (!query && item) { query = item.getText(); }
      query = (query || "").trim();
      if (!query) { return; }
      this._router.navTo("inbox", { "?query": { q: query, status: "all" } });
    }
  });
});
