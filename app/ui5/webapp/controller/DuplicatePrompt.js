/**
 * "Already uploaded" popup, shown when someone uploads a file that is already in the app.
 * Two choices: Cancel (nothing is kept) or Open (go to the existing document).
 *
 *   DuplicatePrompt.open(view, { fileName, original }).then(function (openId) { ... })
 *   openId = the existing document's id when Open was pressed, otherwise null.
 *   original = a document from model/api.js (normDoc), or null when it cannot be read any more.
 */
sap.ui.define([
  "sap/m/Dialog",
  "sap/m/Bar",
  "sap/m/Title",
  "sap/m/Button",
  "sap/m/Text",
  "sap/m/library"
], function (Dialog, Bar, Title, Button, Text, mobileLibrary) {
  "use strict";

  const ButtonType = mobileLibrary.ButtonType;

  function message(fileName, o) {
    if (!o) {
      return "“" + fileName + "” was already uploaded, but that document can no longer be opened. Nothing was saved.";
    }
    const renamed = o.fileName && o.fileName !== fileName ? " as “" + o.fileName + "”" : "";
    const when = o.uploadedLabel ? " on " + o.uploadedLabel : "";
    const where = o.stage ? " It is at the “" + o.stage + "” stage." : "";
    const sent = o.stageKey === "submitted" || o.status === "Submitted" ? " It was already submitted to SAP." : "";
    return "“" + fileName + "” was already uploaded" + renamed + when + "." + where + sent +
      " Do you want to open it?";
  }

  return {
    open: function (view, opts) {
      return new Promise(function (resolve) {
        const original = opts.original || null;
        let openId = null;
        let dialog = null;
        const close = function () { dialog.close(); };

        const buttons = original
          ? [
              new Button({ text: "Cancel", press: close }),
              new Button({
                text: "Open",
                type: ButtonType.Emphasized,
                press: function () { openId = original.id; close(); }
              })
            ]
          : [new Button({ text: "Close", type: ButtonType.Emphasized, press: close })];

        dialog = new Dialog({
          type: "Message",
          contentWidth: "26rem",
          customHeader: new Bar({
            contentLeft: [new Title({ text: "Already uploaded", level: "H5" })],
            contentRight: [new Button({ icon: "sap-icon://decline", type: ButtonType.Transparent, tooltip: "Close", press: close })]
          }),
          content: [new Text({ text: message(opts.fileName, original) })],
          buttons: buttons,
          initialFocus: buttons[buttons.length - 1],
          afterClose: function () {
            dialog.destroy();
            resolve(openId);
          }
        });
        dialog.addStyleClass("docaiDupDialog");
        if (view) { view.addDependent(dialog); }
        dialog.open();
      });
    }
  };
});
