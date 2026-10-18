sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "../model/chatbot",
  "../model/api"
], function (Controller, JSONModel, chatbot, api) {
  "use strict";

  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /**
   * Answer text -> safe HTML. The text is escaped first, so nothing the AI (or a document) wrote can
   * become markup. Then [doc:<id>] (and any bare document id) turn into links to the review page,
   * and line breaks are kept.
   */
  function answerHtml(text, citations) {
    const labels = {};
    (citations || []).forEach((c) => { labels[String(c.documentId).toLowerCase()] = c.label; });
    const link = (id) => {
      const label = labels[id.toLowerCase()] || "document";
      return '<a href="#/review/' + id + '">' + escapeHtml(label) + "</a>";
    };
    return escapeHtml(text)
      .replace(/\[doc:([0-9a-f-]{36})\]/gi, (m, id) => link(id))
      .replace(/(^|[^/>"\w-])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])/gi, (m, pre, id) => pre + link(id))
      .replace(/\r?\n/g, "<br>");
  }

  return Controller.extend("doccap.ui5.controller.Ask", {

    onInit: function () {
      this.getView().setModel(new JSONModel({
        prompt: "",
        busy: false,
        messages: [],
        chips: chatbot.suggestions.map((t) => ({ text: t }))
      }), "ask");

      // Enter sends, Shift+Enter adds a new line
      this.byId("askInput").addEventDelegate({
        onsapenter: function (e) {
          e.preventDefault();
          this.onSend();
        }
      }, this);

      // document links in answers open the review page inside the app (FormattedText would open a new tab)
      this.byId("askScroll").addEventDelegate({
        onclick: function (e) {
          const a = e.target && e.target.closest && e.target.closest('a[href^="#/review/"]');
          if (!a) { return; }
          e.preventDefault();
          this.getOwnerComponent().getRouter().navTo("review", { docId: a.getAttribute("href").replace("#/review/", "") });
        }
      }, this);

      // a question typed on Home arrives here: ask straight away
      this.getOwnerComponent().getRouter().getRoute("ask").attachPatternMatched(function () {
        const component = this.getOwnerComponent();
        const pending = component.pendingPrompt;
        component.pendingPrompt = null;
        if (pending) {
          this.getView().getModel("ask").setProperty("/prompt", pending);
          this.onSend();
        }
      }, this);
    },

    onLiveChange: function (e) {
      this.getView().getModel("ask").setProperty("/prompt", e.getParameter("value"));
    },

    // a suggestion only fills the input; the user sends it
    onChip: function (e) {
      const model = this.getView().getModel("ask");
      model.setProperty("/prompt", e.getSource().getText());
      this.byId("askInput").focus();
    },

    onNewChat: function () {
      const model = this.getView().getModel("ask");
      if (model.getProperty("/busy")) { return; }
      model.setProperty("/messages", []);
      model.setProperty("/prompt", "");
      this._syncLayout();
      this.byId("askInput").focus();
    },

    onSend: async function () {
      const model = this.getView().getModel("ask");
      const question = (model.getProperty("/prompt") || "").trim();
      if (!question || model.getProperty("/busy")) { return; }

      // earlier turns the AI should know about (text only; the backend keeps the last 10)
      const history = model.getProperty("/messages")
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => ({ role: m.role, content: m.text }));

      const messages = model.getProperty("/messages").slice();
      messages.push({ role: "user", text: question, html: escapeHtml(question).replace(/\r?\n/g, "<br>") });
      messages.push({ role: "thinking", text: "", html: "" });
      model.setProperty("/messages", messages);
      model.setProperty("/prompt", "");
      model.setProperty("/busy", true);
      this._syncLayout();

      let reply;
      try {
        const r = await api.ask(question, history);
        reply = { role: "assistant", text: r.answer, html: answerHtml(r.answer, r.citations) };
      } catch (err) {
        reply = { role: "error", text: err.message, html: escapeHtml(err.message || "The AI could not answer. Try again.") };
      }

      const done = model.getProperty("/messages").filter((m) => m.role !== "thinking");
      done.push(reply);
      model.setProperty("/messages", done);
      model.setProperty("/busy", false);
      this._syncLayout();
    },

    // empty state: everything centred; chat state: input docked at the bottom, newest message in view
    _syncLayout: function () {
      const has = this.getView().getModel("ask").getProperty("/messages").length > 0;
      this.byId("askLayout").toggleStyleClass("docaiAskLayoutEmpty", !has);
      if (has) {
        setTimeout(() => {
          const sc = this.byId("askScroll");
          if (sc) { sc.scrollTo(0, 1e7, 100); }
        }, 50);
      }
    }
  });
});
