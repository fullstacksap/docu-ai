sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "../model/api",
  "../model/chatbot"
], function (Controller, JSONModel, MessageBox, api, chatbot) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Home", {

    onInit: function () {
      this.getView().setModel(new JSONModel({
        prompt: "",
        reply: "",
        replyType: "Information",
        chips: chatbot.suggestions.map((t) => ({ text: t })),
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

    // ----- AI strip -----

    onChip: function (e) {
      this.getView().getModel("home").setProperty("/prompt", e.getSource().getText());
      this.onAsk();
    },

    onAsk: async function () {
      const model = this.getView().getModel("home");
      const prompt = (model.getProperty("/prompt") || "").trim();
      if (!prompt) { return; }

      model.setProperty("/reply", "Thinking…");
      model.setProperty("/replyType", "Information");
      try {
        const r = await chatbot.ask(prompt, { page: "home" });
        if (!r.connected) {
          model.setProperty("/reply", "The chatbot app is not connected yet. Your question was not sent anywhere.");
          model.setProperty("/replyType", "Warning");
        } else {
          model.setProperty("/reply", r.answer);
          model.setProperty("/replyType", "Success");
        }
      } catch (err) {
        model.setProperty("/reply", "The chatbot could not answer: " + err.message);
        model.setProperty("/replyType", "Error");
      }
    },

    // ----- navigation -----

    onTile: function (e) {
      const status = e.getSource().data("status");   // attention | review | ready | submitted
      if (status === "submitted") {
        this._router.navTo("submitted");
      } else {
        this._router.navTo("inbox", { "?query": { status: status } });
      }
    },

    onOpenDoc: function (e) {
      const doc = e.getSource().getBindingContext("home").getObject();
      this._router.navTo("review", { docId: doc.id });
    }
  });
});
