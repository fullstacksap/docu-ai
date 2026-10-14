sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "../model/chatbot",
  "../model/api"
], function (Controller, JSONModel, chatbot, api) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Ask", {

    onInit: function () {
      this.getView().setModel(new JSONModel({
        prompt: "",
        reply: "",
        replyType: "Information",
        chips: chatbot.suggestions.map((t) => ({ text: t }))
      }), "ask");

      // a question typed on Home arrives here: fill it in and ask straight away
      this.getOwnerComponent().getRouter().getRoute("ask").attachPatternMatched(function () {
        const component = this.getOwnerComponent();
        const pending = component.pendingPrompt;
        component.pendingPrompt = null;
        if (pending) {
          this.getView().getModel("ask").setProperty("/prompt", pending);
          this.onAsk();
        }
      }, this);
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
          // demo: answer from the document list the UI already has
          const docs = await api.listDocuments();
          model.setProperty("/reply", "Demo answer from your document list: " + chatbot.demoAnswer(prompt, docs));
          model.setProperty("/replyType", "Information");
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
