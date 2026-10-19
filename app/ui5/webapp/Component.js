sap.ui.define([
  "sap/ui/core/UIComponent",
  "sap/ui/model/json/JSONModel",
  "./model/settings",
  "./model/api"
], function (UIComponent, JSONModel, settings, api) {
  "use strict";

  return UIComponent.extend("doccap.ui5.Component", {
    metadata: {
      manifest: "json",
      interfaces: ["sap.ui.core.IAsyncContentCreation"]
    },

    init: function () {
      UIComponent.prototype.init.apply(this, arguments);

      // App-wide user settings (confidence threshold etc.), persisted in localStorage.
      const model = new JSONModel(settings.load());
      this.setModel(model, "settings");
      // The confidence threshold is decided by the server; the default stays until the answer arrives.
      api.config().then((c) => {
        if (c.confidenceThreshold != null) { model.setProperty("/threshold", c.confidenceThreshold); }
      }).catch(() => { /* keep the default */ });

      this.getRouter().initialize();
    },

    getContentDensityClass: function () {
      return "sapUiSizeCompact";
    }
  });
});
