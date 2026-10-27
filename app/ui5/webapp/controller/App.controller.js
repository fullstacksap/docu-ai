sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/core/Fragment",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "../model/docFilter",
  "./DuplicatePrompt"
], function (Controller, Fragment, JSONModel, MessageBox, MessageToast, api, docFilter, DuplicatePrompt) {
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

      // top bar state: what is in the file box, and what the Extract button should look like
      this.getView().setModel(new JSONModel({
        text: "",
        suggestions: [],
        inbox: [],
        inboxCount: 0,
        inboxLabel: this._inboxLabel(0),
        reviewCount: 0,
        showTopBar: false,
        extractText: this._t("extractButton"),
        extractIcon: "sap-icon://upload",
        extractType: "Emphasized",
        extractEnabled: false
      }), "bar");

      // the bell: newest notifications + unread count, refreshed by polling (spec 04)
      // newItems = unread, earlierItems = read; filter = the All / Unread tab
      this.getView().setModel(new JSONModel({
        items: [], newItems: [], earlierItems: [], filter: "all", unread: 0, badge: "", label: this._bellLabel(0)
      }), "notif");
      this._seenNotes = null;       // ids seen so far; null until the first load (so old ones do not count as new)

      this._docs = [];              // every document, as the lists see them
      this._picked = null;          // the stored document chosen in the box
      this._localFile = null;       // or a PDF chosen from this computer
      this._started = new Set();    // ids extracted in this session: never offer Extract for them twice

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
      bar.setProperty("/inbox", waiting.map((d) => ({
        id: d.id,
        fileName: d.fileName,
        description: [d.sender, d.subject].filter(Boolean).join(" · ")
      })));
      bar.setProperty("/inboxCount", waiting.length);
      bar.setProperty("/inboxLabel", this._inboxLabel(waiting.length));
      bar.setProperty("/reviewCount", this._docs.filter((d) => d.stageKey === "review").length);

      // the picked file may have changed state (for example extraction just finished)
      if (this._picked) {
        this._picked = this._docs.find((d) => d.id === this._picked.id) || null;
        if (!this._picked) { this._clearBox(); }
      }
      this._syncButton();
    },

    /** What Extract says and does depends only on what is in the box. */
    _syncButton: function () {
      const bar = this._bar();
      let text = this._t("extractButton");
      let icon = "sap-icon://upload";
      let type = "Emphasized";
      let enabled = false;

      if (this._localFile) {
        enabled = true;
      } else if (this._picked) {
        enabled = true;
        if (!this._picked.canExtract) {          // already extracted (or running): do not spend another extraction
          text = this._t("openButton");
          icon = "sap-icon://display";
          type = "Default";
        }
      }
      bar.setProperty("/extractText", text);
      bar.setProperty("/extractIcon", icon);
      bar.setProperty("/extractType", type);
      bar.setProperty("/extractEnabled", enabled);
    },

    _clearBox: function () {
      this._picked = null;
      this._localFile = null;
      this._bar().setProperty("/text", "");
      this._bar().setProperty("/suggestions", []);
      const box = this.byId("fileBox");
      if (box) { box.setValue(""); }
      this._syncButton();
    },

    _pickDoc: function (doc) {
      this._picked = doc;
      this._localFile = null;
      this._bar().setProperty("/text", doc.fileName);
      this.byId("fileBox").setValue(doc.fileName);
      this._bar().setProperty("/suggestions", []);
      this._syncButton();
    },

    _suggest: function (term) {
      return docFilter.apply(this._docs, { q: term, stage: "all", folder: docFilter.ALL, sort: "newest" })
        .sort((a, b) => Number(b.canExtract) - Number(a.canExtract))   // files that can be extracted first
        .slice(0, 8)
        .map((d) => ({
          id: d.id,
          fileName: d.fileName,
          hint: this._t(d.canExtract ? "hintReadyToExtract" : "hintAlreadyExtracted")
        }));
    },

    onSuggest: function (e) {
      const term = (e.getParameter("suggestValue") || "").trim();
      this._bar().setProperty("/suggestions", term ? this._suggest(term) : []);
    },

    onSuggestionSelected: function (e) {
      const item = e.getParameter("selectedItem");
      const doc = item && this._docs.find((d) => d.id === item.getKey());
      if (doc) { this._pickDoc(doc); }
    },

    /** typing (or the clear icon) changes the box: anything typed after a pick drops the pick */
    onBoxChange: function (e) {
      const value = e.getParameter("value") || "";
      this._bar().setProperty("/text", value);

      const keeps = (this._picked && value === this._picked.fileName)
        || (this._localFile && value === this._localFile.name);
      if (!keeps) {
        this._picked = null;
        this._localFile = null;
      }

      // typing a file name in full counts as choosing it
      const exact = !this._picked && !this._localFile && value.trim() &&
        this._docs.find((d) => d.fileName.toLowerCase() === value.trim().toLowerCase());
      if (exact) { this._pickDoc(exact); return; }

      this._syncButton();
    },

    /** Enter: a full file name picks it, anything else shows the matching documents */
    onBoxSubmit: function () {
      if (this._picked || this._localFile) { return; }
      const value = (this._bar().getProperty("/text") || "").trim();
      if (value) { this._router.navTo("documents", { "?query": { q: value } }); }
    },

    /** the clip icon inside the box: choose a PDF from this computer */
    onBrowse: function () {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".pdf,application/pdf";
      input.onchange = () => {
        const file = input.files && input.files[0];
        if (!file) { return; }
        if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
          MessageBox.warning(this._t("onlyPdf"));
          return;
        }
        this._localFile = file;
        this._picked = null;
        this._bar().setProperty("/text", file.name);
        this.byId("fileBox").setValue(file.name);
        this._syncButton();
      };
      input.click();
    },

    onExtractPress: async function () {
      const view = this.getView();

      // 1) a file from this computer: store it, extraction starts
      if (this._localFile) {
        view.setBusy(true);
        try {
          const doc = await api.upload(this._localFile, "");
          this._started.add(doc.id);
          MessageToast.show(this._t("uploadStarted", [doc.fileName]));
          this._localFile = null;
          this._picked = Object.assign({}, doc, { canExtract: false });
          this._announceChange();
          this._router.navTo("review", { docId: doc.id });
        } catch (err) {
          if (err.duplicate) {
            // the same file is already there: nothing was saved. Open it, or leave it.
            const fileName = this._localFile ? this._localFile.name : "";
            view.setBusy(false);
            const openId = await DuplicatePrompt.open(view, { fileName: fileName, original: err.original });
            this._clearBox();
            if (openId) { this._router.navTo("review", { docId: openId }); }
            return;
          }
          MessageBox.error(this._t("uploadFailed", [err.message]));
        } finally {
          view.setBusy(false);
        }
        return;
      }

      const doc = this._picked;
      if (!doc) { return; }

      // 2) already extracted: open it instead of extracting again
      if (!doc.canExtract) {
        this._router.navTo("review", { docId: doc.id });
        return;
      }

      // 3) a stored file (search, or Inbox from BPA): extract it
      view.setBusy(true);
      try {
        await api.extract(doc.id);
        this._started.add(doc.id);
        this._picked = Object.assign({}, doc, { canExtract: false });
        MessageToast.show(this._t("extractionStarted", [doc.fileName]));
        this._announceChange();
        this._router.navTo("review", { docId: doc.id });
      } catch (err) {
        MessageBox.error(this._t("extractionFailed", [err.message]));
      } finally {
        view.setBusy(false);
      }
    },

    /** refresh the bar and every list; in mock mode the pretend extraction finishes after ~4s, so refresh once more */
    _announceChange: function () {
      this._syncButton();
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
    },

    onInboxSelect: function (e) {
      const row = e.getParameter("listItem").getBindingContext("bar").getObject();
      const doc = this._docs.find((d) => d.id === row.id);
      if (doc) { this._pickDoc(doc); }
      this._inbox.close();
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
