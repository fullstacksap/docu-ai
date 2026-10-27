/**
 * The "Extract" dialog: pick a PDF and a folder, upload it, hand the new document back.
 * Used by Home and Documents through BaseController.onExtract.
 */
sap.ui.define([
  "sap/ui/core/Fragment",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "./DuplicatePrompt"
], function (Fragment, JSONModel, MessageBox, MessageToast, api, DuplicatePrompt) {
  "use strict";

  let opening = false;

  /** "Already uploaded: Open / Cancel". onDone gets the existing document and { openId } or { cancelled: true }. */
  async function askDuplicate(view, fileName, original, onDone) {
    const openId = await DuplicatePrompt.open(view, { fileName: fileName, original: original });
    if (onDone) { onDone(original, openId ? { openId: openId } : { cancelled: true }); }
  }

  return {
    /**
     * @param view the view that opens it
     * @param onDone called with the new document after a successful upload. When the file was already there it is
     *   called with the existing document and a second argument, outcome: { cancelled: true } or { openId }.
     *   Nothing new is kept in that case.
     */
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
            // api.upload checks for the same file first and throws err.duplicate without saving anything
            const doc = await api.upload(file, (model.getProperty("/folder") || "").trim());
            // fallback: the server can still find a duplicate after the upload (two uploads at the same moment,
            // or a browser that cannot hash). Then the new row is removed before asking.
            const dup = await api.awaitDuplicate(doc.id).catch(function () { return { duplicate: false }; });
            dialog.close();
            if (dup.duplicate) {
              try { await api.deleteDocument(dup.row.id); } catch (e) { /* the server removes leftover duplicates itself */ }
              askDuplicate(view, file.name, dup.original, onDone);
              return;
            }
            MessageToast.show(doc.fileName + " uploaded. Extraction has started.");
            if (onDone) { onDone(doc); }
          } catch (err) {
            if (err.duplicate) {
              dialog.close();
              askDuplicate(view, file.name, err.original, onDone);
              return;
            }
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