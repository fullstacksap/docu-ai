sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api"
], function (Controller, JSONModel, MessageBox, MessageToast, api) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Upload", {

    onInit: function () {
      this._file = null;
      this.getView().setModel(new JSONModel({ busy: false, canUpload: false, folder: "", folders: [] }), "upload");
      this._router = this.getOwnerComponent().getRouter();
      this._router.getRoute("upload").attachPatternMatched(this._reset, this);
    },

    _reset: async function () {
      const model = this.getView().getModel("upload");
      this._file = null;
      this.byId("uploader").clear();
      model.setProperty("/canUpload", false);
      model.setProperty("/folder", "");
      try {
        const docs = await api.listDocuments();
        const names = Array.from(new Set(docs.map((d) => d.folder))).sort();
        model.setProperty("/folders", names.map((n) => ({ name: n })));
      } catch (err) { /* folder suggestions are optional */ }
    },

    onFileChange: function (e) {
      const files = e.getParameter("files");
      this._file = files && files[0] ? files[0] : null;
      this.getView().getModel("upload").setProperty("/canUpload", !!this._file);
    },

    onTypeMismatch: function () {
      MessageBox.warning("Only PDF files can be uploaded right now.");
    },

    onUpload: async function () {
      if (!this._file) { return; }
      const model = this.getView().getModel("upload");
      model.setProperty("/busy", true);
      try {
        const doc = await api.upload(this._file, (model.getProperty("/folder") || "").trim());
        MessageToast.show(doc.fileName + " uploaded. Extraction has started.");
        this._router.navTo("inbox");
      } catch (err) {
        MessageBox.error("Upload failed: " + err.message);
      } finally {
        model.setProperty("/busy", false);
      }
    }
  });
});
