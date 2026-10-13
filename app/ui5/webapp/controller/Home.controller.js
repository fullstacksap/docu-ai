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
        counts: { attention: 0, review: 0, ready: 0, submitted: 0 },
        recent: []
      }), "home");

      this._router = this.getOwnerComponent().getRouter();
      this._router.getRoute("home").attachPatternMatched(this._load, this);
    },

    _load: async function () {
      const model = this.getView().getModel("home");
      try {
        const docs = await api.listDocuments();
        const count = (s) => docs.filter((d) => d.status === s).length;
        model.setProperty("/counts", {
          attention: count("Needs attention"),
          review: count("In review"),
          ready: count("Ready"),
          submitted: count("Submitted")
        });
        model.setProperty("/recent", docs.slice(0, 6));
      } catch (err) {
        MessageBox.error("Could not load documents: " + err.message);
      }
    },

    // ----- navigation -----

    onTile: function (e) {
      const status = e.getSource().data("status");   // attention | review | ready | submitted
      this._router.navTo("documents", { "?query": { status: status } });
    },

    onOpenDoc: function (e) {
      const doc = e.getSource().getBindingContext("home").getObject();
      this._router.navTo("review", { docId: doc.id });
    }
  });
});
