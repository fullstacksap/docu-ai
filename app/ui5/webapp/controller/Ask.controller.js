sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageToast",
  "../model/askSuggest",
  "../model/api",
  "../model/markdown",
  "./AskActions"
], function (Controller, JSONModel, MessageToast, askSuggest, api, markdown, AskActions) {
  "use strict";

  // what the "thinking" line says, in turn, while the answer is being worked out
  const STATUS = [
    [0, "Looking through your documents…"],
    [6000, "Still working, checking the extracted values…"],
    [15000, "This is taking longer than usual…"]
  ];

  /**
   * A different greeting each visit, like a person would say it: the time of day, the login name ("Guest" without one),
   * and sometimes what is waiting. Never the same one twice in a row.
   */
  function pickGreeting(name, waiting, last) {
    const who = name || "Guest";
    const h = new Date().getHours();
    const part = h < 5 ? "Working late" : (h < 12 ? "Good morning" : (h < 18 ? "Good afternoon" : "Good evening"));
    const list = [
      part + ", " + who,
      "What would you like to know, " + who + "?",
      "How can I help with your documents?",
      "Back at it, " + who + "?",
      "Hi " + who + ", what are we looking at today?"
    ];
    if (h >= 18 || h < 5) { list.push("Evening, " + who + ". What do you need?"); }
    if (waiting > 0) { list.push(waiting === 1 ? "1 document is waiting for you" : waiting + " documents are waiting for you"); }
    if (waiting === 0) { list.push("All caught up. Ask me anything"); }
    const choices = list.filter((g) => g !== last);
    return choices[Math.floor(Math.random() * choices.length)];
  }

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

  // how long a new message keeps data-fresh="yes": the CSS fade/slide-in is 200 ms
  const FRESH_MS = 300;

  /**
   * The line under an answer: "rules" = exact, from the documents, no AI; "ai" = the model wrote it ("AI can make
   * mistakes"); "" = neither (the rules' help text or "follow-up needs the model": not an answer; demo mode).
   */
  function sourceLabel(r) {
    if (r.source === "ai") { return "ai"; }
    return r.source === "rules" && r.intent ? "rules" : "";
  }

  return Controller.extend("doccap.ui5.controller.Ask", {

    onInit: function () {
      this.getView().setModel(new JSONModel({
        prompt: "",
        busy: false,
        greeting: "",
        messages: [],
        // an AI model behind the rules (config().askModel). Until the server says so: none, so only rule questions
        hasModel: false,
        chips: askSuggest.forEmpty().map((t) => ({ text: t }))
      }), "ask");
      api.config().then((c) => { this.getView().getModel("ask").setProperty("/hasModel", !!c.askModel); }, () => {});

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
        this._greet();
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

    /**
     * A fresh greeting. The login name and the number waiting are fetched once and kept; until the name is known
     * the title stays empty (no "Guest" flashing before the real name).
     */
    _greet: function () {
      const model = this.getView().getModel("ask");
      const say = () => {
        const g = pickGreeting(this._userName, this._waiting, this._lastGreeting);
        this._lastGreeting = g;
        model.setProperty("/greeting", g);
      };
      if (this._userName !== undefined) { say(); }
      Promise.all([
        api.me().catch(() => ({ name: "" })),
        api.listDocuments().catch(() => null)
      ]).then(([user, docs]) => {
        const first = this._userName === undefined;
        this._userName = user.name || "";
        this._waiting = docs ? docs.filter((d) => d.stageKey === "review").length : undefined;
        if (first) { say(); }
      });
    },

    onNewChat: function () {
      const model = this.getView().getModel("ask");
      if (model.getProperty("/busy")) { return; }
      this._greet();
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
      messages.push({ role: "user", text: question, html: markdown.plain(question), cards: [], fresh: true });
      messages.push({ role: "thinking", text: "", html: "", status: STATUS[0][1], cards: [], fresh: true });
      model.setProperty("/messages", messages);
      model.setProperty("/prompt", "");
      model.setProperty("/busy", true);
      this._syncLayout();
      this._settle();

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
        const next = askSuggest.afterAnswer({
          hasModel: model.getProperty("/hasModel"), source: r.source, intent: r.intent, facts: r.facts, question: question
        });
        reply = {
          role: "assistant", text: r.answer,
          html: markdown.render(r.answer, r.citations) + AskActions.asHtml(actions),
          citations: r.citations || [], cards: cards, actions: actions,
          label: sourceLabel(r), suggestions: next.map((t) => ({ text: t })), fresh: true
        };
      } catch (err) {
        const why = (err && err.message) || "The AI could not answer.";
        reply = { role: "error", text: why, html: markdown.plain(why), cards: [], fresh: true };
      } finally {
        clearInterval(ticker);
      }

      const done = model.getProperty("/messages").filter((m) => m.role !== "thinking");
      done.push(reply);
      model.setProperty("/messages", done);
      model.setProperty("/busy", false);
      this._syncLayout();
      this._settle();
    },

    /**
     * New messages animate once. A JSON model update renders the whole list again, so the animation is tied to
     * data-fresh and switched off shortly after; older messages never slide in a second time.
     */
    _settle: function () {
      clearTimeout(this._freshTimer);
      this._freshTimer = setTimeout(() => {
        const model = this.getView().getModel("ask");
        (model.getProperty("/messages") || []).forEach((m, i) => { if (m.fresh) { model.setProperty("/messages/" + i + "/fresh", false); } });
      }, FRESH_MS);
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
