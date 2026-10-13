sap.ui.define([
  "sap/ui/core/UIComponent",
  "sap/ui/model/json/JSONModel",
  "./model/settings"
], function (UIComponent, JSONModel, settings) {
  "use strict";

  return UIComponent.extend("doccap.ui5.Component", {
    metadata: {
      manifest: "json",
      interfaces: ["sap.ui.core.IAsyncContentCreation"]
    },

    init: function () {
      UIComponent.prototype.init.apply(this, arguments);

      // App-wide user settings (confidence threshold etc.), persisted in localStorage.
      this.setModel(new JSONModel(settings.load()), "settings");

      this.getRouter().initialize();
    },

    getContentDensityClass: function () {
      return "sapUiSizeCompact";
    }
  });
});
