/**
 * The details panel next to the document table (view/DocTable.fragment.xml), shared by Home and Documents.
 * Mixed into a controller: BaseController.extend("...", Object.assign({}, DocDetails, { ...own methods }))
 *
 * Clicking a row shows the panel: what the list already knows straight away, then supplier, invoice number, date,
 * amount, PO and the SAP check from the server. "Open review" goes to the review screen.
 * Uses the "docs" model: /selected (the shown document, or null) and /selectedId (keeps the row highlighted).
 */
sap.ui.define([
  "../model/api"
], function (api) {
  "use strict";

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
    }
  };
});
