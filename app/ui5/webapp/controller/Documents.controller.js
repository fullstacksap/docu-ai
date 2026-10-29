sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api",
  "../model/stage",
  "../model/docFilter",
  "../model/docQuery",
  "./DocDetails",
  "sap/ui/Device"
], function (BaseController, JSONModel, MessageBox, MessageToast, api, stage, docFilter, docQuery, DocDetails, Device) {
  "use strict";

  const PAGE = 25;         // rows per request; "Show more" adds another page
  const SEARCH_DELAY = 300; // ms to wait after the last key before asking the server
  const STAGE_KEYS = ["all"].concat(stage.ALL.map((s) => s.key));
  const STATUSES = ["Uploaded", "Extracting", "Extracted", "Reviewed", "Submitted", "Failed"];   // Duplicate rows are never listed

  /**
   * The Documents list. The server filters, sorts and pages (see model/docQuery.js); this controller keeps the
   * choices in the "docs" model and asks for a page whenever one of them changes.
   */
  // DocDetails: the details panel next to the table (row click)
  return BaseController.extend("doccap.ui5.controller.Documents", Object.assign({}, DocDetails, {

    onInit: function () {
      this._seq = 0;          // numbers the requests, so a slow old answer never overwrites a newer one
      this._folderList = [];  // [{ name, count }] from the server

      this.getView().setModel(new JSONModel({
        headerText: "",
        growing: false,       // paging is done with the Show more button below the table, from the server
        rows: [],
        count: 0,             // documents matching the filters, on the server
        left: 0,
        canShowMore: false,
        showMoreText: "",
        loading: false,
        canDelete: true,      // Delete in the details panel
        selected: null,       // the document shown in the details panel
        selectedId: null,
        listReport: true,     // checkboxes + Delete, "+", Supplier and PO columns (view/DocTable.fragment.xml)
        selectedCount: 0,
        supplier: "",         // filter bar
        po: "",
        stageOptions: [{ key: "all", text: this.getText("docsAllStages") }].concat(stage.ALL.map((s) => ({ key: s.key, text: s.text }))),
        stage: "all",
        typeOptions: [{ key: "all", text: this.getText("docsAllTypes") }].concat(docFilter.TYPE_CHOICES),
        docType: "all",
        typeChoices: docFilter.TYPE_CHOICES,
        folder: docFilter.ALL,
        folders: [{ key: docFilter.ALL, text: this.getText("allFolders") }],
        statuses: [],
        from: null,
        to: null,
        moreOpen: false,
        moreCount: 0,
        moreText: this.getText("docsMoreFilters"),
        sort: "newest",
        q: "",
        filtered: false,
        dialogFiltered: false,
        stageChoices: [],
        folderChoices: [],
        statusChoices: STATUSES.map((k) => ({ key: k, text: this.getText("status" + k) }))
      }), "docs");

      this.getRouter().getRoute("documents").attachPatternMatched(this._onMatched, this);
      this._subscribeDocs();

      // compact rows like SAP's own lists on a desktop; normal size on touch screens (fingers need the room)
      if (!Device.support.touch) { this.getView().addStyleClass("sapUiSizeCompact"); }
    },

    // Query parameters: ?stage=review&folder=Catering&q=inv
    _onMatched: async function (e) {
      const query = e.getParameter("arguments")["?query"] || {};
      const model = this.getView().getModel("docs");

      model.setProperty("/stage", STAGE_KEYS.includes(query.stage) ? query.stage : "all");
      model.setProperty("/docType", docFilter.TYPE_CHOICES.some((t) => t.key === query.type) ? query.type : "all");
      model.setProperty("/q", query.q || "");
      model.setProperty("/supplier", query.supplier || "");
      model.setProperty("/po", query.po || "");
      model.setProperty("/folder", query.folder || docFilter.ALL);
      model.setProperty("/statuses", []);
      model.setProperty("/from", null);
      model.setProperty("/to", null);
      model.setProperty("/sort", "newest");
      await this._reload();
    },

    onExtracted: function () {
      return this._reload();
    },

    /** new extraction, refresh button, "docsChanged" from the top bar: folders and the first page again */
    _reload: async function () {
      await Promise.all([this._loadFolders(), this._loadPage(false)]);
    },

    /** a filter, the search text or the sort changed: back to the first page */
    _apply: function () {
      return this._loadPage(false);
    },

    _loadFolders: async function () {
      try {
        this._folderList = await api.listFolders();
      } catch (err) {
        this._folderList = [];   // the Folder filter just stays short; the list itself reports errors
      }
      this._syncFilterState();
    },

    /**
     * Ask the server for a page. append = false: the first page, replacing the rows;
     * append = true: the next page (skip what is already shown), added below.
     */
    _loadPage: async function (append) {
      const model = this.getView().getModel("docs");
      const seq = ++this._seq;
      const shown = append ? model.getProperty("/rows").length : 0;
      model.setProperty("/loading", true);
      try {
        const res = await api.queryDocuments(model.getData(), PAGE, shown);
        if (seq !== this._seq) { return; }   // a newer request was started meanwhile
        if (!append) { this._clearSelection(); }   // new rows: old checkboxes would point at nothing
        model.setProperty("/rows", append ? model.getProperty("/rows").concat(res.rows) : res.rows);
        model.setProperty("/count", res.count);
      } catch (err) {
        if (seq !== this._seq) { return; }
        MessageBox.error(this.getText("docsLoadFailed", [err.message]));
        if (!append) {
          model.setProperty("/rows", []);
          model.setProperty("/count", 0);
        }
      }
      model.setProperty("/loading", false);
      this._syncFilterState();
    },

    // ----- the choices on the page -----

    /** typing waits a moment; the search button / Enter asks at once */
    onQuery: function (e) {
      const value = e.getParameter("newValue") ?? e.getParameter("query") ?? "";
      this.getView().getModel("docs").setProperty("/q", value);
      clearTimeout(this._timer);
      if (e.getParameter("query") !== undefined) {
        this._apply();
      } else {
        this._timer = setTimeout(() => this._apply(), SEARCH_DELAY);
      }
    },

    /** Supplier / PO number in the filter bar: wait a moment after the last key, like the search */
    onFilterLive: function () {
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._apply(), SEARCH_DELAY);
    },

    onToggleMore: function () {
      const m = this.getView().getModel("docs");
      m.setProperty("/moreOpen", !m.getProperty("/moreOpen"));
    },

    /** status or date range changed */
    onMoreFilterChange: function () {
      return this._apply();
    },

    onShowMore: function () {
      return this._loadPage(true);
    },

    onClearFilters: function () {
      const m = this.getView().getModel("docs");
      clearTimeout(this._timer);
      m.setProperty("/q", "");
      m.setProperty("/supplier", "");
      m.setProperty("/po", "");
      m.setProperty("/stage", "all");
      m.setProperty("/docType", "all");
      m.setProperty("/folder", docFilter.ALL);
      m.setProperty("/statuses", []);
      m.setProperty("/from", null);
      m.setProperty("/to", null);
      m.setProperty("/sort", "newest");
      return this._apply();
    },

    // ----- delete -----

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
      const model = view.getModel("docs");
      view.setBusy(true);
      try {
        await api.deleteDocument(row.id);
        this.onCloseDetails();
        // take the row out of the pages already loaded (the server dropped it too, so "Show more" still lines up)
        model.setProperty("/rows", model.getProperty("/rows").filter((r) => r.id !== row.id));
        model.setProperty("/count", Math.max(0, model.getProperty("/count") - 1));
        this._syncFilterState();
        MessageToast.show(this.getText("docsDeleted", [row.fileName]));
        this._loadFolders();   // folder counts changed
      } catch (err) {
        MessageBox.error(this.getText("docsDeleteFailed", [err.message]));
        this._reload();        // the list may be out of date (for example the document was submitted meanwhile)
      } finally {
        view.setBusy(false);
      }
    },

    onExit: function () {
      clearTimeout(this._timer);
      BaseController.prototype.onExit.apply(this, arguments);
    },

    /** header text, "Show more (n left)", the folder choices and the "filtered" flags */
    _syncFilterState: function () {
      const m = this.getView().getModel("docs");
      const s = m.getData();

      const folders = [{ key: docFilter.ALL, text: this.getText("allFolders") }]
        .concat(this._folderList.map((f) => ({ key: f.name, text: f.name + " (" + f.count + ")" })));
      if (s.folder && s.folder !== docFilter.ALL && !this._folderList.some((f) => f.name === s.folder)) {
        folders.push({ key: s.folder, text: s.folder });   // e.g. a folder named in the link that has no documents
      }
      m.setProperty("/folders", folders);
      m.setProperty("/folderChoices", folders.filter((f) => f.key !== docFilter.ALL));
      m.setProperty("/stageChoices", stage.ALL.map((st) => ({ key: st.key, text: st.text })));

      const shown = s.rows.length;
      const left = Math.max(0, s.count - shown);
      const q = (s.q || "").trim();
      m.setProperty("/left", left);
      m.setProperty("/canShowMore", left > 0);
      m.setProperty("/showMoreText", this.getText("docsShowMore", [left]));
      m.setProperty("/headerText", q
        ? this.getText("docsHeaderQuery", [shown, s.count, q])
        : this.getText("docsHeader", [shown, s.count]));

      const more = docQuery.moreCount(s);
      m.setProperty("/moreCount", more);
      m.setProperty("/moreText", more ? this.getText("docsMoreFiltersCount", [more]) : this.getText("docsMoreFilters"));
      m.setProperty("/filtered", docFilter.isFiltered(s));
      m.setProperty("/dialogFiltered", docFilter.isDialogFiltered(s));
    }
  }));
});
