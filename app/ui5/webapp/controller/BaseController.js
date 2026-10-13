/**
 * Behaviour shared by the two screens that list documents (Home and Documents).
 * Subclasses provide a "docs" model for the shared row table (see view/DocTable.fragment.xml)
 * and may override onExtracted to refresh after an upload.
 */
sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "./ExtractDialog"
], function (Controller, ExtractDialog) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.BaseController", {

    getRouter: function () {
      return this.getOwnerComponent().getRouter();
    },

    /** press handler of a row in the shared table */
    onOpen: function (e) {
      const doc = e.getSource().getBindingContext("docs").getObject();
      this.getRouter().navTo("review", { docId: doc.id });
    },

    onExtract: function () {
      ExtractDialog.open(this.getView(), this.onExtracted.bind(this));
    },

    onExtracted: function () { /* override */ }
  });
});
