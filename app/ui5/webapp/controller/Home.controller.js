sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api"
], function (Controller, JSONModel, MessageBox, api) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Home", {

    onInit: function () {
      this.getView().setModel(new JSONModel({
        counts: { extracted: 0, review: 0, ready: 0, submitted: 0 },
        recent: []
      }), "home");

      this._router = this.getOwnerComponent().getRouter();
      this._router.getRoute("home").attachPatternMatched(this._load, this);
    },

    _load: async function () {
      const model = this.getView().getModel("home");
      try {
        const docs = await api.listDocuments();
        const count = (k) => docs.filter((d) => d.stageKey === k).length;
        model.setProperty("/counts", {
          extracted: count("extracted"),
          review: count("review"),
          ready: count("ready"),
          submitted: count("submitted")
        });
        model.setProperty("/recent", docs.slice(0, 6));
      } catch (err) {
        MessageBox.error("Could not load documents: " + err.message);
      }
    },

    // ----- navigation -----

    onTile: function (e) {
      const status = e.getSource().data("status");   // extracted | review | ready | submitted
      this._router.navTo("documents", { "?query": { status: status } });
    },

    onOpenDoc: function (e) {
      const doc = e.getSource().getBindingContext("home").getObject();
      this._router.navTo("review", { docId: doc.id });
    }
  });
});
