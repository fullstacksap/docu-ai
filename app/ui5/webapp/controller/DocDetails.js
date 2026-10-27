/**
 * The details panel next to the document table (view/DocTable.fragment.xml), shared by Home and Documents.
 * Mixed into a controller: BaseController.extend("...", Object.assign({}, DocDetails, { ...own methods }))
 *
 * Clicking a row shows the panel: what the list already knows straight away, then supplier, invoice number, date,
 * amount, PO and the SAP check from the server. "Open review" goes to the review screen.
 * Uses the "docs" model: /selected (the shown document, or null) and /selectedId (keeps the row highlighted).
 */
sap.ui.define([
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "sap/ui/dom/includeStylesheet",
  "../model/api"
], function (MessageBox, MessageToast, includeStylesheet, api) {
  "use strict";

  // the look of the document table (header row apart from the rows); loaded once, with the first list page
  includeStylesheet(sap.ui.require.toUrl("doccap/ui5/css/doctable.css"), "docai-doctable-css");

  return {

    onRowSelect: function (e) {
      const item = e.getParameter("listItem");
      const row = item && item.getBindingContext("docs").getObject();
      if (row) { this._showDetails(row); }
    },

    _showDetails: async function (row) {
      const m = this.getView().getModel("docs");
      const seq = this._detailSeq = (this._detailSeq || 0) + 1;
      m.setProperty("/selectedId", row.id);
      m.setProperty("/selected", Object.assign({}, row, {
        detailsLoading: true, detailsError: "", details: [], issues: [], validationText: "", validationState: "None", validationIcon: ""
      }));

      let info;
      try {
        info = await api.getDetails(row.id);
      } catch (err) {
        info = { detailsError: "Could not load the details: " + err.message };
      }
      // another row was clicked meanwhile, or the panel was closed
      if (seq !== this._detailSeq || m.getProperty("/selectedId") !== row.id) { return; }
      m.setProperty("/selected", Object.assign({}, m.getProperty("/selected"), info, { detailsLoading: false }));
    },

    onCloseDetails: function () {
      const m = this.getView().getModel("docs");
      this._detailSeq = (this._detailSeq || 0) + 1;
      m.setProperty("/selected", null);
      m.setProperty("/selectedId", null);
    },

    onOpenSelected: function () {
      const s = this.getView().getModel("docs").getProperty("/selected");
      if (s) { this.getRouter().navTo("review", { docId: s.id }); }
    },

    // ----- checkboxes + Delete (Documents page) -----

    _docTable: function () {
      return this.getView().findAggregatedObjects(true, (c) => c.isA("sap.m.Table"))[0];
    },

    onSelectionChange: function () {
      const table = this._docTable();
      this.getView().getModel("docs").setProperty("/selectedCount", table ? table.getSelectedItems().length : 0);
    },

    /** clears the checkboxes (after a reload the rows are new) */
    _clearSelection: function () {
      const table = this._docTable();
      if (table) { table.removeSelections(true); }
      this.getView().getModel("docs").setProperty("/selectedCount", 0);
    },

    /** Delete for the checked rows: asks first, keeps submitted / extracting ones, reports what failed. */
    onDeleteSelected: function () {
      const table = this._docTable();
      const rows = table ? table.getSelectedItems().map((i) => i.getBindingContext("docs").getObject()) : [];
      if (!rows.length) { return; }
      const deletable = rows.filter((r) => r.canDelete);
      const kept = rows.length - deletable.length;
      if (!deletable.length) {
        MessageBox.information(this.getText("docsBulkDeleteNothing"));
        return;
      }
      const action = this.getText("docsDeleteAction");
      MessageBox.confirm(
        this.getText("docsBulkDeleteConfirm", [deletable.length]) + (kept ? "\n\n" + this.getText("docsBulkDeleteSkipped", [kept]) : ""), {
          title: this.getText("docsBulkDeleteTitle"),
          actions: [action, MessageBox.Action.CANCEL],
          emphasizedAction: action,
          onClose: (a) => { if (a === action) { this._deleteMany(deletable); } }
        });
    },

    _deleteMany: async function (rows) {
      const view = this.getView();
      view.setBusy(true);
      const results = await Promise.allSettled(rows.map((r) => api.deleteDocument(r.id)));
      view.setBusy(false);

      const failed = [];
      results.forEach((res, i) => { if (res.status === "rejected") { failed.push(rows[i].fileName + ": " + res.reason.message); } });
      const done = rows.length - failed.length;
      const shown = this.getView().getModel("docs").getProperty("/selectedId");
      if (shown && rows.some((r, i) => r.id === shown && results[i].status === "fulfilled")) { this.onCloseDetails(); }

      if (done) { MessageToast.show(this.getText("docsBulkDeleted", [done])); }
      if (failed.length) { MessageBox.error(this.getText("docsBulkDeleteFailed", [failed.length, failed.join("\n")])); }
      this._clearSelection();
      await this._reload();
      this.getOwnerComponent().getEventBus().publish("doccap", "docsChanged");   // Home and the top bar catch up
    }
  };
});
