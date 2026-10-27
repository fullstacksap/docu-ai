sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageToast",
  "../model/chatbot",
  "../model/api",
  "../model/markdown",
  "./AskActions"
], function (Controller, JSONModel, MessageToast, chatbot, api, markdown, AskActions) {
  "use strict";

  // what the "thinking" line says, in turn, while the answer is being worked out
  const STATUS = [
    [0, "Looking through your documents…"],
    [6000, "Still working, checking the extracted values…"],
    [15000, "This is taking longer than usual…"]
  ];

  // "TEMP TEST.pdf" card: second line is built from what the backend sent, skipping what is missing
  function cardSubtitle(c) {
    const parts = [];
    if (c.supplier) { parts.push(c.supplier); }
    if (c.amount) { parts.push(c.amount); }
    if (c.uploaded) {
      const d = new Date(c.uploaded);
      if (!isNaN(d)) { parts.push("Uploaded " + d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })); }
    }
    return parts.join(" · ");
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
          if (e.shiftKey) { return; }
          e.preventDefault();
          this.onSend();
        }
      }, this);

      // document links in answers open the review page inside the app (FormattedText would open a new tab);
      // action links (#/action/<action>/<id>) run the button the AI proposed, after the usual confirmation
      this.byId("askScroll").addEventDelegate({
        onclick: function (e) {
          const act = e.target && e.target.closest && e.target.closest('a[href^="#/action/"]');
          if (act) {
            e.preventDefault();
            const parts = act.getAttribute("href").split("/");   // ["#", "action", <action>, <id>]
            const found = this.getView().getModel("ask").getProperty("/messages")
              .reduce((all, m) => all.concat(m.actions || []), [])
              .filter((x) => x.action === parts[2] && x.documentId === parts[3]).pop();
            if (found) { AskActions.run(this, found); }
            return;
          }
          const a = e.target && e.target.closest && e.target.closest('a[href^="#/review/"]');
          if (!a) { return; }
          e.preventDefault();
          this.getOwnerComponent().getRouter().navTo("review", { docId: a.getAttribute("href").replace("#/review/", "") });
        }
      }, this);

      // from Home: either a conversation started in the Home card (carry it on here), or a question to ask now
      this.getOwnerComponent().getRouter().getRoute("ask").attachPatternMatched(function () {
        const component = this.getOwnerComponent();
        const chat = component.pendingChat;
        component.pendingChat = null;
        if (chat && chat.length && !this.getView().getModel("ask").getProperty("/busy")) {
          this.getView().getModel("ask").setProperty("/messages", chat);
          this._syncLayout();
        }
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

    // a suggestion is sent straight away
    onChip: function (e) {
      const model = this.getView().getModel("ask");
      if (model.getProperty("/busy")) { return; }
      model.setProperty("/prompt", e.getSource().getText());
      this.onSend();
    },

    onCopy: function (e) {
      const msg = e.getSource().getBindingContext("ask").getObject();
      const done = function () { MessageToast.show("Copied"); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(msg.text).then(done, function () { MessageToast.show("Copy is not allowed in this browser"); });
      } else {
        MessageToast.show("Copy is not allowed in this browser");
      }
    },

    // ask the same question again: the old answer (or error) is replaced
    onRetry: function (e) {
      const model = this.getView().getModel("ask");
      if (model.getProperty("/busy")) { return; }
      const path = e.getSource().getBindingContext("ask").getPath();
      const index = Number(path.split("/").pop());
      const messages = model.getProperty("/messages");
      let q = index - 1;
      while (q >= 0 && messages[q].role !== "user") { q--; }
      if (q < 0) { return; }
      const question = messages[q].text;
      model.setProperty("/messages", messages.slice(0, q));
      model.setProperty("/prompt", question);
      this.onSend();
    },

    // the Open button on a document card: same page the [doc:...] links open
    onOpenCard: function (e) {
      const card = e.getSource().getBindingContext("ask").getObject();
      this.getOwnerComponent().getRouter().navTo("review", { docId: card.documentId });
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
      messages.push({ role: "user", text: question, html: markdown.plain(question), cards: [] });
      messages.push({ role: "thinking", text: "", html: "", status: STATUS[0][1], cards: [] });
      model.setProperty("/messages", messages);
      model.setProperty("/prompt", "");
      model.setProperty("/busy", true);
      this._syncLayout();

      // the thinking line changes wording when the answer takes a while
      const started = Date.now();
      const ticker = setInterval(() => {
        const waited = Date.now() - started;
        const text = STATUS.filter((s) => waited >= s[0]).pop()[1];
        const list = model.getProperty("/messages");
        const last = list[list.length - 1];
        if (last && last.role === "thinking" && last.status !== text) { model.setProperty("/messages/" + (list.length - 1) + "/status", text); }
      }, 1000);

      let reply;
      try {
        const r = await api.ask(question, history);
        const cards = (r.cards || []).map((c) => ({ documentId: c.documentId, fileName: c.fileName, status: c.status || "", subtitle: cardSubtitle(c) }));
        const actions = await AskActions.decorate(r.actions);
        reply = {
          role: "assistant", text: r.answer,
          html: markdown.render(r.answer, r.citations) + AskActions.asHtml(actions),
          citations: r.citations || [], cards: cards, actions: actions
        };
      } catch (err) {
        const why = (err && err.message) || "The AI could not answer.";
        reply = { role: "error", text: why, html: markdown.plain(why), cards: [] };
      } finally {
        clearInterval(ticker);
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
