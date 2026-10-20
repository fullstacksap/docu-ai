sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "../model/settings",
  "../model/api"
], function (Controller, JSONModel, settings, api) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Settings", {

    onInit: function () {
      this.getView().setModel(new JSONModel({ busy: false, error: "", lines: [] }), "check");
    },

    onCheckSap: async function () {
      const m = this.getView().getModel("check");
      m.setData({ busy: true, error: "", lines: [] });
      try {
        m.setData({ busy: false, error: "", lines: await api.checkSap() });
      } catch (e) {
        const denied = /^403|forbidden/i.test(e.message);
        m.setData({ busy: false, error: denied ? "Only administrators can run this check." : "The check failed: " + e.message, lines: [] });
      }
    },

    onSettingChange: function () {
      settings.save(this.getView().getModel("settings").getData());
    },

    onReset: function () {
      const model = this.getView().getModel("settings");
      // the threshold belongs to the server, so a reset keeps what the server told us
      model.setData(Object.assign({}, settings.defaults, { threshold: model.getProperty("/threshold") }));
      settings.save(model.getData());
    }
  });
});
