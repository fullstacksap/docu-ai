sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "../model/chatbot"
], function (Controller, JSONModel, chatbot) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Ask", {

    onInit: function () {
      this.getView().setModel(new JSONModel({
        prompt: "",
        reply: "",
        replyType: "Information",
        chips: chatbot.suggestions.map((t) => ({ text: t }))
      }), "ask");
    },

    onChip: function (e) {
      this.getView().getModel("ask").setProperty("/prompt", e.getSource().getText());
      this.onAsk();
    },

    onAsk: async function () {
      const model = this.getView().getModel("ask");
      const prompt = (model.getProperty("/prompt") || "").trim();
      if (!prompt) { return; }

      model.setProperty("/reply", "Thinking…");
      model.setProperty("/replyType", "Information");
      try {
        const r = await chatbot.ask(prompt, { page: "ask" });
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
    }
  });
});
