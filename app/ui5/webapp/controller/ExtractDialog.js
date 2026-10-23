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

  /** The new row is a duplicate: say so, then delete the row whichever button is pressed. */
  function askDuplicate(view, dup, onDone) {
    const text = (key, args) => view.getController().getText(key, args);
    const row = dup.row;
    const original = dup.original;
    const finish = function (outcome) { if (onDone) { onDone(row, outcome); } };
    const removeRow = async function () {
      try { await api.deleteDocument(row.id); } catch (err) { MessageToast.show(text("dupDeleteFailed", [err.message])); }
    };

    if (!original) {
      MessageBox.information(text("dupGone"), {
        title: text("dupTitle"),
        onClose: async function () { await removeRow(); finish({ cancelled: true }); }
      });
      return;
    }

    const own = original.createdBy === row.createdBy;
    const submitted = original.stageKey === "submitted";
    const args = [original.uploadedLabel, original.createdBy || "", original.stage];
    const message = text(own ? "dupOwn" : "dupOther", args) + (submitted ? " " + text("dupSubmitted") : "");
    const proceed = text("dupContinue");
    MessageBox.show(message, {
      title: text("dupTitle"),
      icon: submitted ? MessageBox.Icon.WARNING : MessageBox.Icon.INFORMATION,
      actions: [proceed, text("dupCancel")],
      emphasizedAction: proceed,
      onClose: async function (action) {
        await removeRow();
        finish(action === proceed ? { openId: original.id } : { cancelled: true });
      }
    });
  }

  return {
    /**
     * @param view the view that opens it
     * @param onDone called with the new document after a successful upload; after a duplicate upload it gets a
     *   second argument, outcome: { cancelled: true } or { openId } (the original to open). The duplicate row is deleted first.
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
            const doc = await api.upload(file, (model.getProperty("/folder") || "").trim());
            // keep the dialog busy until the backend has checked the file hash
            const dup = await api.awaitDuplicate(doc.id).catch(function () { return { duplicate: false }; });
            dialog.close();
            if (dup.duplicate) {
              askDuplicate(view, dup, onDone);
              return;
            }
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