sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/core/Fragment",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "../model/docFilter",
  "./UploadDialog"
], function (Controller, Fragment, JSONModel, MessageBox, MessageToast, api, docFilter, UploadDialog) {
  "use strict";

  // route name -> side navigation key (the review screen belongs to Documents)
  // light / dark: SAP Horizon in both; the choice is kept in this browser
  const THEMES = { light: "sap_horizon", dark: "sap_horizon_dark" };
  const THEME_KEY = "docai-theme";

  function savedTheme() {
    try { return window.localStorage.getItem(THEME_KEY); } catch (e) { return null; }   // private windows may refuse
  }

  function systemPrefersDark() {
    return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  }

  function applyTheme(dark) {
    const name = dark ? THEMES.dark : THEMES.light;
    // the app's own colours (css/style.css "colours") switch with this class
    document.documentElement.classList.toggle("docaiDark", !!dark);
    // UI5 1.118+ has sap/ui/core/Theming; older versions use the core
    sap.ui.require(["sap/ui/core/Theming"], function (Theming) { Theming.setTheme(name); },
      function () { sap.ui.getCore().applyTheme(name); });
  }

  const ROUTE_TO_KEY = {
    home: "home",
    documents: "documents",
    review: "documents",
    ask: "ask",
    settings: "settings"
  };

  return Controller.extend("doccap.ui5.controller.App", {

    /** Text from the i18n file: this._t("key", [arg0, arg1]) */
    _t: function (key, args) {
      return this.getOwnerComponent().getModel("i18n").getResourceBundle().getText(key, args);
    },

    /** Name of the icon-only bell button (tooltip and screen-reader label). */
    _bellLabel: function (unread) {
      return unread > 0 ? this._t("bellLabelUnread", [unread]) : this._t("bellLabel");
    },

    /** Name of the icon-only Inbox button. */
    _inboxLabel: function (waiting) {
      return waiting > 0 ? this._t("inboxLabelWaiting", [waiting]) : this._t("inboxLabel");
    },

    onInit: function () {
      // light / dark: the saved choice, else the computer's setting
      const saved = savedTheme();
      const dark = saved ? saved === "dark" : systemPrefersDark();
      this.getView().setModel(new JSONModel({
        expanded: window.innerWidth >= 1000,   // start collapsed on narrow windows
        dark: dark
      }), "shell");
      applyTheme(dark);
      // nobody picked yet: follow the computer when it switches (for example at sunset)
      if (!saved && window.matchMedia) {
        const mq = window.matchMedia("(prefers-color-scheme: dark)");
        const follow = (e) => {
          if (savedTheme()) { return; }
          this.getView().getModel("shell").setProperty("/dark", e.matches);
          applyTheme(e.matches);
        };
        if (mq.addEventListener) { mq.addEventListener("change", follow); }
      }

      // top bar state: the search text and its suggestions, and the Inbox
      this.getView().setModel(new JSONModel({
        text: "",
        suggestions: [],
        inbox: [],
        inboxCount: 0,
        inboxLabel: this._inboxLabel(0),
        reviewCount: 0,
        showTopBar: false
      }), "bar");

      // the bell: newest notifications + unread count, refreshed by polling (spec 04)
      // newItems = unread, earlierItems = read; filter = the All / Unread tab
      this.getView().setModel(new JSONModel({
        items: [], newItems: [], earlierItems: [], filter: "all", unread: 0, badge: "", label: this._bellLabel(0)
      }), "notif");
      this._seenNotes = null;       // ids seen so far; null until the first load (so old ones do not count as new)

      this._docs = [];              // every document, as the lists see them
      this._started = new Set();    // ids extracted in this session: never offer Extract for them twice
      this._upload = new UploadDialog(this);
      this._wirePageDrop();

      // padding of the side column follows the expanded state (initial value + every change)
      this.getView().getModel("shell").bindProperty("/expanded").attachChange(this._applySideClass, this);
      this.getView().attachAfterRendering(this._applySideClass, this);

      this._router = this.getOwnerComponent().getRouter();
      this._router.attachRouteMatched(function (e) {
        this._routeName = e.getParameter("name");
        this._bar().setProperty("/showTopBar", this._routeName === "home");   // <-- add
        const key = ROUTE_TO_KEY[this._routeName];
        // set in code (not bound): a bound selectedKey is applied before the items exist and logs warnings
        if (key) { this._selectKey(key); }
        this._loadDocs();   // keeps the Inbox and bell counts current
      }, this);

      // the screens (and this bar) announce changes so every list stays current
      this._bus = this.getOwnerComponent().getEventBus();
      this._bus.subscribe("doccap", "docsChanged", this._loadDocs, this);

      // poll the bell every 30 seconds (not while the tab is hidden)
      this._loadNotifications();
      this._noteTimer = setInterval(function () {
        if (!document.hidden) { this._loadNotifications(); }
      }.bind(this), 30000);
    },

    onExit: function () {
      if (this._bus) { this._bus.unsubscribe("doccap", "docsChanged", this._loadDocs, this); }
      if (this._inbox) { this._inbox.destroy(); }
      if (this._upload) { this._upload.destroy(); }
      if (this._notifPopover) { this._notifPopover.destroy(); }
      clearInterval(this._noteTimer);
    },

    _applySideClass: function () {
      const side = this.byId("side");
      if (side) {
        side.toggleStyleClass("docaiSideExpanded", !!this.getView().getModel("shell").getProperty("/expanded"));
      }
    },

    _selectKey: function (key) {
      this.byId("sideNav").setSelectedKey(key);
    },

    onToggleTheme: function () {
      const model = this.getView().getModel("shell");
      const dark = !model.getProperty("/dark");
      model.setProperty("/dark", dark);
      applyTheme(dark);
      try { window.localStorage.setItem(THEME_KEY, dark ? "dark" : "light"); } catch (e) { /* not kept; works for this visit */ }
    },

    onToggleSideNav: function () {
      const model = this.getView().getModel("shell");
      model.setProperty("/expanded", !model.getProperty("/expanded"));
    },

    onNavSelect: function (e) {
      const key = e.getParameter("item").getKey();
      // Clicking the page you are already on should not stack history entries.
      // (Compare with the route, not the nav key: from a review screen, "Documents" must still navigate.)
      if (key !== this._routeName) { this._router.navTo(key); }
    },

    // ================= top bar =================

    _bar: function () {
      return this.getView().getModel("bar");
    },

    _loadDocs: async function () {
      try {
        const docs = await api.listDocuments();
        docs.forEach((d) => { if (this._started.has(d.id)) { d.canExtract = false; } });
        this._docs = docs;
      } catch (err) {
        this._docs = [];
      }

      const bar = this._bar();
      const waiting = this._docs.filter((d) => d.canExtract);
      // keep a type someone already chose in the open Inbox when the list refreshes
      const chosen = {};
      (bar.getProperty("/inbox") || []).forEach((r) => { chosen[r.id] = r.type; });
      bar.setProperty("/inbox", waiting.map((d) => ({
        id: d.id,
        fileName: d.fileName,
        icon: String(d.mimeType || "").indexOf("image/") === 0 ? "sap-icon://attachment-photo" : "sap-icon://pdf-attachment",
        description: [d.sender, d.subject, d.uploadedLabel].filter(Boolean).join(" · "),
        type: chosen[d.id] || ""
      })));
      bar.setProperty("/inboxCount", waiting.length);
      bar.setProperty("/inboxLabel", this._inboxLabel(waiting.length));
      bar.setProperty("/reviewCount", this._docs.filter((d) => d.stageKey === "review").length);
    },

    /** The upload dialog says which documents it started, so the Inbox never offers them again. */
    markStarted: function (id) {
      this._started.add(id);
    },

    // ----- search -----

    _suggest: function (term) {
      return docFilter.apply(this._docs, { q: term, stage: "all", folder: docFilter.ALL, sort: "newest" })
        .slice(0, 8)
        .map((d) => ({
          id: d.id,
          fileName: d.fileName,
          icon: String(d.mimeType || "").indexOf("image/") === 0 ? "sap-icon://attachment-photo" : "sap-icon://pdf-attachment",
          hint: [d.typeLabel, d.supplier, d.stage].filter(Boolean).join(" · ")
        }));
    },

    onSuggest: function (e) {
      const term = (e.getParameter("suggestValue") || "").trim();
      this._bar().setProperty("/suggestions", term ? this._suggest(term) : []);
      this.byId("searchBar").suggest();
    },

    /** A suggestion opens that document; Enter shows every match on the Documents page. */
    onSearch: function (e) {
      const item = e.getParameter("suggestionItem");
      if (item) {
        this._bar().setProperty("/text", "");
        this._router.navTo("review", { docId: item.getKey() });
        return;
      }
      if (e.getParameter("clearButtonPressed")) { return; }
      const value = (e.getParameter("query") || "").trim();
      if (value) { this._router.navTo("documents", { "?query": { q: value } }); }
    },

    // ----- upload -----

    onUpload: function () {
      this._upload.open();
    },

    /** Files dropped anywhere on the page open the upload dialog with them. */
    _wirePageDrop: function () {
      const has = (e) => e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") >= 0;
      const root = document.body;
      root.addEventListener("dragover", (e) => {
        if (!has(e)) { return; }
        e.preventDefault();
        document.documentElement.classList.add("docaiDragging");
      });
      root.addEventListener("dragleave", (e) => {
        if (!e.relatedTarget) { document.documentElement.classList.remove("docaiDragging"); }
      });
      root.addEventListener("drop", (e) => {
        document.documentElement.classList.remove("docaiDragging");
        if (!has(e)) { return; }
        e.preventDefault();   // never let the browser open the file itself
        if (e.target.closest && e.target.closest(".docaiDrop")) { return; }   // the dialog's own drop zone handles it
        const snap = UploadDialog.snapshot(e.dataTransfer);   // dataTransfer is emptied once the event is over
        this._upload.open().then(() => this._upload.addSnapshot(snap));
      });
    },

    /** refresh every list; in mock mode the pretend extraction finishes after ~4s, so refresh once more */
    _announceChange: function () {
      this._bus.publish("doccap", "docsChanged");
      if (api.isMock) {
        setTimeout(() => this._bus.publish("doccap", "docsChanged"), 4500);
      }
    },

    // ----- Inbox (files BPA delivered) -----

    onInbox: async function () {
      if (!this._inbox) {
        this._inbox = await Fragment.load({
          id: this.getView().getId() + "--inbox",
          name: "doccap.ui5.view.InboxDialog",
          controller: this
        });
        this.getView().addDependent(this._inbox);
      }
      this._inbox.open();
      this._loadDocs();
    },

    onInboxRefresh: async function () {
      this._inbox.setBusy(true);
      try { await this._loadDocs(); } finally { this._inbox.setBusy(false); }
      MessageToast.show(this._t("inboxRefreshed", [this._bar().getProperty("/inboxCount")]));
    },

    /** ✓ Extract: with the chosen type (kept, never reclassified), or Auto (the classifier decides). */
    onInboxExtract: async function (e) {
      const row = e.getSource().getBindingContext("bar").getObject();
      this._inbox.setBusy(true);
      try {
        if (row.type) { await api.setType(row.id, row.type); } else { await api.extract(row.id); }
        this._started.add(row.id);
        MessageToast.show(this._t("extractionStarted", [row.fileName]));
        this._announceChange();
      } catch (err) {
        MessageBox.error(this._t("extractionFailed", [err.message]));
      } finally {
        this._inbox.setBusy(false);
      }
    },

    onInboxClose: function () {
      this._inbox.close();
    },

    // ----- help and bell -----

    onHelp: function () {
      MessageBox.information(this._t("helpText"), { title: this._t("helpTitle") });
    },

    // ----- the notification bell -----

    _loadNotifications: async function () {
      let r;
      try { r = await api.notifications(); } catch (err) { return; }   // the bell must never break the page
      const model = this.getView().getModel("notif");
      model.setProperty("/items", r.items);
      model.setProperty("/newItems", r.items.filter((n) => n.unread));
      model.setProperty("/earlierItems", r.items.filter((n) => !n.unread));
      model.setProperty("/unread", r.unread);
      model.setProperty("/badge", r.unread > 99 ? "99+" : String(r.unread));
      model.setProperty("/label", this._bellLabel(r.unread));

      // a new event means a document changed: refresh the lists too
      const ids = new Set(r.items.map((n) => n.id));
      if (this._seenNotes && r.items.some((n) => !this._seenNotes.has(n.id))) {
        this._bus.publish("doccap", "docsChanged");
      }
      this._seenNotes = ids;
    },

    onBell: async function (e) {
      if (!this._notifPopover) {
        this._notifPopover = await Fragment.load({
          id: this.getView().getId() + "--notif",
          name: "doccap.ui5.view.NotificationPopover",
          controller: this
        });
        this.getView().addDependent(this._notifPopover);
      }
      if (this._notifPopover.isOpen()) { this._notifPopover.close(); return; }
      this._notifPopover.openBy(e.getSource());
      this._loadNotifications();
    },

    /** All / Unread tab: the view hides "Earlier" on Unread, nothing else to do */
    onNotifFilter: function (e) {
      this.getView().getModel("notif").setProperty("/filter", e.getParameter("item").getKey());
    },

    onNotifPress: async function (e) {
      const n = e.getSource().getBindingContext("notif").getObject();
      this._notifPopover.close();
      try { if (n.unread) { await api.markNotificationRead(n.id); } } catch (err) { /* opening the document matters more */ }
      this._loadNotifications();
      if (n.documentId) { this._router.navTo("review", { docId: n.documentId }); }
    },

    onMarkAllRead: async function () {
      try {
        await api.markAllNotificationsRead();
      } catch (err) {
        MessageToast.show(this._t("markReadFailed", [err.message]));
      }
      this._loadNotifications();
    }
  });
});
