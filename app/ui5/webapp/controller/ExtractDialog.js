/**
 * The "Extract" dialog: pick a PDF and a folder, upload it, hand the new document back.
 * Used by Home and Documents through BaseController.onExtract.
 */
sap.ui.define([
  "sap/ui/core/Fragment",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api"
], function (Fragment, JSONModel, MessageBox, MessageToast, api) {
  "use strict";

  let opening = false;

  return {
    /** @param view the view that opens it; @param onDone called with the new document after a successful upload */
    open: async function (view, onDone) {
      if (opening) { return; }
      opening = true;

      const model = new JSONModel({ canUpload: false, folder: "", folders: [] });
      let file = null;
      let dialog = null;

      const handlers = {
        onFileChange: function (e) {
          const files = e.getParameter("files");
          file = files && files[0] ? files[0] : null;
          model.setProperty("/canUpload", !!file);
        },

        onTypeMismatch: function () {
          MessageBox.warning("Only PDF files can be extracted right now.");
        },

        onCancel: function () {
          dialog.close();
        },

        onExtract: async function () {
          if (!file) { return; }
          dialog.setBusy(true);
          try {
            const doc = await api.upload(file, (model.getProperty("/folder") || "").trim());
            dialog.close();
            MessageToast.show(doc.fileName + " uploaded. Extraction has started.");
            if (onDone) { onDone(doc); }
          } catch (err) {
            MessageBox.error("Upload failed: " + err.message);
          } finally {
            dialog.setBusy(false);
          }
        }
      };

      try {
        dialog = await Fragment.load({
          id: view.getId() + "--extract",
          name: "doccap.ui5.view.ExtractDialog",
          controller: handlers
        });
      } finally {
        opening = false;
      }

      view.addDependent(dialog);
      dialog.setModel(model, "extract");
      dialog.attachAfterClose(function () { dialog.destroy(); });

      // folder suggestions are a convenience; ignore failures
      api.listDocuments().then(function (docs) {
        const names = Array.from(new Set(docs.map((d) => d.folder))).sort();
        model.setProperty("/folders", names.map((n) => ({ name: n })));
      }).catch(function () { /* optional */ });

      dialog.open();
    }
  };
});
