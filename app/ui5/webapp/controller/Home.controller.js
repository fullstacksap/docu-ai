sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "../model/stage",
  "../model/docFilter",
  "../model/askSuggest",
  "./DocDetails",
  "../model/markdown",
  "./AskActions"
], function (BaseController, JSONModel, MessageBox, MessageToast, api, stage, docFilter, askSuggest, DocDetails, markdown, AskActions) {
  "use strict";

  const FIRST = 10;   // rows shown at first
  const MORE = 25;    // rows after "Show more"; beyond that, go to Documents
  const ATTENTION = 4;        // documents listed under "Needs your attention"

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  // answer cards: the second line, from what the backend sent (same as the Ask AI page)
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

  // same line as on the Ask AI page: "rules" = exact, no AI; "ai" = the model wrote it; "" = not an answer
  function sourceLabel(r) {
    if (r.source === "ai") { return "ai"; }
    return r.source === "rules" && r.intent ? "rules" : "";
  }

  /** "Good morning, Siti": the first name from the login (api.me); "Guest" when there is no login name */
  function greeting(name) {
    const h = new Date().getHours();
    const part = h < 12 ? "Good morning" : (h < 18 ? "Good afternoon" : "Good evening");
    return part + ", " + (name || "Guest");
  }

  // DocDetails: the details panel next to the table (row click)
  return BaseController.extend("doccap.ui5.controller.Home", Object.assign({}, DocDetails, {

    onInit: function () {
      this._all = [];
      this._limit = FIRST;
      this._userName = "";

      this.getView().setModel(new JSONModel({
        headerText: "",
        growing: false,
        rows: [],
        stage: "all",
        docType: "all",
        typeChoices: docFilter.TYPE_CHOICES,
        folder: docFilter.ALL,
        folders: [{ key: docFilter.ALL, text: "All folders" }],
        sort: "newest",
        q: "",
        filtered: false,
        dialogFiltered: false,
        canDelete: true,      // Delete in the details panel, as on Documents
        selected: null,       // the document shown in the details panel
        selectedId: null,
        listReport: false,    // Home: plain list; the Documents page is the full list (checkboxes, filters)
        selectedCount: 0,
        stageChoices: [],
        folderChoices: []
      }), "docs");
      this.getView().setModel(new JSONModel({
        stages: stage.STAGES.map((s) => ({ key: s.key, text: s.text, count: 0 })),
        canShowMore: false,
        showAll: false,
        greeting: greeting(""),
        briefing: "",
        reviewTotal: 0,
        attention: [],
        empty: false,
        prompt: "",
        chips: askSuggest.forHome({ hasModel: false, docs: [] }).map((t) => ({ text: t })),
        // the answer shown in the Ask AI card: { question, busy, html, cards, actions, label }
        ask: { question: "", busy: false, html: "", cards: [], actions: [], label: "" }
      }), "home");
      this._chat = [];   // this card's conversation, so a follow-up question has context and can move to Ask AI
      // an AI model behind the rules (config().askModel); until the server says so, rule questions only
      this._hasModel = false;
      api.config().then((c) => { this._hasModel = !!c.askModel; this._chips(); }, () => {});

      // the prompt: Enter asks, Shift+Enter adds a line (same as the Ask AI page)
      this.byId("homeAskInput").addEventDelegate({
        onsapenter: function (e) {
          if (e.shiftKey) { return; }
          e.preventDefault();
          this.onAsk();
        }
      }, this);

      this.getRouter().getRoute("home").attachPatternMatched(this._onMatched, this);
      this._subscribeDocs();

      // document links in an answer open the review page inside the app (FormattedText would open a new tab)
      this.byId("homeAnswer").addEventDelegate({
        onclick: function (e) {
          const a = e.target && e.target.closest && e.target.closest('a[href^="#/review/"]');
          if (!a) { return; }
          e.preventDefault();
          this.getRouter().navTo("review", { docId: a.getAttribute("href").replace("#/review/", "") });
        }
      }, this);

      // the greeting uses the logged-in user's first name; without it, it just says "Good morning"
      api.me().then((u) => {
        this._userName = u.name || "";
        this.getView().getModel("home").setProperty("/greeting", greeting(this._userName));
      }).catch(() => { /* the greeting is not worth an error message */ });
    },

    _onMatched: function () {
      this._limit = FIRST;
      const m = this.getView().getModel("docs");
      m.setProperty("/q", "");
      m.setProperty("/stage", "all");
      m.setProperty("/folder", docFilter.ALL);
      m.setProperty("/sort", "newest");
      return this._reload();
    },

    onExtracted: function () {
      return this._reload();
    },

    _reload: async function () {
      try {
        this._all = await api.listDocuments();
      } catch (err) {
        MessageBox.error("Could not load documents: " + err.message);
        this._all = [];
      }

      const home = this.getView().getModel("home");
      home.setProperty("/stages", stage.STAGES.map((s) => ({
        key: s.key,
        text: s.text,
        count: this._all.filter((d) => d.stageKey === s.key).length
      })));
      home.setProperty("/greeting", greeting(this._userName));
      this._syncOverview();
      this._apply();
    },

    /** attention list + the one-line briefing: plain counts from the loaded list (no backend, no model) */
    _syncOverview: function () {
      const home = this.getView().getModel("home");
      const inReview = this._all
        .filter((d) => d.stageKey === "review")
        .sort((a, b) => (b.flaggedCount || 0) - (a.flaggedCount || 0));
      const ready = this._all.filter((d) => d.stageKey === "ready").length;
      // waiting for a person to choose the type (a scan, or the app could not tell): nothing is extracted until then
      const needType = this._all.filter((d) => d.stageKey === "needstype");

      home.setProperty("/empty", !this._all.length);
      home.setProperty("/reviewTotal", inReview.length + needType.length);
      home.setProperty("/attention", needType.concat(inReview).slice(0, ATTENTION).map((d) => d.stageKey === "needstype" ? {
        id: d.id,
        fileName: d.fileName,
        meta: d.uploadedLabel,
        flaggedText: "Choose the document type",
        flagText: "Type?",
        flagTip: "Choose the document type, then the fields are extracted"
      } : {
        id: d.id,
        fileName: d.fileName,
        meta: d.uploadedLabel,
        flaggedText: plural(d.flaggedCount || 0, "flagged field", "flagged fields"),
        // a document can need review with no flagged field: its last SAP check failed. Say that, not "0".
        flagText: d.flaggedCount > 0 ? String(d.flaggedCount) : "SAP check",
        flagTip: d.flaggedCount > 0 ? plural(d.flaggedCount, "flagged field", "flagged fields") : "Failed the last SAP check"
      }));

      let text;
      if (!this._all.length) {
        text = "No documents yet. Upload your first files to get started.";
      } else if (inReview.length || needType.length) {
        const typeText = needType.length ? plural(needType.length, "document needs", "documents need") + " a type. " : "";
        if (!inReview.length) {
          text = typeText + (ready ? ready + " ready to submit." : "");
        } else {
          const top = inReview[0];
          text = typeText + plural(inReview.length, "document needs", "documents need") + " review. " +
            (top.flaggedCount > 0
              ? top.fileName + " has the most flagged fields (" + top.flaggedCount + ")."
              : top.fileName + " failed the last SAP check.") +
            (ready ? " " + ready + " ready to submit." : "");
        }
      } else if (ready) {
        text = "Nothing left to review. " + plural(ready, "document is", "documents are") + " ready to submit.";
      } else {
        text = "Nothing is waiting for you.";
      }
      home.setProperty("/briefing", text);
      this._chips();
    },

    /** the suggestions under the prompt: the documents as they are, and only what this deployment can answer */
    _chips: function () {
      const list = askSuggest.forHome({ hasModel: this._hasModel, docs: this._all || [] });
      this.getView().getModel("home").setProperty("/chips", list.map((t) => ({ text: t })));
    },

    _apply: function () {
      const docs = this.getView().getModel("docs");
      const home = this.getView().getModel("home");
      this._syncFilterState(this._all);

      const matches = docFilter.apply(this._all, docs.getData());
      const total = this._all.length;
      const rows = matches.slice(0, this._limit);
      const filtered = docs.getProperty("/filtered");

      docs.setProperty("/rows", rows);
      docs.setProperty("/headerText", !total ? "Latest documents"
        : (filtered ? "Matching documents" : "Latest documents") + " · " + rows.length + " of " + (filtered ? matches.length : total));

      const canShowMore = this._limit < MORE && matches.length > this._limit;
      home.setProperty("/canShowMore", canShowMore);
      home.setProperty("/showAll", !canShowMore && matches.length > FIRST);
    },

    // ----- actions -----

    onStage: function (e) {
      this.getRouter().navTo("documents", { "?query": { stage: e.getSource().data("stage") } });
    },

    onReviewNext: function () {
      const first = this.getView().getModel("home").getProperty("/attention/0");
      if (first) { this.getRouter().navTo("review", { docId: first.id }); }
    },

    onAttentionPress: function (e) {
      const row = e.getSource().getBindingContext("home").getObject();
      this.getRouter().navTo("review", { docId: row.id });
    },

    onViewReview: function () {
      this.getRouter().navTo("documents", { "?query": { stage: "review" } });
    },

    // ----- AI prompt: answered right here; "Continue in Ask AI" carries the conversation over -----

    onAsk: function () {
      const home = this.getView().getModel("home");
      const q = (home.getProperty("/prompt") || "").trim();
      if (!q) { this._goAsk(null); return; }   // empty box: open the Ask AI page
      home.setProperty("/prompt", "");
      this._askHere(q);
    },

    onChip: function (e) {
      this._askHere(e.getSource().getText());
    },

    _askHere: async function (question) {
      const home = this.getView().getModel("home");
      if (home.getProperty("/ask/busy")) { return; }
      const history = this._chat.map((m) => ({ role: m.role, content: m.text }));
      this._chat.push({ role: "user", text: question, html: markdown.plain(question), cards: [] });
      home.setProperty("/ask", { question: question, busy: true, html: "", cards: [], actions: [], label: "" });

      let reply;
      let actions = [];
      try {
        const r = await api.ask(question, history);
        const cards = (r.cards || []).map((c) => ({ documentId: c.documentId, fileName: c.fileName, status: c.status || "", subtitle: cardSubtitle(c) }));
        actions = await AskActions.decorate(r.actions);
        // the suggestions go with the chat to the Ask AI page ("Continue in Ask AI")
        const next = askSuggest.afterAnswer({ hasModel: this._hasModel, source: r.source, intent: r.intent, facts: r.facts, question: question });
        reply = {
          role: "assistant", text: r.answer, html: markdown.render(r.answer, r.citations), citations: r.citations || [], cards: cards, actions: actions,
          label: sourceLabel(r), suggestions: next.map((t) => ({ text: t }))
        };
      } catch (err) {
        const why = (err && err.message) || "The AI could not answer.";
        reply = { role: "error", text: why, html: markdown.plain(why), cards: [], actions: [] };
      }
      this._chat.push(reply);
      home.setProperty("/ask", { question: question, busy: false, html: reply.html, cards: reply.cards.slice(0, 5), actions: actions, label: reply.label || "" });
    },

    /** a button the AI proposed: run it (Submit / Delete ask first); a done button greys out */
    onAskAction: async function (e) {
      const ctx = e.getSource().getBindingContext("home");
      const a = ctx.getObject();
      const done = await AskActions.run(this, a);
      if (done && a.action !== "open") { this.getView().getModel("home").setProperty(ctx.getPath() + "/done", true); }
    },

    onAskCard: function (e) {
      const card = e.getSource().getBindingContext("home").getObject();
      this.getRouter().navTo("review", { docId: card.documentId });
    },

    /** the conversation so far moves to the Ask AI page, where it can go on */
    onContinueAsk: function () {
      // on the Ask AI page the buttons become links under the answer
      this.getOwnerComponent().pendingChat = this._chat.map((m) =>
        (m.actions && m.actions.length ? Object.assign({}, m, { html: m.html + AskActions.asHtml(m.actions) }) : m));
      this.getRouter().navTo("ask");
    },

    onClearAsk: function () {
      this._chat = [];
      this.getView().getModel("home").setProperty("/ask", { question: "", busy: false, html: "", cards: [], actions: [], label: "" });
    },

    _goAsk: function (question) {
      this.getOwnerComponent().pendingPrompt = question || null;
      this.getRouter().navTo("ask");
    },

    onShowMore: function () {
      this._limit = MORE;
      this._apply();
    },

    // ----- delete (same as the Documents page) -----

    /** trash icon on a row: ask first, the server has the final say (srv/review-service.js) */
    onDelete: function (e) {
      const row = e.getSource().getBindingContext("docs").getObject();
      const deleteText = this.getText("docsDeleteAction");
      MessageBox.confirm(this.getText("docsDeleteConfirm", [row.fileName]), {
        title: this.getText("docsDeleteTitle"),
        actions: [deleteText, MessageBox.Action.CANCEL],
        emphasizedAction: deleteText,
        onClose: (action) => {
          if (action === deleteText) { this._delete(row); }
        }
      });
    },

    _delete: async function (row) {
      const view = this.getView();
      view.setBusy(true);
      try {
        await api.deleteDocument(row.id);
        this.onCloseDetails();
        MessageToast.show(this.getText("docsDeleted", [row.fileName]));
      } catch (err) {
        MessageBox.error(this.getText("docsDeleteFailed", [err.message]));
      } finally {
        view.setBusy(false);
      }
      await this._reload();   // stage counts, attention list and the table all change
    },

    onViewAll: function () {
      const m = this.getView().getModel("docs");
      const q = {};
      if (m.getProperty("/stage") !== "all") { q.stage = m.getProperty("/stage"); }
      if (m.getProperty("/folder") !== docFilter.ALL) { q.folder = m.getProperty("/folder"); }
      if ((m.getProperty("/q") || "").trim()) { q.q = m.getProperty("/q").trim(); }
      this.getRouter().navTo("documents", { "?query": q });
    }
  }));
});
