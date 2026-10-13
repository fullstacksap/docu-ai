sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel"
], function (Controller, JSONModel) {
  "use strict";

  // route name -> side navigation key (the review screen belongs to Documents)
  const ROUTE_TO_KEY = {
    home: "home",
    documents: "documents",
    review: "documents",
    ask: "ask",
    settings: "settings"
  };

  return Controller.extend("doccap.ui5.controller.App", {

    onInit: function () {
      this.getView().setModel(new JSONModel({
        expanded: window.innerWidth >= 1000   // start collapsed on narrow windows
      }), "shell");

      this._router = this.getOwnerComponent().getRouter();
      this._router.attachRouteMatched(function (e) {
        this._routeName = e.getParameter("name");
        const key = ROUTE_TO_KEY[this._routeName];
        // set in code (not bound): a bound selectedKey is applied before the items exist and logs warnings
        if (key) { this.byId("sideNav").setSelectedKey(key); }
      }, this);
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
    }
  });
});
