sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "../model/settings"
], function (Controller, settings) {
  "use strict";

  return Controller.extend("doccap.ui5.controller.Settings", {

    onSettingChange: function () {
      settings.save(this.getView().getModel("settings").getData());
    },

    onReset: function () {
      const model = this.getView().getModel("settings");
      model.setData(Object.assign({}, settings.defaults));
      settings.save(model.getData());
    }
  });
});
