/**
 * Behaviour shared by the two screens that list documents (Home and Documents).
 * Subclasses provide a "docs" model for the shared row table (see view/DocTable.fragment.xml)
 * and may override onExtracted to refresh after an upload.
 */
sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/core/Fragment",
  "./ExtractDialog",
  "../model/docFilter",
  "../model/stage"
], function (Controller, Fragment, ExtractDialog, docFilter, stage) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.BaseController", {

    getRouter: function () {
      return this.getOwnerComponent().getRouter();
    },

    /** Text from the i18n file: this.getText("key", [arg0, arg1]) */
    getText: function (key, args) {
      return this.getOwnerComponent().getModel("i18n").getResourceBundle().getText(key, args);
    },

    /** press handler of a row in the shared table */
    onOpen: function (e) {
      const doc = e.getSource().getBindingContext("docs").getObject();
      this.getRouter().navTo("review", { docId: doc.id });
    },

    /** The "+" / "Extract a document" buttons open the same batch upload as the top bar (controller/UploadDialog.js). */
    onExtract: function () {
      const root = this.getOwnerComponent().getRootControl();
      const app = root && root.getController && root.getController();
      if (app && app.onUpload) { app.onUpload(); return; }
      // fallback: the old one-PDF dialog
      ExtractDialog.open(this.getView(), (doc, outcome) => {
        this.onExtracted(doc);
        if (outcome && outcome.cancelled) { return; }
        this.getRouter().navTo("review", { docId: (outcome && outcome.openId) || doc.id });
      });
    },

    onExtracted: function () { /* override */ },

    /**
     * Dragging a column edge (ColumnResizer in view/DocTable.fragment.xml): never narrower than its content can
     * live with. The document name needs the most room; dragged below that, the rows would grow very tall.
     */
    onColumnResize: function (e) {
      const column = e.getParameter("column");
      const width = parseFloat(e.getParameter("width"));
      const table = column && column.getParent();
      const first = table && table.getColumns()[0] === column;
      const min = first ? 200 : 80;   // px
      if (isFinite(width) && width < min) {
        e.preventDefault();
        column.setWidth(min + "px");
      }
    },

    // ----- filter toolbar (view/DocTable.fragment.xml); subclasses implement _apply() -----

    onQuery: function (e) {
      const value = e.getParameter("newValue") ?? e.getParameter("query") ?? "";
      this.getView().getModel("docs").setProperty("/q", value);
      this._apply();
    },

    // ----- Filter / Sort buttons: one ViewSettingsDialog, opened on the right tab -----

    onOpenFilter: function () { return this._openViewSettings("filter"); },
    onOpenSort: function () { return this._openViewSettings("sort"); },

    _openViewSettings: async function (page) {
      if (!this._vsd) {
        this._vsd = await Fragment.load({
          id: this.getView().getId() + "--vsd",
          name: "doccap.ui5.view.ViewSettingsDialog",
          controller: this
        });
        this.getView().addDependent(this._vsd);
      }
      // show the current choices when it opens
      const m = this.getView().getModel("docs");
      const picked = (path, none) => (m.getProperty(path) !== none ? { [m.getProperty(path)]: true } : {});
      this._vsd.setSelectedFilterCompoundKeys({
        stage: picked("/stage", "all"),
        docType: picked("/docType", "all"),
        folder: picked("/folder", docFilter.ALL)
      });
      this._vsd.setSelectedSortItem(m.getProperty("/sort"));
      this._vsd.open(page);
    },

    // "Reset" in the dialog clears every choice, which lands here as empty = the defaults
    onViewSettingsConfirm: function (e) {
      const keys = e.getParameter("filterCompoundKeys") || {};
      const first = (group, none) => Object.keys(keys[group] || {})[0] || none;
      const sortItem = e.getParameter("sortItem");
      const m = this.getView().getModel("docs");
      m.setProperty("/stage", first("stage", "all"));
      m.setProperty("/docType", first("docType", "all"));
      m.setProperty("/folder", first("folder", docFilter.ALL));
      m.setProperty("/sort", sortItem ? sortItem.getKey() : "newest");
      this._apply();
    },

    // the top bar tells the screens when documents changed (extraction started, file uploaded)
    _subscribeDocs: function () {
      this._bus = this.getOwnerComponent().getEventBus();
      this._bus.subscribe("doccap", "docsChanged", this._onDocsChanged, this);
    },

    _onDocsChanged: function () {
      return this._reload();
    },

    onExit: function () {
      if (this._bus) { this._bus.unsubscribe("doccap", "docsChanged", this._onDocsChanged, this); }
      if (this._vsd) { this._vsd.destroy(); }
    },

    onClearFilters: function () {
      const m = this.getView().getModel("docs");
      m.setProperty("/q", "");
      m.setProperty("/stage", "all");
      m.setProperty("/docType", "all");
      m.setProperty("/folder", docFilter.ALL);
      m.setProperty("/sort", "newest");
      this._apply();
    },

    onRefresh: function () {
      return this._reload();
    },

    /** shared by _apply of both screens: keeps the folder list and the "filtered" flag current */
    _syncFilterState: function (all) {
      const m = this.getView().getModel("docs");
      const folders = docFilter.folders(all);
      const cur = m.getProperty("/folder");
      if (cur && cur !== docFilter.ALL && !folders.some((f) => f.key === cur)) {
        folders.push({ key: cur, text: cur });
      }
      m.setProperty("/folders", folders);
      // choices offered by the Filter dialog (no "all" entry: nothing selected means all)
      m.setProperty("/folderChoices", folders.filter((f) => f.key !== docFilter.ALL));
      m.setProperty("/stageChoices", stage.ALL.map((st) => ({ key: st.key, text: st.text })));
      m.setProperty("/filtered", docFilter.isFiltered(m.getData()));
      m.setProperty("/dialogFiltered", docFilter.isDialogFiltered(m.getData()));
    }
  });
});